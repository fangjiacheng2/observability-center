# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

import unittest
import json
import threading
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
