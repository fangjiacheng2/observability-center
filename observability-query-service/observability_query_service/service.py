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

import re
from datetime import datetime, timedelta, timezone

from .repository import SourceUnavailable
from .window_metrics import query_window


class InvalidQuery(ValueError):
    """A list request carries a value the service cannot interpret."""


def parse_timestamp(value):
    """ISO 8601 timestamp to an aware datetime; a timestamp without a zone is taken as UTC."""
    text = str(value).strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as error:
        raise InvalidQuery("invalid timestamp: {!r}".format(value)) from error
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed


def parse_time_range(query):
    """The requested window: ``from`` is inclusive and ``to`` is exclusive.

    Adjacent windows therefore never share a run. A bound may be a calendar date (``2026-12-14``)
    instead of a timestamp: it is midnight of that day in the zone named by ``timeZoneOffset``
    (``+08:00``; UTC when the request does not name one).
    """
    zone = parse_zone_offset(query.get("timeZoneOffset"))
    start = parse_time_bound(query["from"], zone) if query.get("from") else None
    end = parse_time_bound(query["to"], zone) if query.get("to") else None
    if start and end and start > end:
        raise InvalidQuery("'from' must not be later than 'to'")
    return start, end


def parse_zone_offset(value):
    """The zone of a calendar date: ``+08:00``, ``-0500`` or ``Z``; absent or empty means UTC."""
    text = str(value or "").strip()
    if not text:
        return timezone.utc
    if not re.fullmatch(r"(?:Z|[+-]\d{2}:?\d{2})", text):
        raise InvalidQuery("'timeZoneOffset' must look like +08:00")
    if text == "Z":
        return timezone.utc
    digits = text[1:].replace(":", "")
    hours, minutes = int(digits[:2]), int(digits[2:])
    if hours > 23 or minutes > 59:
        raise InvalidQuery("'timeZoneOffset' must look like +08:00")
    return timezone((-1 if text[0] == "-" else 1) * timedelta(hours=hours, minutes=minutes))


def parse_time_bound(value, zone):
    """A bound of the window: an ISO 8601 timestamp, or a calendar date that starts at midnight in ``zone``."""
    text = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        try:
            return datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=zone)
        except ValueError as error:
            raise InvalidQuery("invalid date: {!r}".format(value)) from error
    return parse_timestamp(value)


def to_iso(moment):
    """A moment on the wire: UTC with microsecond precision and a ``Z`` suffix."""
    return moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


class WorkflowQueryService:
    def __init__(self, repository):
        self.repository = repository
    def health(self):
        statuses = self.repository.health()
        return {"status": "ready" if all(value == "ready" for value in statuses.values()) else "degraded",
                "sources": self.source_status(statuses)}

    def list_workflows(self, query):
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
        limit = min(max(int(query.get("limit", 20)), 1), 100)
        aggregates = self.aggregates(tasks)
        summaries_partial = any(task.get("summaryStatus") != "ready" for task in tasks)
        facets = self.workflow_type_facets(tasks)
        cursor = query.get("cursor")
        if cursor:
            position = next((index for index, task in enumerate(tasks) if task["runId"] == cursor), None)
            tasks = tasks[position + 1:] if position is not None else []
        page = tasks[:limit]
        statuses = self.repository.health()
        return {
            "items": [self.summary(task) for task in page],
            "nextCursor": None if len(tasks) <= limit else page[-1]["runId"],
            "aggregates": aggregates,
            "facets": {"workflowTypes": facets},
            "meta": {
                "dataset": "demo-runtime-reports",
                "source": "demo-runtime",
                "generatedAt": None,
                "window": self.window_of(start, end),
            },
            "partial": any(status != "ready" for status in statuses.values()) or summaries_partial,
            "sourceStatus": self.source_status(statuses),
        }

    @staticmethod
    def started_within(task, start, end):
        started = parse_timestamp(task["startedAt"])
        return (start is None or started >= start) and (end is None or started < end)

    @staticmethod
    def window_of(start, end):
        """The window the list was read for: ``from`` inclusive and ``to`` exclusive, in UTC.

        ``aggregates`` and ``facets`` cover this whole window. A bound that was not requested is None.
        """
        return {"from": to_iso(start) if start else None, "to": to_iso(end) if end else None}

    def sort_workflows(self, tasks, query):
        sort = query.get("sort", "startedAt")
        reverse = query.get("order", "desc") == "desc"
        if sort == "durationMs":
            return sorted(tasks, key=lambda task: task["durationMs"], reverse=reverse)
        return sorted(tasks, key=lambda task: task["startedAt"], reverse=reverse)

    def get_workflow(self, identifier):
        task = self.repository.find(identifier)
        if task is None:
            return None
        self.repository.enrich_workflow_summary(task)
        statuses = self.repository.health()
        return {**self.summary(task), "psop": self.psop(task), "partial": not task.get("psop") or any(status != "ready" for status in statuses.values()),
                "sourceStatus": self.source_status(statuses)}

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
