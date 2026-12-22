# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from observability_query_service.repository import SourceUnavailable, WorkflowRepository
from observability_query_service.service import WorkflowQueryService


class StorageQueryTests(unittest.TestCase):
    def test_linked_stream_spans_are_bounded_and_keep_link_identity(self):
        root, entry = "a" * 32, "b" * 16
        other, event = "c" * 32, "d" * 16
        base = [{"resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "agent"}}]},
                 "scopeSpans": [{"spans": [{"traceId": root, "spanId": entry, "kind": 2, "name": "SendStreamingMessage"}]}]}]
        linked = {"resource": base[0]["resource"], "scopeSpans": [{"spans": [
            {"traceId": other, "spanId": event, "name": "SendStreamingMessage-event", "kind": 2}]}]}
        def request(url, body=None):
            if url.endswith("/_search"):
                filters = body["query"]["bool"]["filter"]
                self.assertIn({"term": {"process.serviceName": "agent"}}, filters)
                return {"hits": {"hits": [{"_source": {"traceID": other, "spanID": event}}]}}
            return {"result": {"resourceSpans": [linked]}}
        with patch.object(self.repo, "_request_json", side_effect=request):
            spans, partial = self.repo._linked_stream_spans(root, base)
        self.assertFalse(partial)
        self.assertEqual(spans[0]["scopeSpans"][0]["spans"][0]["relatedTo"],
                         {"traceId": root, "spanId": entry, "type": "span_link"})

    def test_linked_stream_search_failure_is_partial(self):
        root = "a" * 32
        base = [{"resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "agent"}}]},
                 "scopeSpans": [{"spans": [{"spanId": "b" * 16, "kind": 2, "name": "SendStreamingMessage"}]}]}]
        with patch.object(self.repo, "_request_json", side_effect=SourceUnavailable("offline")):
            self.assertEqual(self.repo._linked_stream_spans(root, base), ([], True))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "run-1.json").write_text(json.dumps({
            "runId": "run-1", "workflowId": "unknown", "success": True,
            "serviceName": "complaint-waimo", "history": []
        }), encoding="utf-8")
        self.repo = WorkflowRepository(self.root, "http://prom", "http://jaeger", "http://search", "logs", 1000)

    def test_tasks_skip_dotted_stem_role_reports(self):
        (self.root / "run-1.west.json").write_text(json.dumps({
            "runId": "run-1", "workflowId": "unknown", "success": True,
            "serviceName": "complaint-west", "history": []
        }), encoding="utf-8")
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            tasks = self.repo.tasks()
        self.assertEqual([task["runId"] for task in tasks], ["run-1"])
        self.assertEqual(tasks[0]["metricServiceNames"], ["complaint-waimo", "complaint-west"])

    def test_tasks_skips_role_file_with_non_object_json(self):
        (self.root / "run-1.west.json").write_text(json.dumps(["not", "an", "object"]), encoding="utf-8")
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            tasks = self.repo.tasks()
        self.assertEqual([task["runId"] for task in tasks], ["run-1"])
        self.assertEqual(tasks[0]["metricServiceNames"], ["complaint-waimo"])

    def test_tasks_hits_cache_until_directory_changes(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            first = self.repo.tasks()
            with patch.object(self.repo, "_read_json") as read_json:
                second = self.repo.tasks()
            self.assertFalse(read_json.called)
        self.assertEqual(first, second)

    def test_tasks_cache_invalidates_when_new_report_arrives(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            self.assertEqual(len(self.repo.tasks()), 1)
            (self.root / "run-2.json").write_text(json.dumps({
                "runId": "run-2", "workflowId": "unknown", "success": True,
                "serviceName": "complaint-waimo", "history": []
            }), encoding="utf-8")
            # 显式推进目录 mtime：粗粒度文件系统（如部分 CI 挂载卷为 1s）上
            # 两次写入可能落同一时间戳，靠真实时钟会让断言随机失败。
            os.utime(self.root, ns=(10**18, 10**18))
            tasks = self.repo.tasks()
        self.assertEqual({task["runId"] for task in tasks}, {"run-1", "run-2"})

    def test_tasks_skips_malformed_main_report_without_failing_list(self):
        (self.root / "run-bad.json").write_text(
            json.dumps({"runId": "run-bad", "history": None}), encoding="utf-8")
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            tasks = self.repo.tasks()
        self.assertEqual([task["runId"] for task in tasks], ["run-1"])

    def test_tasks_does_not_cache_result_of_failed_parse(self):
        # 造数写到一半的报告被读到（JSON 解析失败）→ 缺失不进缓存；
        # 文件随后写完（原地更新，目录 mtime 不变）→ 下次请求重读后自愈。
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            self.repo.tasks()  # 首次成功，建立缓存（fingerprint = 当时 mtime）
            half_written = self.root / "run-2.json"
            half_written.write_text('{"runId": "run-2", "hi', encoding="utf-8")
            # 固定目录 mtime：半成品是新文件会改 mtime，之后原地写完内容不再变。
            os.utime(self.root, ns=(10**18, 10**18))
            self.assertEqual([task["runId"] for task in self.repo.tasks()], ["run-1"])
            half_written.write_text(json.dumps({
                "runId": "run-2", "workflowId": "unknown", "success": True,
                "serviceName": "complaint-waimo", "history": []
            }), encoding="utf-8")
            tasks = self.repo.tasks()
        self.assertEqual({task["runId"] for task in tasks}, {"run-1", "run-2"})

    def test_tasks_does_not_cache_result_of_malformed_main_report(self):
        # 主报告可解析但结构畸形（history 非 list，_task_from_report 抛错）→ 缺失
        # 同样不进缓存（stale 覆盖 _task_from_report 失败分支）；原地修复后自愈。
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            self.repo.tasks()  # 首次成功，建立缓存
            malformed = self.root / "run-2.json"
            malformed.write_text(json.dumps({
                "runId": "run-2", "workflowId": "unknown", "success": True,
                "serviceName": "complaint-waimo", "history": None
            }), encoding="utf-8")
            os.utime(self.root, ns=(10**18, 10**18))  # 固定目录 mtime
            self.assertEqual([task["runId"] for task in self.repo.tasks()], ["run-1"])
            malformed.write_text(json.dumps({
                "runId": "run-2", "workflowId": "unknown", "success": True,
                "serviceName": "complaint-waimo", "history": []
            }), encoding="utf-8")
            tasks = self.repo.tasks()
        self.assertEqual({task["runId"] for task in tasks}, {"run-1", "run-2"})

    def test_tasks_cache_is_not_polluted_by_enrichment(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            task = self.repo.tasks()[0]
            self.repo.enrich_workflow_summary(task)
            cached = self.repo.tasks()[0]
        self.assertNotIn("automated", cached)
        self.assertNotIn("tokens", cached)
        self.assertNotIn("summaryStatus", cached)

    def test_tasks_cache_is_not_polluted_by_nested_field_mutation(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            task = self.repo.tasks()[0]
            task["steps"].append({"name": "extra", "owner": "", "status": ""})
            task["metricServiceNames"].append("mutated-service")
            cached = self.repo.tasks()[0]
        self.assertEqual(cached["steps"], [])
        self.assertEqual(cached["metricServiceNames"], ["complaint-waimo"])

    def test_native_histogram_series_and_duration_average(self):
        task = {"runId": "run-1", "workflowId": "w", "spanCount": 1,
                "startedAt": "2026-11-28T00:00:00Z", "durationMs": 1000, "metricServiceNames": ["complaint-waimo"]}
        def query(expression, start, end, step):
            if expression.startswith("gen_ai_agent_a2at_workflow_duration_seconds{"):
                return [{"metric": {}, "histograms": [[1, {"count": "2", "sum": "0.3", "buckets": [[0, "1", "2", "2"]]}]]}]
            return []
        with patch.object(self.repo, "_prom_query_range", side_effect=query):
            out = self.repo.metrics(task, {})
        signals = {signal["name"]: signal for signal in out["signals"]}
        self.assertEqual(signals["workflowDuration"]["series"][0]["histograms"][0][1]["count"], "2")
        self.assertEqual(out["summary"]["workflowDuration"]["avg"], 0.15)
        self.assertEqual(out["summary"]["workflowDuration"]["unit"], "s")

    def test_trace_id_requires_exact_log_match_and_no_nearest_trace_guess(self):
        requests = []
        def request(url, body=None):
            requests.append((url, body))
            return {"hits": {"hits": []}}
        with patch.object(self.repo, "_request_json", side_effect=request):
            task = self.repo.find("run-1")
        self.assertEqual(task["traceId"], "")
        self.assertFalse(any("trace-summaries" in url for url, _ in requests))
        self.assertIn({"term": {"attributes.run_id": "run-1"}}, requests[0][1]["query"]["bool"]["should"])
        self.assertEqual(len(requests), 1, "must not fall back to shared workflow id")

    def test_metric_series_are_restricted_to_trace_instances_when_available(self):
        task = {"runId": "run-1", "workflowId": "w", "spanCount": 1,
                "startedAt": "2026-11-28T00:00:00Z", "durationMs": 1000,
                "metricServiceNames": ["complaint-waimo"]}
        trace = {"resourceSpans": [{"resource": {"attributes": [
            {"key": "service.name", "value": {"stringValue": "complaint-waimo"}},
            {"key": "service.instance.id", "value": {"stringValue": "ours"}}]}}]}
        series = [{"metric": {"service_name": "complaint-waimo", "instance": value}, "values": [[1, "1"]]}
                  for value in ("ours", "other")]
        with patch.object(self.repo, "trace", return_value=trace), \
             patch.object(self.repo, "_prom_query_range", return_value=series):
            result = self.repo.metrics(task, {"metric": "workflowCount"})
        self.assertEqual(result["collection"]["scope"], "instance")
        self.assertEqual([s["metric"]["instance"] for s in result["signals"][0]["series"]], ["ours"])

    def test_metric_series_fall_back_when_instance_label_is_missing(self):
        task = {"runId": "run-1", "workflowId": "w", "spanCount": 1,
                "startedAt": "2026-11-28T00:00:00Z", "durationMs": 1000,
                "metricServiceNames": ["complaint-waimo"]}
        trace = {"resourceSpans": [{"resource": {"attributes": [
            {"key": "service.name", "value": {"stringValue": "complaint-waimo"}},
            {"key": "service.instance.id", "value": {"stringValue": "ours"}}]}}]}
        series = [{"metric": {"service_name": "complaint-waimo"}, "values": [[1, "1"]]}]
        with patch.object(self.repo, "trace", return_value=trace), \
             patch.object(self.repo, "_prom_query_range", return_value=series):
            result = self.repo.metrics(task, {"metric": "workflowCount"})
        self.assertEqual(result["collection"]["scope"], "service")
        self.assertEqual(result["signals"][0]["series"], series)

    def test_simulated_metric_window_ends_at_workflow_end(self):
        task = {"startedAt": "2026-11-28T00:00:00Z", "durationMs": 7_200_000,
                "timeMode": "simulated"}
        start, end = self.repo._metric_window(task, {"windowMin": 5})
        self.assertEqual(start.isoformat(), "2026-11-28T01:55:30+00:00")
        self.assertEqual(end.isoformat(), "2026-11-28T02:00:30+00:00")
        task["timeMode"] = "physical"
        start, end = self.repo._metric_window(task, {"windowMin": 5})
        self.assertEqual(end.isoformat(), "2026-11-28T00:05:00+00:00")

    def test_signals_query_three_backends(self):
        task = {"runId": "run-1", "workflowId": "w", "traceId": "abc", "spanCount": 1,
                "startedAt": "2026-11-28T00:00:00Z", "durationMs": 1000, "metricServiceNames": ["complaint-waimo"]}
        def request(url, body=None):
            if "/api/v3/traces/" in url:
                return {"result": {"resourceSpans": [{"scopeSpans": [{"spans": [{"spanId": "1"}]}]}]}}
            if "/_search" in url:
                return {"hits": {"total": {"value": 1}, "hits": [{"_source": {"body": "ok"}}]}}
            return {"status": "success", "data": {"result": [{"values": [[1, "2"]]}]}}
        with patch.object(self.repo, "_request_json", side_effect=request):
            self.assertEqual(self.repo.trace(task, {})["sourceStatus"]["trace"]["status"], "ready")
            self.assertEqual(self.repo.logs(task, {})["items"][0]["body"]["stringValue"], "ok")
            metrics = self.repo.metrics(task, {"metric": "workflowCount"})
            self.assertEqual(metrics["collection"]["scope"], "service")
            self.assertTrue(metrics["partial"])

    def test_single_jvm_report_uses_case_service_name_for_metrics(self):
        report = {"runId": "single", "case": "success", "transportMode": "http", "history": []}
        self.assertEqual(self.repo._report_service_name(report), "complaint-demo-success")
        self.assertEqual(self.repo._metric_service_names(report, [], None),
                         ["complaint-demo-success"])
        self.assertEqual(self.repo._metric_service_names(report, ["complaint-x"], None),
                         ["complaint-demo-success", "complaint-x"])
        report["case"] = "authorization-denied"
        self.assertEqual(self.repo._report_service_name(report), "complaint-demo-authorization-denied")
        report["serviceName"] = "explicit-service"
        self.assertEqual(self.repo._report_service_name(report), "explicit-service")
        self.assertEqual(self.repo._report_service_name({"transportMode": "multi-http"}), "complaint-waimo")

    def test_logs_match_run_or_trace_and_convert_storage_fields(self):
        task = {"runId": "run-1", "traceId": "abc"}
        response = {"hits": {"total": {"value": 1}, "hits": [{"_source": {
            "body": "step started", "traceId": "abc", "severityNumber": 9,
            "severityText": "", "time": "1970-01-01T00:00:00Z",
            "observedTimestamp": "2026-11-30T07:25:37.918424830Z"}}]}}
        with patch.object(self.repo, "_request_json", return_value=response) as request:
            result = self.repo.logs(task, {"severity": "INFO"})
        clauses = request.call_args.args[1]["query"]["bool"]["should"]
        self.assertIn({"term": {"traceId": "abc"}}, clauses)
        self.assertEqual(result["items"][0]["severityText"], "INFO")
        self.assertEqual(result["items"][0]["timeUnixNano"], "0")
        self.assertEqual(result["items"][0]["observedTimestampUnixNano"], "1796023537918424830")
        self.assertIn("range", request.call_args.args[1]["query"]["bool"]["filter"][0]["bool"]["should"][1])

    def test_logs_return_event_name_from_storage_or_attributes(self):
        task = {"runId": "run-1", "traceId": "abc"}
        response = {"hits": {"total": {"value": 2}, "hits": [{"_source": {
            "body": "message sent", "event_name": "a2a.message.sent"}}, {"_source": {
            "body": "step completed", "attributes": {"event.name": "workflow.step.completed"}}}]}}
        with patch.object(self.repo, "_request_json", return_value=response):
            result = self.repo.logs(task, {})
        self.assertEqual([item["eventName"] for item in result["items"]],
                         ["a2a.message.sent", "workflow.step.completed"])

    def test_logs_do_not_match_unrelated_traces_and_report_truncation(self):
        with patch.object(self.repo, "_request_json", return_value={"hits": {"total": {"value": 201}, "hits": []}}) as request:
            result = self.repo.logs({"runId": "run-1", "traceId": ""}, {})
        self.assertTrue(result["partial"])
        self.assertEqual(len(request.call_args.args[1]["query"]["bool"]["should"]), 2)

    def test_trace_details_supply_real_time_without_storage_report(self):
        trace = {"result": {"resourceSpans": [{"scopeSpans": [{"spans": [
            {"traceId": "abc", "startTimeUnixNano": "1000000000", "endTimeUnixNano": "3500000000"},
            {"traceId": "abc", "startTimeUnixNano": "2000000000", "endTimeUnixNano": "3000000000"}]}]}]}}
        with patch.object(self.repo, "_trace_id_for_run", return_value="abc"), \
             patch.object(self.repo, "_request_json", return_value=trace):
            task = self.repo.find("run-1")
        self.assertEqual(task["startedAt"], "1970-01-01T00:00:01Z")
        self.assertEqual(task["durationMs"], 2500)
        self.assertEqual(task["spanCount"], 2)

    def test_new_catalog_metrics_are_selectable(self):
        self.assertEqual(self.repo.METRICS["authorizationCount"], "gen_ai_agent_a2at_authorization_count_total")
        self.assertEqual(self.repo.METRICS["authorizationDuration"], "gen_ai_agent_a2at_authorization_duration_seconds")
        self.assertNotIn("authorizationExecuteCount", self.repo.METRICS)
        task = {"runId": "run-1", "workflowId": "w", "spanCount": 0,
                "startedAt": "2026-11-28T00:00:00Z", "durationMs": 1000, "metricServiceNames": ["complaint-waimo"]}
        with patch.object(self.repo, "_prom_query_range", return_value=[]) as query:
            for key in ("taskCount", "stepCount", "substepCount", "authorizationCount", "authorizationDuration", "inputTokens", "outputTokens", "streamingDuration"):
                result = self.repo.metrics(task, {"metric": key})
                self.assertEqual(len(result["signals"]), 1, key)
                self.assertTrue(any(self.repo.METRICS[key] in call.args[0] for call in query.call_args_list))

    def test_unavailable_source_is_reported(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value="abc"), \
             patch.object(self.repo, "_request_json", side_effect=SourceUnavailable("offline")):
            result = WorkflowQueryService(self.repo).get_trace("run-1", {})
        self.assertTrue(result["partial"])
        self.assertEqual(result["sourceStatus"]["trace"]["status"], "unavailable")

    def test_find_returns_psop_from_startup_index(self):
        psop = {"id": "unknown", "name": "complaint-handling"}
        self.repo._psop_by_id = {"unknown": psop}
        with patch.object(self.repo, "_trace_id_for_run", return_value=""):
            task = self.repo.find("run-1")
        # tasks() 返回深拷贝（防缓存污染），psop 不再以索引内原引用暴露。
        self.assertEqual(task["psop"], psop)

    def test_detail_reports_actual_health_and_missing_psop(self):
        with patch.object(self.repo, "_trace_id_for_run", return_value=""), \
             patch.object(self.repo, "health", return_value={"trace": "unavailable", "log": "ready", "metric": "ready"}):
            result = WorkflowQueryService(self.repo).get_workflow("run-1")
        self.assertIsNone(result["psop"])
        self.assertTrue(result["partial"])
        self.assertEqual(result["sourceStatus"]["trace"]["status"], "unavailable")

    def test_prometheus_error_is_not_treated_as_empty(self):
        with patch.object(self.repo, "_request_json", return_value={"status": "error", "error": "bad query"}):
            from datetime import datetime, timezone
            now = datetime.now(timezone.utc)
            with self.assertRaises(SourceUnavailable):
                self.repo._prom_query_range("x", now, now, 15)

    def test_summary_uses_workflow_ancestry_and_separates_token_sides(self):
        def attr(key, value):
            return {"key": key, "value": value}
        spans = [
            {"spanId": "root", "name": "workflow", "attributes": [
                attr("gen_ai.agent.a2at.workflow.id", {"stringValue": "w"}),
                attr("gen_ai.agent.a2at.workflow.automated", {"boolValue": True})]},
            {"spanId": "s1", "parentSpanId": "root", "name": "step.a"},
            {"spanId": "nested", "parentSpanId": "s1", "name": "workflow"},
            {"spanId": "s2", "parentSpanId": "nested", "name": "step.b"},
            {"spanId": "c", "parentSpanId": "s1", "name": "SendMessage", "kind": 3,
             "attributes": [attr("gen_ai.usage.input_tokens", {"intValue": "10"})]},
            {"spanId": "s", "parentSpanId": "c", "name": "SendMessage", "kind": 2,
             "attributes": [attr("gen_ai.usage.input_tokens", {"intValue": "20"})]},
            {"spanId": "e", "parentSpanId": "s", "name": "SendStreamingMessage-event", "kind": 2,
             "attributes": [attr("gen_ai.usage.input_tokens", {"intValue": "99"})]},
        ]
        task = {"traceId": "abc", "workflowId": "w"}
        with patch.object(self.repo, "trace", return_value={"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}):
            self.repo.enrich_workflow_summary(task)
        self.assertTrue(task["automated"])
        self.assertEqual((task["stepCount"], task["totalStepCount"]), (1, 2))
        self.assertEqual(task["tokens"]["client"]["input"], 10)
        self.assertEqual(task["tokens"]["server"]["input"], 20)
        self.assertIsNone(task["tokens"]["server"]["output"])
        self.assertTrue(task["tokens"]["partial"])

    def test_automation_rate_counts_unknown_in_denominator(self):
        tasks = [{"status": "success", "durationMs": 1, "automated": value} for value in (True, False, None)]
        result = WorkflowQueryService.aggregates(tasks)
        self.assertEqual(result["automatedCount"], 1)
        self.assertEqual(result["automationUnknownCount"], 1)
        self.assertEqual(result["automationRate"], 1 / 3)
        self.assertIsNone(WorkflowQueryService.aggregates([])["automationRate"])

    def test_physical_run_filters_by_id_without_trace_lookup(self):
        task = {"runId": "physical-1", "workflowId": "w", "spanCount": 1,
                "startedAt": "2026-12-14T09:00:00Z", "durationMs": 1_800_000,
                "timeMode": "physical", "isolatedMetricRunId": "physical-1",
                "metricServiceNames": ["complaint-west"]}
        with patch.object(self.repo, "_prom_query_range", return_value=[]) as query, patch.object(self.repo, "trace") as trace:
            out = self.repo.metrics(task, {"metric": "workflowCount", "windowMin": 5})
        trace.assert_not_called()
        self.assertEqual(out["collection"]["scope"], "run")
        self.assertIn('demo_run_id="physical-1"', query.call_args.args[0])

    def test_simulated_run_isolates_by_demo_run_id_and_escapes_promql(self):
        task = {"runId": "sim-1", "workflowId": "w", "spanCount": 1,
                "startedAt": "2026-12-14T09:00:00Z", "durationMs": 1_800_000,
                "timeMode": "simulated", "isolatedMetricRunId": 'run-"1"\\a',
                "metricServiceNames": ["complaint-waimo"]}
        calls = []
        def query(expression, start, end, step):
            calls.append((expression, start, end))
            return [{"metric": {"service_name": "complaint-waimo"}, "values": [[1, "1"]]}]
        with patch.object(self.repo, "_prom_query_range", side_effect=query):
            out = self.repo.metrics(task, {"metric": "workflowCount", "windowMin": 5})
        self.assertEqual(out["collection"]["scope"], "run")
        self.assertIn('demo_run_id="run-\\"1\\"\\\\a"', calls[0][0])
        self.assertEqual((calls[0][2] - calls[0][1]).total_seconds(), 300)
        self.assertEqual(calls[0][2].isoformat(), "2026-12-14T09:30:30+00:00")

    def test_summary_includes_late_streaming_end_tokens_without_double_counting(self):
        def attr(key, value):
            return {"key": key, "value": value}
        spans = [
            {"spanId": "root", "name": "workflow", "attributes": [
                attr("gen_ai.agent.a2at.workflow.id", {"stringValue": "w"}),
                attr("gen_ai.agent.a2at.workflow.automated", {"boolValue": True})]},
            {"spanId": "entry1", "parentSpanId": "root", "name": "SendStreamingMessage", "kind": 2},
            {"spanId": "end1", "name": "SendStreamingMessage-end", "kind": 2,
             "relatedTo": {"traceId": "abc", "spanId": "entry1", "type": "span_link"},
             "attributes": [
                 attr("gen_ai.usage.input_tokens", {"intValue": "30"}),
                 attr("gen_ai.usage.output_tokens", {"intValue": "12"})]},
            {"spanId": "entry2", "parentSpanId": "root", "name": "SendStreamingMessage", "kind": 2,
             "attributes": [attr("gen_ai.usage.input_tokens", {"intValue": "5"})]},
            {"spanId": "end2", "name": "SendStreamingMessage-end", "kind": 2,
             "relatedTo": {"traceId": "abc", "spanId": "entry2", "type": "span_link"},
             "attributes": [attr("gen_ai.usage.input_tokens", {"intValue": "5"})]},
        ]
        task = {"traceId": "abc", "workflowId": "w"}
        with patch.object(self.repo, "trace", return_value={"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}):
            self.repo.enrich_workflow_summary(task)
        self.assertEqual(task["tokens"]["server"]["input"], 35)
        self.assertEqual(task["tokens"]["server"]["output"], 12)


if __name__ == "__main__":
    unittest.main()
