# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

import unittest
import json
import threading
from decimal import Decimal
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from observability_query_service.repository import SourceUnavailable, WorkflowRepository
from observability_query_service.window_metrics import query_window
from observability_query_service.server import create_handler
from observability_query_service.service import WorkflowQueryService


def series(instance, start, values, **labels):
    return {"metric": {"job": "agent", "instance": instance, "otel_start_ns": str(start), **labels},
            "values": values}


def histogram_series(instance, start, samples, **labels):
    return {"metric": {"job": "agent", "instance": instance, "otel_start_ns": str(start), **labels},
            "histograms": [[timestamp, {"count": str(count), "sum": str(total)}] for timestamp, count, total in samples]}


class WindowMetricTests(unittest.TestCase):
    def setUp(self):
        self.repo = WorkflowRepository(".", "http://prom", "", "", "", 1000)
        self.query = {"service": "agent", "metric": "workflowCount",
                      "from": "1970-01-01T00:01:40Z", "to": "1970-01-01T00:03:20Z"}

    def test_two_instances_are_summed_without_summing_repeated_samples(self):
        rows = [series("one", 110000000000, [[120, "1"], [150, "1"]]),
                series("two", 160000000000, [[170, "1"]])]
        with patch("observability_query_service.window_metrics._samples", return_value=rows):
            response = query_window(self.repo, self.query)
        self.assertEqual(response["groups"][0]["value"], 2)
        self.assertEqual(response["groups"][0]["quality"]["status"], "incomplete")
        self.assertIn("delivery_unknown", response["groups"][0]["quality"]["reasons"])

    def test_baseline_and_missing_identity(self):
        row = series("one", 1000000000, [[90, "5"], [120, "8"], [190, "10"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual(group["value"], 5)
        self.assertIn("sampled_boundary", group["quality"]["reasons"])
        del row["metric"]["instance"]
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            self.assertIsNone(query_window(self.repo, self.query)["groups"][0]["value"])

    def test_start_within_millisecond_rounding_tolerance_is_valid(self):
        # Prometheus 样本 ts 毫秒截断可让首样本比纳秒精度的 otel_start_ns 早 <1ms：
        # 差 2ms 以内不判 unknown_start（首样本 120s，起点 120.0009s）
        row = series("one", 120000900000, [[120, "1"], [150, "1"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual(group["value"], 1)
        self.assertNotIn("unknown_start", group["quality"]["reasons"])
        # 起点比首样本晚 2ms 以上仍判 unknown_start（首样本 120s，起点 120.005s）
        row = series("one", 120005000000, [[120, "1"], [150, "1"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("unknown_start", group["quality"]["reasons"])

    def test_histogram_uses_weighted_average_and_rejects_invalid_samples(self):
        self.query["metric"] = "workflowDuration"
        rows = [[histogram_series("a", 110000000000, [(120, 1, 3)]),
                 histogram_series("b", 110000000000, [(120, 2, 7)])]]
        with patch("observability_query_service.window_metrics._samples", side_effect=rows):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual((group["count"], group["sum"], group["average"]), (3, 10, 10 / 3))
        self.assertIsNone(group["buckets"])
        rows = [[histogram_series("a", 110000000000, [(120, 1, 3)]),
                 histogram_series("b", 110000000000, [(120, 2, 7), (150, 1, 7)])]]
        with patch("observability_query_service.window_metrics._samples", side_effect=rows):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["count"])
        self.assertIn("invalid_samples", group["quality"]["reasons"])

    def test_histogram_window_buckets_and_incompatible_boundaries(self):
        self.query["metric"] = "workflowDuration"
        def row(instance, origin, samples):
            return {"metric": {"instance": instance, "otel_start_ns": str(origin)},
                    "histograms": [[t, {"count": str(count), "sum": str(total), "buckets": buckets}]
                                   for t, count, total, buckets in samples]}
        a = row("a", 1000000000, [(90, 2, 3, [[0, "1", "2", "2"]]),
                                    (120, 4, 7, [[0, "1", "2", "3"], [0, "2", "4", "1"]])])
        b = row("b", 110000000000, [(120, 2, 3, [[0, "1", "2", "2"]])])
        with patch("observability_query_service.window_metrics._samples", return_value=[a, b]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual(group["count"], 4)
        self.assertEqual(group["buckets"], [{"lower": "1", "upper": "2", "boundary": 0, "count": 3},
                                            {"lower": "2", "upper": "4", "boundary": 0, "count": 1}])
        b["histograms"][0][1]["buckets"] = [[0, "1", "3", "2"]]
        with patch("observability_query_service.window_metrics._samples", return_value=[a, b]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual(group["count"], 4)
        self.assertIsNone(group["buckets"])
        self.assertIn("incompatible_bucket_boundaries", group["quality"]["reasons"])
        a["histograms"][1][1]["buckets"] = [[0, "1", "2", "1"], [0, "2", "4", "3"]]
        with patch("observability_query_service.window_metrics._samples", return_value=[a]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["buckets"])
        self.assertIn("invalid_or_missing_buckets", group["quality"]["reasons"])

    def test_histogram_allows_negative_observations(self):
        self.query["metric"] = "workflowDuration"
        rows = [[histogram_series("a", 1000000000, [(90, 2, 4), (120, 3, 1)])]]
        with patch("observability_query_service.window_metrics._samples", side_effect=rows):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertEqual((group["count"], group["sum"], group["average"]), (1, -3, -3))

    def test_invalid_queries_and_prometheus_warnings(self):
        with self.assertRaises(ValueError):
            query_window(self.repo, {**self.query, "metric": "x} or up"})
        with patch.object(self.repo, "_request_json", return_value={"status": "success", "warnings": ["partial"]}):
            with self.assertRaises(SourceUnavailable):
                query_window(self.repo, self.query)

    def test_overlapping_lifecycles_are_not_summed(self):
        rows = [series("same", 110000000000, [[150, "4"]]),
                series("same", 130000000000, [[170, "3"]])]
        with patch("observability_query_service.window_metrics._samples", return_value=rows):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("overlapping_lifecycles", group["quality"]["reasons"])

    def test_missing_start_and_counter_reset_are_not_silently_added(self):
        row = series("one", 0, [[120, "4"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("missing_start", group["quality"]["reasons"])
        row = series("one", 1000000000, [[90, "5"], [120, "2"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, self.query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("invalid_samples", group["quality"]["reasons"])

    def test_generic_counter_requires_collector_type_and_consistent_units(self):
        query = {**self.query, "metric": "custom_requests_total", "type": "counter"}
        row = series("one", 110000000000, [[120, "3"]])
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("missing_metric_metadata", group["quality"]["reasons"])
        row["metric"].update(otel_metric_kind="counter", otel_metric_unit="1")
        with patch("observability_query_service.window_metrics._samples", return_value=[row]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual((group["value"], group["unit"]), (3, "1"))
        other = series("two", 110000000000, [[120, "2"]], otel_metric_kind="counter", otel_metric_unit="ms")
        with patch("observability_query_service.window_metrics._samples", return_value=[row, other]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertIsNone(group["value"])
        self.assertIn("incompatible_units", group["quality"]["reasons"])

    def test_generic_histogram_checks_kind_metadata(self):
        query = {**self.query, "metric": "custom_duration_seconds", "type": "histogram"}
        labels = {"otel_metric_kind": "histogram", "otel_metric_unit": "s"}
        rows = [[histogram_series("a", 110000000000, [(120, 1, 2)], **labels)]]
        with patch("observability_query_service.window_metrics._samples", side_effect=rows):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual((group["count"], group["sum"], group["unit"]), (1, 2, "s"))

    def test_gauge_returns_latest_sample_per_instance_without_summing(self):
        query = {**self.query, "metric": "queue_depth", "type": "gauge"}
        rows = [series("a", 0, [[110, "4"], [150, "6"]], otel_metric_kind="gauge", otel_metric_unit="1"),
                series("b", 0, [[120, "2"]], otel_metric_kind="gauge", otel_metric_unit="1")]
        with patch("observability_query_service.window_metrics._samples", return_value=rows):
            groups = query_window(self.repo, query)["groups"]
        self.assertEqual([(g["dimensions"]["instance"], g["value"]) for g in groups], [("a", 6), ("b", 2)])
        self.assertEqual(groups[0]["observedAtUnixSeconds"], "150")
        del rows[0]["metric"]["otel_metric_kind"]
        with patch("observability_query_service.window_metrics._samples", return_value=rows):
            self.assertIsNone(query_window(self.repo, query)["groups"][0]["value"])

    def test_all_services_separates_counter_histogram_and_gauge(self):
        query = {key: value for key, value in self.query.items() if key != "service"}
        counter = [series("same", 110000000000, [[120, "2"]], service_name="a"),
                   series("same", 110000000000, [[120, "3"]], service_name="b"),
                   series("missing", 110000000000, [[120, "4"]])]
        histograms = [histogram_series("same", 110000000000, [(120, 1, 2)], service_name="a"),
                      histogram_series("same", 110000000000, [(120, 2, 6)], service_name="b")]
        gauges = [series("same", 0, [[120, "2"]], service_name=name,
                         otel_metric_kind="gauge", otel_metric_unit="1") for name in ("a", "b")]
        for metric, kind, rows, field, expected in (
                ("workflowCount", None, counter, "value", [2, 3, 4]),
                ("workflowDuration", None, histograms, "count", [1, 2]),
                ("queue_depth", "gauge", gauges, "value", [2, 2])):
            with self.subTest(metric=metric), patch("observability_query_service.window_metrics._samples", return_value=rows):
                groups = query_window(self.repo, {**query, "metric": metric, "type": kind})["groups"]
                self.assertEqual([group[field] for group in groups], expected)
                self.assertEqual([g["dimensions"].get("service_name") for g in groups],
                                 ["a", "b"] + ([None] if metric == "workflowCount" else []))
        with patch("observability_query_service.window_metrics._samples", return_value=counter[:2]):
            groups = query_window(self.repo, self.query)["groups"]
            self.assertEqual(groups[0]["value"], 5)
            self.assertNotIn("service_name", groups[0]["dimensions"])

    def test_service_selector_and_validation(self):
        from urllib.parse import parse_qs, urlparse
        payload = {"status": "success", "data": {"resultType": "matrix", "result": []}}
        with patch.object(self.repo, "_request_json", return_value=payload) as request:
            query_window(self.repo, {key: value for key, value in self.query.items() if key != "service"})
            selector = parse_qs(urlparse(request.call_args.args[0]).query)["query"][0]
            self.assertNotIn("service_name", selector)
            query_window(self.repo, self.query)
            selector = parse_qs(urlparse(request.call_args.args[0]).query)["query"][0]
            self.assertIn('service_name="agent"', selector)
        for invalid in (None, "", "  ", 3, "x" * 201):
            with self.subTest(service=invalid), self.assertRaises(ValueError):
                query_window(self.repo, {**self.query, "service": invalid})

    def test_multi_day_window_slices_and_merges_counters(self):
        # 两天窗口 → 两个 24h 片；片并行执行、顺序不定，按片起点分发数据
        query = {"service": "agent", "metric": "workflowCount",
                 "from": "1970-01-01T00:00:00Z", "to": "1970-01-03T00:00:00Z"}
        rows_by_start = {
            Decimal(0): [series("one", 110000000000, [[120, "1"], [150, "3"]])],
            Decimal(86400): [series("two", 86500000000000, [[86520, "4"]])],
        }
        with patch("observability_query_service.window_metrics._samples",
                   side_effect=lambda repository, name, service, start, end: rows_by_start[start]):
            response = query_window(self.repo, query)
        self.assertEqual(response["groups"][0]["value"], 7)
        self.assertEqual((response["window"]["from"], response["window"]["to"]), (query["from"], query["to"]))

    def test_multi_day_window_invalid_slice_keeps_valid_days(self):
        query = {"service": "agent", "metric": "workflowCount",
                 "from": "1970-01-01T00:00:00Z", "to": "1970-01-03T00:00:00Z"}
        invalid = {"metric": {"job": "agent", "otel_start_ns": "86500000000000"},
                   "values": [[86520, "4"]]}  # 缺 instance：该片值 None，reasons 并入
        rows_by_start = {
            Decimal(0): [series("one", 110000000000, [[150, "3"]])],
            Decimal(86400): [invalid],
        }
        with patch("observability_query_service.window_metrics._samples",
                   side_effect=lambda repository, name, service, start, end: rows_by_start[start]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual(group["value"], 3)
        self.assertIn("missing_instance", group["quality"]["reasons"])

    def test_multi_day_window_merges_histograms(self):
        query = {"service": "agent", "metric": "workflowDuration",
                 "from": "1970-01-01T00:00:00Z", "to": "1970-01-03T00:00:00Z"}
        def row(instance, origin, samples):
            return {"metric": {"instance": instance, "otel_start_ns": str(origin)},
                    "histograms": [[t, {"count": str(count), "sum": str(total), "buckets": buckets}]
                                   for t, count, total, buckets in samples]}
        with_buckets = {
            Decimal(0): [row("a", 1000000000, [(150, 2, 5, [[0, "1", "2", "2"]])])],
            Decimal(86400): [row("b", 86500000000000, [(86520, 3, 7, [[0, "1", "2", "3"]])])],
        }
        with patch("observability_query_service.window_metrics._samples",
                   side_effect=lambda repository, name, service, start, end: with_buckets[start]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual((group["count"], group["sum"], group["average"]), (5, 12, 12 / 5))
        self.assertEqual(group["buckets"], [{"lower": "1", "upper": "2", "boundary": 0, "count": 5}])
        without_buckets = {
            Decimal(0): [row("a", 1000000000, [(150, 2, 5, [[0, "1", "2", "2"]])])],
            Decimal(86400): [row("b", 86500000000000, [(86520, 3, 7, None)])],  # 该片缺桶 → 整体降级
        }
        with patch("observability_query_service.window_metrics._samples",
                   side_effect=lambda repository, name, service, start, end: without_buckets[start]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual((group["count"], group["sum"]), (5, 12))
        self.assertIsNone(group["buckets"])
        self.assertIn("invalid_or_missing_buckets", group["quality"]["reasons"])

    def test_multi_day_window_gauge_takes_latest_observation(self):
        query = {"service": "agent", "metric": "queue_depth", "type": "gauge",
                 "from": "1970-01-01T00:00:00Z", "to": "1970-01-03T00:00:00Z"}
        rows_by_start = {
            Decimal(0): [series("a", 0, [[120, "4"]], otel_metric_kind="gauge", otel_metric_unit="1")],
            Decimal(86400): [series("a", 0, [[86520, "6"]], otel_metric_kind="gauge", otel_metric_unit="1")],
        }
        with patch("observability_query_service.window_metrics._samples",
                   side_effect=lambda repository, name, service, start, end: rows_by_start[start]):
            group = query_window(self.repo, query)["groups"][0]
        self.assertEqual(group["value"], 6)
        self.assertEqual(group["observedAtUnixSeconds"], "86520")

    def test_window_longer_than_slice_cap_is_rejected(self):
        query = {"service": "agent", "metric": "workflowCount",
                 "from": "1970-01-01T00:00:00Z", "to": "1972-01-01T00:00:00Z"}  # 731 天
        with self.assertRaises(ValueError):
            query_window(self.repo, query)

    def test_http_route_and_validation(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), create_handler(WorkflowQueryService(self.repo)))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/api/v1/observability/metrics/window"
        with patch("observability_query_service.window_metrics._samples", return_value=[]):
            request = Request(url, data=json.dumps(self.query).encode(), headers={"content-type": "application/json"})
            with urlopen(request) as response:
                self.assertEqual(json.load(response)["sourceStatus"]["metric"]["status"], "empty")
        request = Request(url, data=b"{}", headers={"content-type": "application/json"})
        with self.assertRaises(HTTPError) as error:
            urlopen(request)
        self.assertEqual(error.exception.code, 400)
        error.exception.close()


if __name__ == "__main__":
    unittest.main()
