# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import mkdtemp
from unittest.mock import patch

from observability_query_service.repository import WorkflowRepository, SourceUnavailable
from observability_query_service.service import InvalidQuery, WorkflowQueryService


class BatchRunMetricTokensTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(mkdtemp())
        self.repo = WorkflowRepository(self.root, "http://prom", "http://jaeger", "http://search", "logs", 1000)
        self.baseline_from = datetime(2026, 12, 20, 4, 1, 52, tzinfo=timezone.utc)
        self.anchor = datetime(2026, 12, 21, 4, 1, 52, tzinfo=timezone.utc)

    def _capture(self, responses):
        """responses: metric-name fragment → payload; captures (url, form)."""
        seen = []

        def post_form(url, form):
            seen.append((url, form))
            for fragment, payload in responses.items():
                if fragment in form["query"]:
                    return payload
            raise AssertionError("unexpected query: " + form["query"])

        return seen, post_form

    def test_builds_regex_and_time_and_merges_input_output(self):
        seen, post_form = self._capture({
            "input_tokens_total": {"status": "success", "data": {"result": [
                {"metric": {"demo_run_id": "run-1"}, "value": [0, "883"]},
                {"metric": {"demo_run_id": "run-2"}, "value": [0, "442"]},
            ]}},
            "output_tokens_total": {"status": "success", "data": {"result": [
                {"metric": {"demo_run_id": "run-1"}, "value": [0, "121"]},
            ]}},
        })
        with patch.object(self.repo, "_post_form_json", side_effect=post_form):
            result = self.repo.get_batch_run_metric_tokens(["run-1", "run-2"], self.baseline_from, self.anchor)
        self.assertEqual(result, {
            "run-1": {"inputTokens": 883, "outputTokens": 121},
            "run-2": {"inputTokens": 442},
        })
        # 两条查询（input/output）：POST form、评估时刻 = anchor、回看 24h、正则锚定全部 runId
        self.assertEqual(len(seen), 2)
        for url, form in seen:
            self.assertEqual(url, "http://prom/api/v1/query")
            self.assertEqual(form["time"], "2026-12-21T04:01:52+00:00")
            self.assertIn("[86400s]", form["query"])
            self.assertIn('"run-1|run-2"', form["query"])

    def test_regex_escapes_ids_and_quotes(self):
        seen, post_form = self._capture({
            "input_tokens_total": {"status": "success", "data": {"result": []}},
            "output_tokens_total": {"status": "success", "data": {"result": []}},
        })
        with patch.object(self.repo, "_post_form_json", side_effect=post_form):
            self.repo.get_batch_run_metric_tokens(["run.1", 'we"ird'], self.baseline_from, self.anchor)
        for _, form in seen:
            # 正则层 \. → PromQL 字符串层 \\. ；引号转义；"-" 不转义（与裸 PromQL 验证同形态）
            self.assertIn("run\\\\.1", form["query"])
            self.assertIn('we\\"ird', form["query"])
            self.assertNotIn("\\-", form["query"])

    def test_empty_ids_returns_empty_without_query(self):
        with patch.object(self.repo, "_post_form_json") as post_form:
            self.assertEqual(self.repo.get_batch_run_metric_tokens([], self.baseline_from, self.anchor), {})
            post_form.assert_not_called()

    def test_missing_run_stays_absent(self):
        _, post_form = self._capture({
            "input_tokens_total": {"status": "success", "data": {"result": [
                {"metric": {"demo_run_id": "run-1"}, "value": [0, "883"]},
            ]}},
            "output_tokens_total": {"status": "success", "data": {"result": []}},
        })
        with patch.object(self.repo, "_post_form_json", side_effect=post_form):
            result = self.repo.get_batch_run_metric_tokens(["run-1", "run-9"], self.baseline_from, self.anchor)
        self.assertNotIn("run-9", result)
        self.assertIn("run-1", result)

    def test_prometheus_failure_raises_source_unavailable(self):
        _, post_form = self._capture({
            "input_tokens_total": {"status": "error", "error": "boom"},
            "output_tokens_total": {"status": "success", "data": {"result": []}},
        })
        with patch.object(self.repo, "_post_form_json", side_effect=post_form):
            with self.assertRaises(SourceUnavailable):
                self.repo.get_batch_run_metric_tokens(["run-1"], self.baseline_from, self.anchor)

    def test_lookback_follows_window_span_not_hardcoded_24h(self):
        seen, post_form = self._capture({
            "input_tokens_total": {"status": "success", "data": {"result": []}},
            "output_tokens_total": {"status": "success", "data": {"result": []}},
        })
        with patch.object(self.repo, "_post_form_json", side_effect=post_form):
            self.repo.get_batch_run_metric_tokens(["run-1"], self.anchor - timedelta(hours=6), self.anchor)
        for _, form in seen:
            self.assertIn("[21600s]", form["query"])  # 6h window


class RunMetricTokensEndpointTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(mkdtemp())
        self.repo = WorkflowRepository(self.root, "http://prom", "http://jaeger", "http://search", "logs", 1000)
        self.service = WorkflowQueryService(self.repo)

    def _query(self, **overrides):
        body = {"runIds": ["run-1"],
                "baselineFrom": "2026-12-20T04:01:52Z",
                "anchor": "2026-12-21T04:01:52Z"}
        body.update(overrides)
        return body

    def test_validates_and_delegates_to_repository(self):
        with patch.object(self.repo, "get_batch_run_metric_tokens",
                          return_value={"run-1": {"inputTokens": 883}}) as batch:
            result = self.service.get_run_metric_tokens(self._query())
        self.assertEqual(result, {"runs": {"run-1": {"inputTokens": 883}}})
        batch.assert_called_once()
        args = batch.call_args[0]
        self.assertEqual(args[0], ["run-1"])
        self.assertEqual(args[1], datetime(2026, 12, 20, 4, 1, 52, tzinfo=timezone.utc))
        self.assertEqual(args[2], datetime(2026, 12, 21, 4, 1, 52, tzinfo=timezone.utc))

    def test_rejects_missing_or_empty_run_ids(self):
        with self.assertRaises(InvalidQuery):
            self.service.get_run_metric_tokens({})  # body 缺 runIds
        for bad in ({"runIds": []}, {"runIds": "run-1"}, {"runIds": [None]}):
            with self.assertRaises(InvalidQuery):
                self.service.get_run_metric_tokens({**self._query(), **bad})

    def test_rejects_bad_timestamps_and_reversed_window(self):
        with self.assertRaises(InvalidQuery):
            self.service.get_run_metric_tokens(self._query(baselineFrom="not-a-time"))
        with self.assertRaises(InvalidQuery):
            self.service.get_run_metric_tokens(self._query(anchor="2026-12-19T00:00:00Z"))

    def test_rejects_oversized_run_id_lists(self):
        with self.assertRaises(InvalidQuery):
            self.service.get_run_metric_tokens(self._query(runIds=["run-%d" % i for i in range(1001)]))

    def test_prometheus_unavailable_returns_contract_error_not_raise(self):
        # Prometheus 故障时端点返回 200 + 契约错误形态（对齐 get_metric_window / signal），
        # 而不是把 SourceUnavailable 抛穿 do_POST 断开连接。
        with patch.object(self.repo, "get_batch_run_metric_tokens",
                          side_effect=SourceUnavailable("Prometheus query failed: boom")):
            result = self.service.get_run_metric_tokens(self._query())
        self.assertEqual(result["runs"], {})
        self.assertTrue(result["partial"])
        self.assertEqual(result["sourceStatus"], {"metric": {"status": "unavailable"}})
        self.assertEqual(result["error"]["code"], "SOURCE_UNAVAILABLE")
        self.assertIn("Prometheus query failed", result["error"]["message"])


if __name__ == "__main__":
    unittest.main()
