# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0
#
#    Licensed under the Apache License, Version 2.0 (the "License"); you may
#    not use this file except in compliance with the License. You may obtain
#    a copy of the License at
#
#         http://www.apache.org/licenses/LICENSE-2.0
#
#    Unless required by applicable law or agreed to in writing, software
#    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
#    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
#    License for the specific language governing permissions and limitations
#    under the License.

"""Application service for workflow observability queries."""

from .repository import SourceUnavailable
from .storage import (InvalidQuery, StorageUnavailable, SUMMARY_KEYS, parse_time_range, parse_timestamp, to_iso)
from .window_metrics import query_window

LIVE_META = {"dataset": "demo-runtime-reports", "source": "demo-runtime", "generatedAt": None}
STORED_META = {"dataset": "observability_workflow_run", "source": None, "generatedAt": None}


class WorkflowQueryService:
    def __init__(self, repository, storage=None):
        self.repository = repository
        self.storage = storage

    def health(self):
        sources = self.source_status(self.repository.health())
        if self.storage is not None:
            sources["storage"] = {"status": self.storage.health()}
        ready = all(source["status"] == "ready" for source in sources.values())
        return {"status": "ready" if ready else "degraded", "sources": sources}

    def list_workflows(self, query):
        if self.storage is not None:
            try:
                synced_at = self.storage.last_synced_at()
                if synced_at is not None:
                    return self.list_stored_workflows(query, synced_at)
                store_status = "empty"
            except StorageUnavailable:
                store_status = "unavailable"
            page = self.list_live_workflows(query)
            page["partial"] = True
            page["sourceStatus"]["storage"] = {"status": store_status}
            return page
        return self.list_live_workflows(query)

    def list_live_workflows(self, query):
        """The list as it is right now: the run reports, each enriched from its own trace."""
        start, end = parse_time_range(query)
        tasks = [task for task in self.repository.tasks() if self.started_within(task, start, end)]
        if query.get("status") and query["status"] != "all":
            tasks = [task for task in tasks if task["status"] == query["status"]]
        if query.get("workflowType"):
            tasks = [task for task in tasks if task["workflowType"] == query["workflowType"]]
        if query.get("keyword"):
            keyword = query["keyword"].lower()
            tasks = [
                task
                for task in tasks
                if keyword in str(task).lower()
            ]
        tasks = self.sort_workflows(tasks, query)
        for task in tasks:
            self.repository.enrich_workflow_summary(task)
        result, summaries_partial = self.page_of(tasks, query)
        statuses = self.repository.health()
        result["meta"] = {**LIVE_META, "window": self.window_of(start, end)}
        result["partial"] = any(status != "ready" for status in statuses.values()) or summaries_partial
        result["sourceStatus"] = self.source_status(statuses)
        return result

    def list_stored_workflows(self, query, synced_at):
        """The list from the workflow store, by time window and by the other filters.

        Only a store that has been synced at least once serves the list; until then the live
        list is read, so that the list is never empty just because the sync has not run yet.
        """
        start, end = parse_time_range(query)
        result, partial = self.page_of(self.storage.list_runs(query), query)
        result["meta"] = {**STORED_META, "source": self.storage.profile, "syncedAt": synced_at,
                          "window": self.window_of(start, end)}
        result["partial"] = partial
        result["sourceStatus"] = {"storage": {"status": "ready"}}
        return result

    @staticmethod
    def window_of(start, end):
        """The window the list was read for: ``from`` inclusive and ``to`` exclusive, in UTC.

        ``aggregates`` and ``facets`` cover this whole window. A bound that was not requested is None.
        """
        return {"from": to_iso(start) if start else None, "to": to_iso(end) if end else None}

    def page_of(self, tasks, query):
        """Aggregates and facets over every matching run, then the requested page of them.

        Without a ``limit`` every matching run is returned and there is no next page. The second
        value says whether any matching run has no complete summary.
        """
        limit = self.page_limit(query)
        remaining = self.after_cursor(tasks, query.get("cursor"))
        page = remaining if limit is None else remaining[:limit]
        result = {
            "items": [self.summary(task) for task in page],
            "nextCursor": None if limit is None or len(remaining) <= limit else page[-1]["runId"],
            "aggregates": self.aggregates(tasks),
            "facets": {"workflowTypes": self.workflow_type_facets(tasks)},
        }
        return result, any(task.get("summaryStatus") != "ready" for task in tasks)

    @staticmethod
    def started_within(task, start, end):
        started = parse_timestamp(task["startedAt"])
        return (start is None or started >= start) and (end is None or started < end)

    @staticmethod
    def page_limit(query):
        """The page size that was asked for, or None for every matching run; the size has no upper bound."""
        if query.get("limit") is None:
            return None
        try:
            limit = int(query["limit"])
        except (TypeError, ValueError) as error:
            raise InvalidQuery("'limit' must be an integer") from error
        if limit < 1:
            raise InvalidQuery("'limit' must be at least 1")
        return limit

    @staticmethod
    def after_cursor(tasks, cursor):
        if not cursor:
            return tasks
        position = next((index for index, task in enumerate(tasks) if task["runId"] == cursor), None)
        return tasks[position + 1:] if position is not None else []

    def sort_workflows(self, tasks, query):
        sort = query.get("sort", "startedAt")
        reverse = query.get("order", "desc") == "desc"
        if sort == "durationMs":
            return sorted(tasks, key=lambda task: task["durationMs"], reverse=reverse)
        return sorted(tasks, key=lambda task: task["startedAt"], reverse=reverse)

    def get_workflow(self, identifier):
        stored = self.stored_run(identifier)
        task = self.repository.find(identifier)
        if task is None:
            if stored is None:
                return None
            return self.detail(stored, self.repository.psop_for(stored["workflowId"]),
                               {"storage": {"status": "ready"}}, signals_missing=True)
        self.repository.enrich_workflow_summary(task)
        if stored and stored["runId"] == task["runId"] and stored.get("summaryStatus") == "ready" \
                and task.get("summaryStatus") != "ready":
            for key in SUMMARY_KEYS:
                task[key] = stored[key]
        statuses = self.repository.health()
        return self.detail(task, self.psop(task), self.source_status(statuses))

    def stored_run(self, identifier):
        if self.storage is None:
            return None
        try:
            return self.storage.get_run(identifier)
        except StorageUnavailable:
            return None

    @staticmethod
    def detail(task, psop, source_status, signals_missing=False):
        """The detail of one run; signals_missing marks a run whose trace, logs and metrics can no longer be read."""
        return {
            **WorkflowQueryService.summary(task),
            "psop": psop,
            "partial": signals_missing or not psop
            or any(source["status"] != "ready" for source in source_status.values()),
            "sourceStatus": source_status,
        }

    def get_trace(self, identifier, query):
        return self.signal(identifier, query, self.repository.trace, "trace")

    def get_logs(self, identifier, query):
        return self.signal(identifier, query, self.repository.logs, "log")

    def get_metrics(self, identifier, query):
        return self.signal(identifier, query, self.repository.metrics, "metric")

    def get_metric_window(self, query):
        try:
            return query_window(self.repository, query)
        except SourceUnavailable as error:
            return {"scope": "service", "partial": True, "groups": [],
                    "sourceStatus": {"metric": {"status": "unavailable"}},
                    "error": {"code": "SOURCE_UNAVAILABLE", "message": str(error)}}

    def get_run_metric_tokens(self, query):
        """Batch token totals for a caller-picked run list (token-baseline A2).

        The portal caller has already selected same-type runs that started
        inside the window and completed before ``anchor``; this endpoint only
        fetches their Prometheus counter totals. Runs with no series are
        absent from the response (the caller records 0 for them).
        """
        if not isinstance(query, dict):
            raise InvalidQuery("body must be an object")
        run_ids = query.get("runIds")
        if not isinstance(run_ids, list) or not run_ids:
            raise InvalidQuery("runIds must be a nonempty array of run identifiers")
        if len(run_ids) > 1000:
            raise InvalidQuery("runIds must contain at most 1000 identifiers")
        for run_id in run_ids:
            if not isinstance(run_id, str) or not run_id.strip() or len(run_id) > 200:
                raise InvalidQuery("runIds entries must be nonempty strings of at most 200 characters")
        baseline_from = parse_timestamp(query.get("baselineFrom"))
        anchor = parse_timestamp(query.get("anchor"))
        if anchor <= baseline_from:
            raise InvalidQuery("anchor must be later than baselineFrom")
        try:
            return {"runs": self.repository.get_batch_run_metric_tokens(run_ids, baseline_from, anchor)}
        except SourceUnavailable as error:
            # 对齐 get_metric_window / signal：Prometheus 不可用时返回契约错误形态，
            # 不把 RuntimeError 抛穿 do_POST（那会断开连接且只剩网络错误可见）。
            return {"runs": {}, "partial": True,
                    "sourceStatus": {"metric": {"status": "unavailable"}},
                    "error": {"code": "SOURCE_UNAVAILABLE", "message": str(error)}}

    def signal(self, identifier, query, method, source):
        task = self.repository.find(identifier)
        if task is None:
            return None
        try:
            return method(task, query)
        except SourceUnavailable as error:
            return {"partial": True, "sourceStatus": self.source_status({source: "unavailable"}),
                    "error": {"code": "SOURCE_UNAVAILABLE", "message": str(error)}}

    @staticmethod
    def source_status(statuses):
        return {source: {"status": status} for source, status in statuses.items()}

    @staticmethod
    def summary(task):
        result = {key: task[key] for key in ("runId", "workflowId", "workflowType", "name", "status", "startedAt", "durationMs", "spanCount", "traceId", "agents")}
        result.update({key: task.get(key) for key in ("automated", "stepCount", "totalStepCount", "tokens", "summaryStatus", "timeMode")})
        return result

    @staticmethod
    def psop(task):
        # A missing scenario must not be presented as the original PSOP.
        return task.get("psop")

    @staticmethod
    def aggregates(tasks):
        total = len(tasks)
        success = sum(task["status"] == "success" for task in tasks)
        automated = sum(task.get("automated") is True for task in tasks)
        unknown = sum(task.get("automated") is None for task in tasks)
        return {"total": total, "success": success, "error": total - success,
                "automatedCount": automated, "automationUnknownCount": unknown,
                "automationRate": automated / total if total else None,
                "successRate": success / total if total else 0,
                "avgDurationMs": round(sum(task["durationMs"] for task in tasks) / total) if total else 0}

    @staticmethod
    def workflow_type_facets(tasks):
        facets = {}
        for task in tasks:
            facets[task["workflowType"]] = facets.get(task["workflowType"], 0) + 1
        return [{"value": value, "count": count} for value, count in facets.items()]
