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
import math
import json
import tempfile
from pathlib import Path
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('simulated_telemetry', Path(__file__).parents[1] / 'scripts' / 'simulated_telemetry.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReplayTest(unittest.TestCase):
    def test_live_metrics_only_add_run_label(self):
        req = module.REQUESTS['/v1/metrics']()
        metrics = req.resource_metrics.add().scope_metrics.add().metrics
        point = metrics.add(name='gen_ai.task.duration').histogram.data_points.add(
            start_time_unix_nano=100, time_unix_nano=200, count=1, sum=0.1)
        point.exemplars.add(time_unix_nano=150, as_double=0.1)
        expected = type(req)()
        expected.CopyFrom(req)
        client = mock.Mock()
        client.Export.return_value = module.metrics_service_pb2.ExportMetricsServiceResponse()
        server = mock.Mock(run_id='physical-1', clients={'/v1/metrics': client})
        module.forward_live(server, '/v1/metrics', req, [])
        client.Export.assert_called_once_with(req, timeout=30, metadata=[])
        self.assertEqual({'demo.run.id': 'physical-1'}, module.attributes(point.attributes))
        point.ClearField('attributes')
        self.assertEqual(expected, req)

    def test_duration_variation_is_bounded_and_seeded(self):
        first = module.simulated_duration(1800, .15, 'example')
        self.assertEqual(first, module.simulated_duration(1800, .15, 'example'))
        self.assertTrue(1530 <= first <= 2070)
        self.assertNotEqual(first, module.simulated_duration(1800, .15, 'another'))
        self.assertEqual(1800, module.simulated_duration(1800, 0, 'example'))
        with self.assertRaises(ValueError):
            module.simulated_duration(1800, 1)

    def test_failure_progress_uses_nested_failed_step(self):
        requests = {path: [] for path in module.REQUESTS}
        trace = module.trace_service_pb2.ExportTraceServiceRequest()
        scope = trace.resource_spans.add().scope_spans.add()
        requests['/v1/traces'].append(trace)

        def span(name, sid, parent, attrs):
            value = scope.spans.add(name=name, span_id=bytes([sid]) * 8,
                                    parent_span_id=bytes([parent]) * 8 if parent else b'')
            for key, text in attrs.items():
                value.attributes.add(key=key).value.string_value = text
            return value

        workflow_status = 'gen_ai.agent.a2at.workflow.status'
        workflow_id = 'gen_ai.agent.a2at.workflow.id'
        step_status = 'gen_ai.agent.a2at.workflow.step.status'
        root = span('workflow', 1, 0, {workflow_id: 'root', workflow_status: 'failed'})
        span('step.first', 2, 1, {step_status: 'completed'})
        span('step.second', 3, 1, {step_status: 'failed'})
        span('SendMessage', 4, 3, {})
        span('workflow', 5, 4, {workflow_id: 'child', workflow_status: 'failed'})
        span('step.first', 6, 5, {step_status: 'completed'})
        span('step.second', 7, 5, {step_status: 'failed'})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / 'root.json').write_text(json.dumps({'id': 'root', 'steps': [{}, {}, {}]}), encoding='utf-8')
            (path / 'child.json').write_text(json.dumps({'id': 'child', 'steps': [{}, {}, {}, {}]}), encoding='utf-8')
            self.assertAlmostEqual((1 + (1 + .5) / 4) / 3, module.failure_progress(requests, path))
            span('workflow', 8, 4, {workflow_id: 'child', workflow_status: 'completed'})
            self.assertAlmostEqual((1 + (1 + (1 + .5) / 4) / 2) / 3, module.failure_progress(requests, path))
            root.attributes[1].value.string_value = 'completed'
            self.assertEqual(1.0, module.failure_progress(requests, path))
            root.attributes[1].value.string_value = 'failed'
            (path / 'child.json').unlink()
            with self.assertRaisesRegex(ValueError, 'no PSOP step definition'):
                module.failure_progress(requests, path)

    def test_scales_trace_logs_and_native_histogram_together(self):
        requests = {path: [] for path in module.REQUESTS}
        trace = module.trace_service_pb2.ExportTraceServiceRequest()
        scope = trace.resource_spans.add().scope_spans.add()
        root = scope.spans.add(name='workflow', start_time_unix_nano=1_000_000_000_000, end_time_unix_nano=1_010_000_000_000)
        child = scope.spans.add(name='step', parent_span_id=b'12345678', start_time_unix_nano=1_002_000_000_000, end_time_unix_nano=1_005_000_000_000)
        requests['/v1/traces'].append(trace)
        logs = module.logs_service_pb2.ExportLogsServiceRequest()
        log = logs.resource_logs.add().scope_logs.add().log_records.add(observed_time_unix_nano=1_004_000_000_000)
        requests['/v1/logs'].append(logs)
        metrics = module.metrics_service_pb2.ExportMetricsServiceRequest()
        metric = metrics.resource_metrics.add().scope_metrics.add().metrics.add(name='gen_ai.agent.a2at.step.duration')
        point = metric.exponential_histogram.data_points.add(count=1, sum=3, scale=2, min=3, max=3,
                                                             time_unix_nano=1_010_000_000_000)
        point.positive.offset = 4
        point.positive.bucket_counts.append(1)
        requests['/v1/metrics'].append(metrics)
        client = mock.Mock()
        client.Export.return_value.partial_success = mock.Mock(rejected_spans=0, rejected_log_records=0, rejected_data_points=0)
        channel = mock.MagicMock()
        with mock.patch.object(module.grpc, 'insecure_channel', return_value=channel), \
             mock.patch.object(module.grpc, 'channel_ready_future') as ready, \
             mock.patch.object(module.trace_service_pb2_grpc, 'TraceServiceStub', return_value=client), \
             mock.patch.object(module.logs_service_pb2_grpc, 'LogsServiceStub', return_value=client), \
             mock.patch.object(module.metrics_service_pb2_grpc, 'MetricsServiceStub', return_value=client):
            count, scale, instances = module.replay(requests, 60, 'http://127.0.0.1:14317')
        self.assertEqual((count, scale), (2, 6.0))
        self.assertEqual(root.end_time_unix_nano - root.start_time_unix_nano, 60_000_000_000)
        self.assertEqual(child.start_time_unix_nano - root.start_time_unix_nano, 12_000_000_000)
        self.assertEqual(child.end_time_unix_nano - child.start_time_unix_nano, 18_000_000_000)
        self.assertEqual(log.observed_time_unix_nano - root.start_time_unix_nano, 24_000_000_000)
        self.assertEqual(point.sum, 18)
        self.assertEqual(point.time_unix_nano, 1_010_000_000_000)
        self.assertEqual(point.positive.offset, 4 + round(math.log2(6) * 4))
        self.assertEqual(client.Export.call_count, 3)
        ready.return_value.result.assert_called_once()

    def test_rejects_missing_root(self):
        with self.assertRaisesRegex(ValueError, 'root workflow'):
            module.replay({path: [] for path in module.REQUESTS}, 1800, 'http://127.0.0.1:14317')


if __name__ == '__main__':
    unittest.main()
