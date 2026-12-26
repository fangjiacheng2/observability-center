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

"""Read demo run reports and query the observability storage services."""

import copy
import json
import logging
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SPAN_INDEX_PATTERN = "jaeger-jaeger-span-*"

log = logging.getLogger(__name__)


class SourceUnavailable(RuntimeError):
    """A configured storage source did not answer a query."""


class WorkflowRepository:
    """Repository backed by demo run reports and the three storage services."""

    METRICS = {
        # counter 直读（classic _total 命名，OTLP 接收侧不变）
        "workflowCount": "gen_ai_agent_a2at_workflow_count_total",
        "stepCount": "gen_ai_agent_a2at_step_count_total",
        "substepCount": "gen_ai_agent_a2at_substep_count_total",
        "taskCount": "gen_ai_agent_a2at_task_count_total",
        "inputTokens": "gen_ai_client_inference_usage_input_tokens_total",
        "outputTokens": "gen_ai_client_inference_usage_output_tokens_total",
        "streamingDuration": "gen_ai_agent_a2a_streaming_duration_seconds",
        "workflowDuration": "gen_ai_agent_a2at_workflow_duration_seconds",
        "taskDuration": "gen_ai_agent_a2at_task_duration_seconds",
        "stepDuration": "gen_ai_agent_a2at_step_duration_seconds",
        "substepDuration": "gen_ai_agent_a2at_substep_duration_seconds",
        "authorizationCount": "gen_ai_agent_a2at_authorization_count_total",
        "authorizationDuration": "gen_ai_agent_a2at_authorization_duration_seconds",
        "notificationCount": "gen_ai_agent_a2at_notification_count_total",
        "negotiationCount": "gen_ai_agent_a2at_negotiation_count_total",
        "negotiationRounds": "gen_ai_agent_a2at_negotiation_rounds",
        "clientOperationDuration": "gen_ai_client_operation_duration_seconds",
    }

    def __init__(self, artifact_dir, prometheus_url, jaeger_url, opensearch_url,
                 opensearch_index, timeout_ms):
        self.artifact_dir = Path(artifact_dir)
        self.prometheus_url = prometheus_url.rstrip("/")
        self.jaeger_url = jaeger_url.rstrip("/")
        self.opensearch_url = opensearch_url.rstrip("/")
        self.opensearch_index = opensearch_index
        self.timeout = max(int(timeout_ms), 1) / 1000
        # tasks() 结果缓存：指纹 = artifacts 目录 mtime（只有造数写入新文件才会变）。
        # 命中时返回浅拷贝——enrich_workflow_summary 会原地改 task 顶层字段，不能污染缓存。
        self._tasks_cache = None
        self._tasks_fingerprint = None
        # PSOP 场景索引（id → 解析结果）：场景文件是静态资源，启动时读一遍建好，
        # 之后 _find_psop 为纯内存查找；场景文件变更需重启服务生效。
        self._psop_by_id = self._build_psop_index()

    @classmethod
    def from_environment(cls):
        root = Path(__file__).resolve().parents[2]
        return cls(
            os.environ.get("OBS_ARTIFACT_DIR", root / "complaint-observability-demo" / "artifacts"),
            os.environ.get("OBS_PROMETHEUS_URL", "http://127.0.0.1:19090"),
            os.environ.get("OBS_JAEGER_URL", "http://127.0.0.1:16686"),
            os.environ.get("OBS_OPENSEARCH_URL", "http://127.0.0.1:19200"),
            os.environ.get("OBS_OPENSEARCH_INDEX", "a2at-logs-v2"),
            os.environ.get("OBS_QUERY_TIMEOUT_MS", "5000"),
        )

    def health(self):
        return {"trace": self._check(self.jaeger_url + "/api/v3/services"),
                "metric": self._check(self.prometheus_url + "/api/v1/status/buildinfo"),
                "log": self._check(self.opensearch_url + "/_cluster/health")}

    def tasks(self):
        # 目录不存在或两次调用间被清理：stat 抛 OSError，返回空列表
        # （glob 对消失的目录同样安全）。
        try:
            mtime = self.artifact_dir.stat().st_mtime_ns
        except OSError:
            return []
        # 目录 mtime 作缓存指纹：新增/删除报告文件（造数）必然失效；编辑已有文件
        # 的内容不改变目录 mtime，需重启服务生效（与 PSOP 索引同一条款）。
        if self._tasks_cache is not None and self._tasks_fingerprint == mtime:
            return self._copy_tasks(self._tasks_cache)
        # 同一轮目录遍历顺带收集角色名单：角色文件 {runId}.{roleName}.json（stem 含点，
        # runId 不含点）就地读出 serviceName 归入 runId 名单，替代每任务一次的
        # glob(runId + ".*.json") 目录列举。主报告先攒着，等名单收齐再建任务。
        main_reports = []
        role_services = {}
        # 有文件读取/解析失败（如造数写到一半的报告被读到）时本次结果不进缓存，
        # 下次请求重读：半成品文件写完内容不改变目录 mtime，若把失败瞬态连同
        # 指纹写入缓存，缺失会被锁死到下次 mtime 变化（旧实现每次重读可自愈）。
        stale = False
        for path in self.artifact_dir.glob("*.json"):
            if path.name.endswith(".storage.json") or ".role-" in path.name:
                continue
            if "." in path.stem:
                try:
                    service_name = self._read_json(path).get("serviceName")
                    if isinstance(service_name, str) and service_name:
                        services = role_services.setdefault(path.stem.split(".", 1)[0], [])
                        if service_name not in services:
                            services.append(service_name)
                # AttributeError：角色文件顶层不是 JSON 对象时 .get() 抛出，
                # 与 _build_psop_index 同款捕获，脏文件跳过不拖垮整个列表。
                except (OSError, ValueError, TypeError, AttributeError):
                    log.warning("skip malformed role report %s", path)
                    stale = True
                    continue
                continue
            try:
                report = self._read_json(path)
                if "runId" in report and "history" in report:
                    main_reports.append((report, path))
            except (OSError, ValueError, TypeError):
                log.warning("skip unreadable report %s", path)
                stale = True
                continue
        tasks = []
        for report, path in main_reports:
            # 单个主报告畸形（如 history 为 null、.storage.json 损坏）只跳过该条，
            # 不让整个列表接口 500；同样置 stale——缺失连同新 mtime 写入缓存会
            # 把该 run 锁死到下次造数（与半成品文件同一故障形态）。
            try:
                tasks.append(self._task_from_report(report, path, role_services.get(report["runId"], [])))
            except (OSError, ValueError, TypeError):
                log.warning("skip malformed main report %s", path)
                stale = True
                continue
        # 先 cache 后 fingerprint（顺序不可交换）：读侧先看 cache 再比指纹，此顺序
        # 保证并发读不会看到"新指纹 + 旧数据"组合（两次引用赋值，GIL 下原子可见）。
        # stale（见上）时不写：保持旧指纹，mtime 已变（失败由新文件引发）必然失配，
        # 下次请求重读，读到写完的报告后自愈。
        if not stale:
            self._tasks_cache = tasks
            self._tasks_fingerprint = mtime
        return self._copy_tasks(tasks)

    @staticmethod
    def _copy_tasks(tasks):
        # 深拷贝：enrich_workflow_summary 只改 task 顶层字段，但嵌套列表
        # （steps/agents/metricServiceNames 等）与缓存共享引用，下游任何原地
        # 修改都会污染缓存，故整体深拷贝。
        return copy.deepcopy(tasks)

    def find(self, run_id):
        """按标识查找任务：traceId（主键，每次执行的 trace 唯一）优先；
        runId 精确匹配次之；workflowId 为兼容键（同一工作流多次执行共用），
        tasks 先按 startedAt 降序排序，兼容命中确定性返回最新一次执行。"""
        tasks = sorted(self.tasks(), key=lambda t: t.get("startedAt", ""), reverse=True)
        for task in tasks:
            if task.get("traceId") == run_id or task.get("runId") == run_id:
                return task
        for task in tasks:
            if task.get("workflowId") == run_id:
                return task
        return None

    def trace_available(self):
        """Whether the trace storage answers; a sync cycle is skipped when it does not."""
        return self._check(self.jaeger_url + "/api/v3/services") == "ready"

    def psop_for(self, workflow_id):
        """The PSOP of a workflow definition, also for a run whose report is no longer on disk."""
        return self._find_psop(workflow_id)

    def enrich_workflow_summary(self, task):
        """Derive execution-level observations from this run's trace only."""
        task.update(automated=None, stepCount=None, totalStepCount=None, tokens=None,
                    summaryStatus="unavailable")
        if not task.get("traceId"):
            return
        try:
            trace = self.trace(task, {})
        except SourceUnavailable:
            return
        spans = [span for resource in trace.get("resourceSpans", [])
                 for scope in resource.get("scopeSpans", []) for span in scope.get("spans", [])]
        if not spans:
            return

        def attrs(span):
            return {item.get("key"): next(iter(item.get("value", {}).values()), None)
                    for item in span.get("attributes", [])}

        by_id = {span.get("spanId"): span for span in spans if span.get("spanId")}
        workflows = [span for span in spans if span.get("name") == "workflow"
                     and attrs(span).get("gen_ai.agent.a2at.workflow.id") == task.get("workflowId")]
        roots = [span for span in workflows if not span.get("parentSpanId")]
        root = roots[0] if len(roots) == 1 else (workflows[0] if len(workflows) == 1 else None)
        if root is None:
            return
        value = attrs(root).get("gen_ai.agent.a2at.workflow.automated")
        task["automated"] = value if isinstance(value, bool) else None
        steps = [span for span in spans if span.get("name", "").startswith("step.")]
        own_steps = 0
        incomplete = False
        for span in steps:
            parent = span.get("parentSpanId")
            seen = set()
            while parent and parent not in seen:
                seen.add(parent)
                ancestor = by_id.get(parent)
                if not ancestor:
                    incomplete = True
                    break
                if ancestor.get("name") == "workflow":
                    own_steps += ancestor.get("spanId") == root.get("spanId")
                    break
                parent = ancestor.get("parentSpanId")
            else:
                incomplete = True
        task["stepCount"] = own_steps if not incomplete else None
        task["totalStepCount"] = len(steps) if not incomplete else None
        sides = {"client": {"input": None, "output": None}, "server": {"input": None, "output": None}}
        observed = False
        entry_token_keys = set()
        for span in spans:
            if span.get("name") not in ("SendMessage", "SendStreamingMessage", "SubscribeToTask", "SendPushNotification", "GetExtendedAgentCard"):
                continue
            side = {2: "server", 3: "client", "SPAN_KIND_SERVER": "server", "SPAN_KIND_CLIENT": "client"}.get(span.get("kind"))
            if side is None:
                continue
            values = attrs(span)
            for direction in ("input", "output"):
                raw = values.get("gen_ai.usage." + direction + "_tokens")
                try:
                    number = int(raw)
                    if number < 0 or isinstance(raw, bool):
                        continue
                except (TypeError, ValueError):
                    continue
                sides[side][direction] = (sides[side][direction] or 0) + number
                observed = True
                if span.get("spanId"):
                    entry_token_keys.add((side, span.get("spanId"), direction))
        for span in spans:
            if span.get("name") != "SendStreamingMessage-end":
                continue
            side = {2: "server", 3: "client", "SPAN_KIND_SERVER": "server", "SPAN_KIND_CLIENT": "client"}.get(span.get("kind"))
            if side is None:
                continue
            related_entry = (span.get("relatedTo") or {}).get("spanId")
            values = attrs(span)
            for direction in ("input", "output"):
                if related_entry and (side, related_entry, direction) in entry_token_keys:
                    continue
                raw = values.get("gen_ai.usage." + direction + "_tokens")
                try:
                    number = int(raw)
                    if number < 0 or isinstance(raw, bool):
                        continue
                except (TypeError, ValueError):
                    continue
                sides[side][direction] = (sides[side][direction] or 0) + number
                observed = True
        if observed:
            task["tokens"] = {"client": sides["client"], "server": sides["server"],
                              "scope": "observed_trace_spans", "partial": True}
        try:
            metric_tokens = self._metric_token_total(task)
            if metric_tokens > 0:
                if not task.get("tokens"):
                    task["tokens"] = {"client": {"input": 0, "output": 0},
                                      "server": {"input": 0, "output": 0},
                                      "scope": "observed_trace_spans", "partial": True}
                task["tokens"]["metricTokens"] = metric_tokens
        except SourceUnavailable:
            pass
        task["summaryStatus"] = "partial" if incomplete or task["automated"] is None else "ready"

    def trace(self, task, options):
        trace_id = task.get("traceId")
        if not trace_id:
            return {"resourceSpans": [], "partial": True,
                    "sourceStatus": {"trace": {"status": "empty"}}}
        payload = self._request_json(self.jaeger_url + "/api/v3/traces/" + trace_id)
        resource_spans = payload.get("result", {}).get("resourceSpans", [])
        if options.get("spanId"):
            resource_spans = self._filter_resource_spans(resource_spans, options["spanId"])
        # Jaeger v3 不返回父子引用：从 OpenSearch 的 Jaeger span 文档（有 parentSpanID）补齐，
        # 否则前端无法建树（瀑布图无层级、无法折叠）。
        parent_map = self._span_parent_map(trace_id)
        if parent_map:
            for rs in resource_spans:
                for ss in rs.get("scopeSpans", []):
                    for sp in ss.get("spans", []):
                        parent = parent_map.get(sp.get("spanId"))
                        if parent:
                            sp["parentSpanId"] = parent
        linked, linked_partial = self._linked_stream_spans(trace_id, resource_spans)
        resource_spans.extend(linked)
        status = "ready" if resource_spans else "empty"
        return {"resourceSpans": resource_spans, "partial": linked_partial,
                "sourceStatus": {"trace": {"status": status, "linkedPartial": linked_partial}}}

    def _linked_stream_spans(self, trace_id, resource_spans):
        """Find bounded, same-service stream spans linked to server entries in this trace."""
        entries = []
        for rs in resource_spans:
            resource = {a.get("key"): a.get("value", {}).get("stringValue")
                        for a in rs.get("resource", {}).get("attributes", [])}
            service = resource.get("service.name")
            if not service:
                continue
            for scope in rs.get("scopeSpans", []):
                for span in scope.get("spans", []):
                    sid = span.get("spanId", "")
                    if (span.get("name") == "SendStreamingMessage" and span.get("kind") in (2, "SPAN_KIND_SERVER")
                            and re.fullmatch(r"[0-9a-f]{16}", sid)):
                        entries.append((sid, service))
        if not re.fullmatch(r"[0-9a-f]{32}", trace_id) or not entries:
            return [], False
        result, partial, seen, traces = [], False, set(), {}
        for sid, service in entries[:20]:
            body = {"size": 51, "_source": ["traceID", "spanID", "references", "process"],
                    "query": {"bool": {"filter": [
                        {"terms": {"operationName": ["SendStreamingMessage-event", "SendStreamingMessage-end"]}},
                        {"term": {"process.serviceName": service}},
                        {"term": {"tag.span@kind": "server"}},
                        {"nested": {"path": "references", "query": {"bool": {"filter": [
                            {"term": {"references.traceID": trace_id}},
                            {"term": {"references.spanID": sid}},
                            {"term": {"references.refType": "FOLLOWS_FROM"}}]}}}}]}}}
            try:
                hits = self._request_json(self.opensearch_url + "/" + SPAN_INDEX_PATTERN + "/_search", body).get("hits", {}).get("hits", [])
            except SourceUnavailable:
                partial = True
                continue
            partial |= len(hits) > 50
            for hit in hits[:50]:
                if len(seen) >= 50:
                    return result, True
                source = hit.get("_source", {})
                linked_trace, linked_id = source.get("traceID", ""), source.get("spanID", "")
                key = (linked_trace, linked_id)
                if (linked_trace == trace_id or key in seen or not re.fullmatch(r"[0-9a-f]{32}", linked_trace)
                        or not re.fullmatch(r"[0-9a-f]{16}", linked_id)):
                    continue
                seen.add(key)
                try:
                    if linked_trace not in traces:
                        traces[linked_trace] = self._request_json(self.jaeger_url + "/api/v3/traces/" + linked_trace)
                    payload = traces[linked_trace]
                except SourceUnavailable:
                    partial = True
                    continue
                found = False
                for rs in payload.get("result", {}).get("resourceSpans", []):
                    for scope in rs.get("scopeSpans", []):
                        matches = [s for s in scope.get("spans", []) if s.get("spanId") == linked_id and s.get("traceId") == linked_trace]
                        if matches:
                            found = True
                            for span in matches:
                                span["relatedTo"] = {"traceId": trace_id, "spanId": sid, "type": "span_link"}
                            result.append({"resource": rs.get("resource", {}), "scopeSpans": [dict(scope, spans=matches)]})
                if not found:
                    partial = True
        return result, partial or len(entries) > 20

    def _span_parent_map(self, trace_id):
        """traceID → {spanID: parentSpanID}（来自 jaeger-jaeger-span-* 索引）。"""
        body = {"size": 300, "_source": ["spanID", "parentSpanID"],
                "query": {"term": {"traceID": trace_id}}}
        try:
            payload = self._request_json(
                self.opensearch_url + "/" + SPAN_INDEX_PATTERN + "/_search", body)
        except SourceUnavailable:
            return {}
        mapping = {}
        for hit in payload.get("hits", {}).get("hits", []):
            source = hit.get("_source", {})
            span_id, parent_id = source.get("spanID"), source.get("parentSpanID")
            if span_id and parent_id:
                mapping[span_id] = parent_id
        return mapping

    def logs(self, task, query):
        """按 traceId + run_id 过滤（一次执行 = 一条 trace，覆盖生命周期日志与 Agent 执行日志）。

        不用 workflow.id 过滤：demo 中同一工作流多次执行共用同一 workflowId，会跨 run 污染。
        """
        clauses = []
        if task.get("traceId"):
            clauses.append({"term": {"traceId": task["traceId"]}})
            clauses.append({"term": {"traceId.keyword": task["traceId"]}})
        clauses.extend([
            {"term": {"attributes.run_id.keyword": task["runId"]}},
            {"term": {"attributes.run_id": task["runId"]}},
        ])
        filters = []
        if query.get("severity"):
            severity = str(query["severity"]).upper()
            levels = {"TRACE": 1, "DEBUG": 5, "INFO": 9, "WARN": 13, "ERROR": 17, "FATAL": 21}
            matching = [{"term": {"severityText.keyword": severity}}]
            if severity in levels:
                matching.append({"range": {"severityNumber": {"gte": levels[severity], "lte": levels[severity] + 3}}})
            filters.append({"bool": {"should": matching, "minimum_should_match": 1}})
        if query.get("spanId"):
            filters.append({"term": {"spanId": query["spanId"]}})
        if query.get("keyword"):
            filters.append({"match": {"body": query["keyword"]}})
        limit = min(max(int(query.get("limit", 200)), 1), 200)
        body = {"size": limit, "sort": [{"observedTimestamp": {"order": "asc", "unmapped_type": "date"}}],
                "query": {"bool": {"minimum_should_match": 1, "should": clauses,
                                    "filter": filters}}}
        payload = self._request_json(self.opensearch_url + "/" + self.opensearch_index + "/_search", body)
        hits = payload.get("hits", {})
        total = hits.get("total", 0)
        if isinstance(total, dict):
            total = total.get("value", 0)
        return {"items": [self._log_record(hit.get("_source", {})) for hit in hits.get("hits", [])],
                "nextCursor": None, "total": total, "partial": total > limit or not task.get("traceId"),
                "sourceStatus": {"log": {"status": "ready" if total else "empty"}}}

    def metrics(self, task, query):
        start, end = self._metric_window(task, query)
        services = "|".join(task["metricServiceNames"])
        labels = 'service_name=~"%s"' % services
        use_run_id = bool(task.get("isolatedMetricRunId"))
        if use_run_id:
            labels += ',demo_run_id="%s"' % self._prom_escape(task["isolatedMetricRunId"])
        instances = {tuple(pair) for pair in task.get("metricInstances", [])
                     if isinstance(pair, list) and len(pair) == 2 and all(isinstance(value, str) for value in pair)}
        if not use_run_id:
            try:
                for resource in self.trace(task, {}).get("resourceSpans", []):
                    attrs = {item.get("key"): (item.get("value") or {}).get("stringValue")
                             for item in (resource.get("resource") or {}).get("attributes", [])}
                    if attrs.get("service.name") and attrs.get("service.instance.id"):
                        instances.add((attrs["service.name"], attrs["service.instance.id"]))
            except SourceUnavailable:
                pass
        use_instances = not use_run_id and bool(instances) and set(task["metricServiceNames"]).issubset({name for name, _ in instances})
        signals = []
        requested = query.get("metric")
        for key, metric in self.METRICS.items():
            if requested and requested != key and requested != metric:
                continue
            result = self._prom_query_range(metric + "{" + labels + "}", start, end, query.get("step", "15s"))
            signals.append({"name": key, "metric": metric, "unit": self._unit_of(metric),
                            "series": result})
        if use_instances and any(not (series.get("metric") or {}).get("instance")
                                 for signal in signals for series in signal["series"]):
            use_instances = False
        if use_instances:
            for signal in signals:
                signal["series"] = [series for series in signal["series"]
                                    if ((series.get("metric") or {}).get("service_name"),
                                        (series.get("metric") or {}).get("instance")) in instances]
        has_metric = any(signal["series"] for signal in signals)
        # workflowDuration：native 直方图聚合（classic _sum/_count 序列已不存在）。
        # Instance or demo.run.id identity prevents mixing concurrent short-lived roles when available;
        # it does not prove that all exported metric samples reached the backend.
        wf_count, wf_sum = self._histogram_totals(signals, "workflowDuration")
        scope = "run" if use_run_id else ("instance" if use_instances else "service")
        return {"runId": task["runId"], "workflowId": task["workflowId"],
                "collection": {"from": start.isoformat(), "to": end.isoformat(),
                               "scope": scope, "serviceNames": task["metricServiceNames"]},
                "summary": {"workflowCount": self._last_value(signals, "workflowCount"),
                            "workflowDuration": {"avg": wf_sum / wf_count if wf_count else None,
                                                 "p95": None, "unit": "s"},
                            "spanCount": task["spanCount"]},
                "signals": signals, "charts": None, "partial": True,
                "sourceStatus": {"metric": {"status": "ready" if has_metric else "empty"}}}

    @staticmethod
    def _unit_of(metric):
        """native 基名 / _total 名 → 展示单位（替代旧 classic 后缀判断）。"""
        if metric.endswith("_seconds"):
            return "s"
        if metric.endswith("_milliseconds"):
            return "ms"
        if "tokens" in metric:
            return "{token}"
        if metric.endswith("_rounds"):
            return "{round}"
        return "count"

    @classmethod
    def _histogram_totals(cls, signals, name):
        """native 直方图信号聚合：全部 series 最后一个 histogram 样本的 count/sum 求和。"""
        signal = next((item for item in signals if item["name"] == name), None)
        count = total = 0.0
        for series in (signal or {}).get("series", []):
            samples = series.get("histograms") or []
            if not samples:
                continue
            h = samples[-1][1] or {}
            count += float(h.get("count") or 0)
            total += float(h.get("sum") or 0)
        return count, total

    def _task_from_report(self, report, path, role_service_names=None):
        storage = self._storage_report(path)
        summaries = ((storage.get("trace") or {}).get("response") or {}).get("summaries") or []
        verification = ((storage.get("trace") or {}).get("verification") or {})
        metric_results = ((((storage.get("metric") or {}).get("response") or {}).get("data") or {}).get("result") or [])
        metric_service_name = ((metric_results[0].get("metric") or {}).get("service_name") if metric_results else None)
        workflow_id = report.get("workflowId", report["runId"])
        trace_id = (verification.get("traceIds") or [None])[0] or self._trace_id_for_run(
            report["runId"], workflow_id)
        trace = next((item for item in summaries if item.get("traceId") == trace_id), {})
        if not trace and trace_id:
            # 无 storage 验收产物时直接向 Jaeger 取 trace 摘要（span 数与起止时间）
            trace = self._trace_summary_from_jaeger(trace_id)
        start_ns, end_ns = int(trace.get("minStartTimeUnixNano", "0")), int(trace.get("maxEndTimeUnixNano", "0"))
        started_at = datetime.fromtimestamp(start_ns / 1_000_000_000, timezone.utc) if start_ns else datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
        duration_ms = max((end_ns - start_ns) // 1_000_000, 0)
        psop = self._find_psop(workflow_id)
        agents = list(dict.fromkeys(
            item.get("agent", "") for item in report.get("history", []) if item.get("agent")))
        return {"runId": report["runId"], "workflowId": workflow_id, "psop": psop,
                "workflowType": ((report.get("events") or [{}])[0].get("data") or {}).get("workflow", ""),
                "name": report.get("case", "workflow"), "status": "success" if report.get("success") else "error",
                "startedAt": started_at.isoformat().replace("+00:00", "Z"), "durationMs": duration_ms,
                "timeMode": report.get("timeMode", "physical"),
                "metricInstances": report.get("metricInstances", []),
                "isolatedMetricRunId": report.get("isolatedMetricRunId"),
                "traceId": trace_id or "", "spanCount": trace.get("spanCount", 0),
                "agents": agents,
                "serviceName": self._report_service_name(report),
                "metricServiceNames": self._metric_service_names(report, role_service_names or [], metric_service_name),
                "steps": [{"name": item.get("task", ""), "owner": item.get("agent", ""), "status": item.get("status", "")} for item in report.get("history", [])]}

    @staticmethod
    def _build_psop_index():
        """启动时读取全部场景文件，按 psop.id 建 {id: psop} 索引（约 20 个文件、数十 KB）。"""
        scenario_dir = Path(__file__).resolve().parents[2] / "complaint-observability-demo" / "src" / "main" / "resources" / "scenario"
        index = {}
        for path in scenario_dir.glob("*.json"):
            try:
                psop = WorkflowRepository._read_json(path)
            except (OSError, ValueError, TypeError, AttributeError):
                log.warning("skip malformed scenario file %s", path)
                continue
            if isinstance(psop, dict) and isinstance(psop.get("id"), str):
                if psop["id"] in index:
                    log.warning("duplicate scenario id %r in %s overrides earlier file",
                                psop["id"], path)
                index[psop["id"]] = psop
            else:
                log.warning("scenario file %s has no usable id, skipped", path)
        if not index:
            log.warning("PSOP index is empty; scenario lookups will miss (dir: %s)", scenario_dir)
        return index

    def _find_psop(self, workflow_id):
        return self._psop_by_id.get(workflow_id)

    def _storage_report(self, report_path):
        storage_path = report_path.with_name(report_path.stem + ".storage.json")
        return self._read_json(storage_path) if storage_path.exists() else {}

    @staticmethod
    def _report_service_name(report):
        if report.get("serviceName"):
            return report["serviceName"]
        if report.get("transportMode") in ("memory", "http") and report.get("case") in ("success", "authorization-denied"):
            return "complaint-demo-" + report["case"]
        return "complaint-waimo"

    def _metric_service_names(self, report, role_service_names, storage_service_name):
        """service 名单 = 自身服务名 + 该 run 角色文件的 serviceName（tasks() 单次遍历已收好）。"""
        services = [storage_service_name or self._report_service_name(report)]
        for service_name in role_service_names:
            if service_name and service_name not in services:
                services.append(service_name)
        return services

    def _trace_id_for_run(self, run_id, workflow_id=""):
        """按 run_id 反查 traceId；workflow ID 可被多次执行共用，不能用于回退。"""
        def _query(should, sort):
            body = {"size": 1, "sort": sort, "_source": ["traceId"],
                    "query": {"bool": {"minimum_should_match": 1, "should": should}}}
            hits = self._request_json(self.opensearch_url + "/" + self.opensearch_index + "/_search", body)
            sources = hits.get("hits", {}).get("hits", [])
            return (sources[0].get("_source") or {}).get("traceId", "") if sources else ""

        if run_id:
            try:
                trace_id = _query([{"term": {"attributes.run_id.keyword": run_id}},
                                   {"term": {"attributes.run_id": run_id}}],
                                  [{"observedTimestamp": {"order": "asc", "unmapped_type": "date"}}])
                if trace_id:
                    return trace_id
            except SourceUnavailable:
                return ""
        return ""

    def _trace_summary_from_jaeger(self, trace_id):
        """Jaeger v3 trace 详情 → 与 trace-summaries 同形状的摘要（spanCount + 起止时间）。"""
        try:
            payload = self._request_json(self.jaeger_url + "/api/v3/traces/" + trace_id)
        except SourceUnavailable:
            return {}
        spans = []
        for rs in payload.get("result", {}).get("resourceSpans", []):
            for ss in rs.get("scopeSpans", []):
                spans.extend(ss.get("spans", []))
        if not spans:
            return {}
        starts = [int(s.get("startTimeUnixNano", "0")) for s in spans if s.get("startTimeUnixNano")]
        ends = [int(s.get("endTimeUnixNano", "0")) for s in spans if s.get("endTimeUnixNano")]
        if not starts:
            return {}
        return {"spanCount": len(spans),
                "minStartTimeUnixNano": str(min(starts)),
                "maxEndTimeUnixNano": str(max(ends))}

    def _metric_window(self, task, query):
        start = datetime.fromisoformat(task["startedAt"].replace("Z", "+00:00"))
        end = start + timedelta(milliseconds=max(task["durationMs"], 1_000)) + timedelta(seconds=30)
        start -= timedelta(seconds=15)
        if query.get("windowMin"):
            window = timedelta(minutes=min(max(int(query["windowMin"]), 1), 60))
            if task.get("timeMode") == "simulated":
                start = max(start, end - window)
            else:
                end = start + timedelta(seconds=15) + window
        return start, end

    @staticmethod
    def _prom_escape(value):
        return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")

    def _prom_query_range(self, expression, start, end, step):
        params = urlencode({"query": expression, "start": start.isoformat(), "end": end.isoformat(), "step": step})
        payload = self._request_json(self.prometheus_url + "/api/v1/query_range?" + params)
        if payload.get("status") != "success":
            raise SourceUnavailable("Prometheus query failed: " + str(payload.get("error", "unknown error")))
        return payload.get("data", {}).get("result", [])

    def _metric_token_total(self, task):
        """LLM inference token total from Prometheus, reusing metrics() for
        instance filtering so only this run's series are counted. Returns 0
        when Prometheus is unavailable or has no data."""
        if not task.get("startedAt"):
            return 0
        if not task.get("metricServiceNames") and not task.get("serviceName"):
            return 0
        try:
            met = self.metrics(task, {"windowMin": 0, "step": "15s"})
            total = 0
            for sg in met.get("signals", []):
                if sg.get("name") not in ("inputTokens", "outputTokens"):
                    continue
                for ser in sg.get("series", []):
                    vals = ser.get("values", [])
                    if vals:
                        try:
                            total += float(vals[-1][1])
                        except (ValueError, IndexError):
                            pass
            return int(total) if total > 0 else 0
        except SourceUnavailable:
            return 0

    # RE2 正则元字符（label 匹配用）；run id 字符集是 [a-zA-Z0-9._-]，仅 "." 需要
    # 转义。不用 re.escape：它会转义 "-" 成 "\-"，引入与裸 PromQL 验证时不同的
    # 表达式形态。
    _REGEX_META = ".+*?()[]{}^$|\\"

    def _prom_regex_escape(self, value):
        return "".join(ch if ch not in self._REGEX_META else "\\" + ch for ch in str(value))

    def get_batch_run_metric_tokens(self, run_ids, baseline_from, anchor):
        """Token counter totals for a batch of runs, one instant query per
        metric (A1 of the token-baseline rework).

        The caller (anomaly detection skeleton) has already picked the runs:
        same workflow type, started inside the window, completed before
        ``anchor``. Every member's samples therefore fall inside
        (baseline_from, anchor] and the per-series ``max_over_time`` equals the
        final counter value; a run whose series are missing is simply absent
        from the result (the caller records 0 for it).

        ``baseline_from``/``anchor`` are tz-aware datetimes; the lookback range
        is derived from their span so the query window matches the skeleton's
        list window exactly.
        Returns {run_id: {"inputTokens": int, "outputTokens": int}}.
        """
        run_ids = [str(run_id) for run_id in run_ids if run_id]
        if not run_ids or baseline_from is None or anchor is None:
            return {}
        ids_rx = "|".join(self._prom_regex_escape(run_id) for run_id in run_ids)
        lookback = "%ds" % max(1, int((anchor - baseline_from).total_seconds()))
        results = {}
        for key in ("inputTokens", "outputTokens"):
            expression = ('sum by (demo_run_id) (max_over_time(%s{demo_run_id=~"%s"}[%s]))'
                          % (self.METRICS[key], self._prom_escape(ids_rx), lookback))
            payload = self._post_form_json(self.prometheus_url + "/api/v1/query",
                                           {"query": expression, "time": anchor.isoformat()})
            if payload.get("status") != "success":
                raise SourceUnavailable("Prometheus query failed: " + str(payload.get("error", "unknown error")))
            for series in payload.get("data", {}).get("result", []):
                run_id = (series.get("metric") or {}).get("demo_run_id")
                if not run_id:
                    continue
                try:
                    value = float(series["value"][1])
                except (KeyError, IndexError, TypeError, ValueError):
                    continue
                results.setdefault(run_id, {})[key] = int(value + 0.5)
        return results

    def _request_json(self, url, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = Request(url, data=data, headers={"content-type": "application/json"} if data else {})
        try:
            with urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except (HTTPError, URLError, OSError, ValueError) as error:
            raise SourceUnavailable(str(error)) from error

    def _post_form_json(self, url, form):
        """POST with a form-encoded body (Prometheus /api/v1/query accepts
        query and time as form fields; body transport keeps long regexes off
        the URL line)."""
        request = Request(url, data=urlencode(form).encode("utf-8"),
                          headers={"content-type": "application/x-www-form-urlencoded"})
        try:
            with urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except (HTTPError, URLError, OSError, ValueError) as error:
            raise SourceUnavailable(str(error)) from error

    def _check(self, url):
        try:
            self._request_json(url)
            return "ready"
        except SourceUnavailable:
            return "unavailable"

    @staticmethod
    def _read_json(path):
        with path.open(encoding="utf-8") as file:
            return json.load(file)

    @staticmethod
    def _filter_resource_spans(resource_spans, span_id):
        filtered = []
        for resource_span in resource_spans:
            scopes = []
            for scope in resource_span.get("scopeSpans", []):
                spans = [span for span in scope.get("spans", []) if span.get("spanId") == span_id]
                if spans:
                    scopes.append({**scope, "spans": spans})
            if scopes:
                filtered.append({**resource_span, "scopeSpans": scopes})
        return filtered

    @staticmethod
    def _log_record(source):
        attributes = source.get("attributes") if isinstance(source.get("attributes"), dict) else {}
        number = source.get("severityNumber", 0)
        severity = source.get("severityText") or next((name for minimum, name in ((21, "FATAL"), (17, "ERROR"), (13, "WARN"), (9, "INFO"), (5, "DEBUG"), (1, "TRACE")) if number >= minimum), "")
        event_name = source.get("event_name") or source.get("eventName") or attributes.get("event.name", "")
        return {"timeUnixNano": source.get("timeUnixNano") or WorkflowRepository._timestamp_nanos(source.get("time")),
                "observedTimestampUnixNano": source.get("observedTimestampUnixNano") or WorkflowRepository._timestamp_nanos(source.get("observedTimestamp")),
                "severityText": severity, "severityNumber": number,
                "eventName": event_name,
                "body": {"stringValue": source.get("body", "")},
                "attributes": [{"key": key, "value": {"stringValue": str(value)}} for key, value in attributes.items()],
                "traceId": source.get("traceId", ""), "spanId": source.get("spanId", "")}

    @staticmethod
    def _timestamp_nanos(value):
        if not value:
            return "0"
        match = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)", str(value))
        if not match:
            return "0"
        base = datetime.fromisoformat(match.group(1) + match.group(3).replace("Z", "+00:00"))
        seconds = int((base - datetime(1970, 1, 1, tzinfo=timezone.utc)).total_seconds())
        return str(seconds * 1_000_000_000 + int((match.group(2) or "").ljust(9, "0")))

    @staticmethod
    def _last_value(signals, name):
        signal = next((item for item in signals if item["name"] == name), None)
        if not signal or not signal["series"]:
            return None
        values = signal["series"][0].get("values", [])
        return float(values[-1][1]) if values else None

    @classmethod
    def _ratio(cls, signals, numerator, denominator):
        top = cls._last_value(signals, numerator)
        bottom = cls._last_value(signals, denominator)
        return top / bottom if top is not None and bottom else None
