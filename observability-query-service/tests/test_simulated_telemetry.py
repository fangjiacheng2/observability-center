# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0
#
#    Licensed under the Apache License, Version 2.0 (the License); you may
#    not use this file except in compliance with the License. You may obtain
#    a copy of the License at
#
#         http://www.apache.org/licenses/LICENSE-2.0
#
#    Unless required by applicable law or agreed to in writing, software
#    distributed under the License is distributed on an AS IS BASIS, WITHOUT
#    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
#    License for the specific language governing permissions and limitations
#    under the License.

import importlib.util
import unittest
from pathlib import Path

from opentelemetry.proto.collector.logs.v1 import logs_service_pb2
from opentelemetry.proto.collector.metrics.v1 import metrics_service_pb2
from opentelemetry.proto.collector.trace.v1 import trace_service_pb2


def _load_simulated_module():
    script = Path(__file__).resolve().parents[2] / "complaint-observability-demo" / "scripts" / "simulated_telemetry.py"
    spec = importlib.util.spec_from_file_location("simulated_telemetry", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


simulated_telemetry = _load_simulated_module()


class SimulatedTelemetryTests(unittest.TestCase):
    def test_cross_trace_span_links_logs_and_metrics_are_consistent(self):
        root_trace_id = bytes.fromhex("11" * 16)
        linked_trace_id = bytes.fromhex("22" * 16)
        root_span_id = bytes.fromhex("aa" * 8)
        entry_span_id = bytes.fromhex("bb" * 8)
        event_span_id = bytes.fromhex("cc" * 8)
        end_span_id = bytes.fromhex("dd" * 8)

        base_start = 1_700_000_000_000_000_000
        base_mid = base_start + 500_000_000
        base_end = base_start + 1_000_000_000
        late_end = base_end + 10_000_000

        trace_req = trace_service_pb2.ExportTraceServiceRequest()
        rs = trace_req.resource_spans.add()
        rs.resource.attributes.add(key="service.name").value.string_value = "complaint-waimo"
        ss = rs.scope_spans.add()

        root = ss.spans.add()
        root.trace_id = root_trace_id
        root.span_id = root_span_id
        root.name = "workflow"
        root.start_time_unix_nano = base_start
        root.end_time_unix_nano = base_end

        entry = ss.spans.add()
        entry.trace_id = root_trace_id
        entry.span_id = entry_span_id
        entry.parent_span_id = root_span_id
        entry.name = "SendStreamingMessage"
        entry.start_time_unix_nano = base_start + 100_000_000
        entry.end_time_unix_nano = base_start + 200_000_000

        linked_rs = trace_req.resource_spans.add()
        linked_rs.resource.attributes.add(key="service.name").value.string_value = "complaint-transport"
        linked_ss = linked_rs.scope_spans.add()

        event_span = linked_ss.spans.add()
        event_span.trace_id = linked_trace_id
        event_span.span_id = event_span_id
        event_span.name = "SendStreamingMessage-event"
        event_span.start_time_unix_nano = base_mid
        event_span.end_time_unix_nano = base_mid + 50_000_000
        link = event_span.links.add()
        link.trace_id = root_trace_id
        link.span_id = entry_span_id

        end_span = linked_ss.spans.add()
        end_span.trace_id = linked_trace_id
        end_span.span_id = end_span_id
        end_span.name = "SendStreamingMessage-end"
        end_span.start_time_unix_nano = base_end
        end_span.end_time_unix_nano = late_end
        end_link = end_span.links.add()
        end_link.trace_id = root_trace_id
        end_link.span_id = entry_span_id

        log_req = logs_service_pb2.ExportLogsServiceRequest()
        rl = log_req.resource_logs.add()
        rl.resource.attributes.add(key="service.name").value.string_value = "complaint-waimo"
        rec = rl.scope_logs.add().log_records.add()
        rec.trace_id = root_trace_id
        rec.span_id = entry_span_id
        rec.time_unix_nano = base_mid
        rec.observed_time_unix_nano = base_mid + 1_000

        metric_req = metrics_service_pb2.ExportMetricsServiceRequest()
        rm = metric_req.resource_metrics.add()
        rm.resource.attributes.add(key="service.name").value.string_value = "complaint-waimo"
        sm = rm.scope_metrics.add()

        dur = sm.metrics.add()
        dur.name = "gen_ai.agent.a2a.streaming.duration"
        dp = dur.exponential_histogram.data_points.add()
        dp.sum = 0.5
        dp.min = 0.5
        dp.max = 0.5
        dp.scale = 0
        dp.zero_threshold = 0.01
        dp.positive.offset = 0
        dp.positive.bucket_counts.append(1)
        ex = dp.exemplars.add()
        ex.time_unix_nano = base_mid
        ex.as_double = 0.5

        cnt = sm.metrics.add()
        cnt.name = "gen_ai.agent.a2at.workflow.count"
        cdp = cnt.sum.data_points.add()
        cdp.as_int = 1

        requests = {"/v1/traces": [trace_req], "/v1/logs": [log_req], "/v1/metrics": [metric_req]}
        count, scale, instances = simulated_telemetry.transform_telemetry(requests, 1800, "sim-run-1")

        self.assertEqual(count, 4)
        self.assertAlmostEqual(scale, 1800.0)
        self.assertEqual(instances, [])

        expected_start = base_end - 1800 * 1_000_000_000
        self.assertEqual(root.start_time_unix_nano, expected_start)
        self.assertEqual(root.end_time_unix_nano, base_end)
        self.assertEqual(event_span.links[0].trace_id, root_trace_id)
        self.assertEqual(event_span.links[0].span_id, entry_span_id)
        self.assertEqual(event_span.start_time_unix_nano, expected_start + 900 * 1_000_000_000)
        self.assertEqual(end_span.start_time_unix_nano, base_end)
        self.assertEqual(end_span.end_time_unix_nano, late_end)
        self.assertEqual(end_span.links[0].trace_id, root_trace_id)
        self.assertEqual(end_span.links[0].span_id, entry_span_id)

        self.assertEqual(rec.trace_id, root_trace_id)
        self.assertEqual(rec.span_id, entry_span_id)
        self.assertEqual(rec.time_unix_nano, expected_start + 900 * 1_000_000_000)

        self.assertAlmostEqual(dp.sum, 900.0)
        self.assertAlmostEqual(ex.as_double, 900.0)
        self.assertEqual(ex.time_unix_nano, expected_start + 900 * 1_000_000_000)
        self.assertEqual(cdp.as_int, 1)
        self.assertEqual(simulated_telemetry.attributes(dp.attributes)["demo.run.id"], "sim-run-1")
        self.assertEqual(simulated_telemetry.attributes(cdp.attributes)["demo.run.id"], "sim-run-1")


if __name__ == "__main__":
    unittest.main()
