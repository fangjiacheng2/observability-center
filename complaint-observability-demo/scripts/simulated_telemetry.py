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
"""Forward live demo telemetry or replay it on a simulated timeline."""
import argparse
import json
import math
import os
import random
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

import grpc
from opentelemetry.proto.collector.trace.v1 import trace_service_pb2, trace_service_pb2_grpc
from opentelemetry.proto.collector.logs.v1 import logs_service_pb2, logs_service_pb2_grpc
from opentelemetry.proto.collector.metrics.v1 import metrics_service_pb2, metrics_service_pb2_grpc

REQUESTS = {
    '/v1/traces': trace_service_pb2.ExportTraceServiceRequest,
    '/v1/logs': logs_service_pb2.ExportLogsServiceRequest,
    '/v1/metrics': metrics_service_pb2.ExportMetricsServiceRequest,
}


def attributes(items):
    return {item.key: item.value.string_value for item in items if item.value.WhichOneof('value') == 'string_value'}


def set_string_attribute(items, key, value):
    for item in items:
        if item.key == key:
            item.value.string_value = value
            return
    items.add(key=key).value.string_value = value


def metric_points(resource):
    for scope in resource.scope_metrics:
        for metric in scope.metrics:
            kind = metric.WhichOneof('data')
            if kind:
                for point in getattr(metric, kind).data_points:
                    yield metric, kind, point


def transform_telemetry(requests, duration_seconds, run_id=''):
    if duration_seconds <= 0:
        raise ValueError('simulated duration must be positive')
    instances = set()
    for req in requests['/v1/metrics']:
        for resource in req.resource_metrics:
            attrs = attributes(resource.resource.attributes)
            if attrs.get('service.name') and attrs.get('service.instance.id'):
                instances.add((attrs['service.name'], attrs['service.instance.id']))
    spans = [span for req in requests['/v1/traces'] for resource in req.resource_spans
             for scope in resource.scope_spans for span in scope.spans]
    roots = [s for s in spans if s.name == 'workflow' and not s.parent_span_id]
    if len(roots) != 1:
        raise ValueError(f'expected one root workflow span, found {len(roots)}')
    root = roots[0]
    start, end = root.start_time_unix_nano, root.end_time_unix_nano
    if end <= start:
        raise ValueError('root workflow has invalid timestamps')
    actual = end - start
    simulated = duration_seconds * 1_000_000_000
    scale = simulated / actual
    simulated_end = end
    simulated_start = simulated_end - simulated

    def mapped(value):
        if not value:
            return 0
        if value < start:
            return max(1, simulated_start + value - start)
        if value > end:
            return simulated_end + value - end
        return max(1, simulated_start + (value - start) * simulated // actual)

    for req in requests['/v1/traces']:
        for resource in req.resource_spans:
            set_string_attribute(resource.resource.attributes, 'demo.time.mode', 'simulated')
            for scope in resource.scope_spans:
                for span in scope.spans:
                    span.start_time_unix_nano = mapped(span.start_time_unix_nano)
                    span.end_time_unix_nano = mapped(span.end_time_unix_nano)
                    for event in span.events:
                        event.time_unix_nano = mapped(event.time_unix_nano)

    for req in requests['/v1/logs']:
        for resource in req.resource_logs:
            set_string_attribute(resource.resource.attributes, 'demo.time.mode', 'simulated')
            for scope in resource.scope_logs:
                for record in scope.log_records:
                    record.time_unix_nano = mapped(record.time_unix_nano)
                    record.observed_time_unix_nano = mapped(record.observed_time_unix_nano)

    for req in requests['/v1/metrics']:
        for resource in req.resource_metrics:
            set_string_attribute(resource.resource.attributes, 'demo.time.mode', 'simulated')
            for metric, kind, point in metric_points(resource):
                if run_id:
                    set_string_attribute(point.attributes, 'demo.run.id', run_id)
                duration_metric = metric.name.startswith('gen_ai.') and metric.name.endswith(('.duration', '_duration'))
                for exemplar in getattr(point, 'exemplars', []):
                    exemplar.time_unix_nano = mapped(exemplar.time_unix_nano)
                    if duration_metric:
                        if exemplar.WhichOneof('value') == 'as_double':
                            exemplar.as_double *= scale
                        elif exemplar.WhichOneof('value') == 'as_int':
                            exemplar.as_int = round(exemplar.as_int * scale)
                if not duration_metric:
                    continue
                if kind == 'histogram':
                    if point.HasField('sum'): point.sum *= scale
                    if point.HasField('min'): point.min *= scale
                    if point.HasField('max'): point.max *= scale
                    for i in range(len(point.explicit_bounds)):
                        point.explicit_bounds[i] *= scale
                elif kind == 'exponential_histogram':
                    if point.HasField('sum'): point.sum *= scale
                    if point.HasField('min'): point.min *= scale
                    if point.HasField('max'): point.max *= scale
                    point.zero_threshold *= scale
                    shift = round(math.log2(scale) * (2 ** point.scale))
                    if point.positive.bucket_counts: point.positive.offset += shift
                    if point.negative.bucket_counts: point.negative.offset += shift

    return len(spans), scale, sorted(instances)


def replay(requests, duration_seconds, target, run_id=''):
    count, scale, instances = transform_telemetry(requests, duration_seconds, run_id)
    endpoint = urlparse(target)
    if endpoint.scheme != 'http' or not endpoint.netloc:
        raise ValueError('collector endpoint must be an insecure OTLP gRPC http://host:port URL')
    with grpc.insecure_channel(endpoint.netloc) as channel:
        grpc.channel_ready_future(channel).result(timeout=10)
        clients = grpc_clients(channel)
        for path in REQUESTS:
            for req in requests[path]:
                check_export(clients[path].Export(req, timeout=30))
    return count, scale, instances


def grpc_clients(channel):
    return {
        '/v1/traces': trace_service_pb2_grpc.TraceServiceStub(channel),
        '/v1/logs': logs_service_pb2_grpc.LogsServiceStub(channel),
        '/v1/metrics': metrics_service_pb2_grpc.MetricsServiceStub(channel),
    }


def check_export(result):
    partial = result.partial_success
    if any(getattr(partial, key, 0) for key in ('rejected_spans', 'rejected_log_records', 'rejected_data_points')):
        raise RuntimeError(f'collector rejected data: {partial}')


def forward_live(server, path, req, headers):
    if path == '/v1/metrics':
        for resource in req.resource_metrics:
            for _, _, point in metric_points(resource):
                set_string_attribute(point.attributes, 'demo.run.id', server.run_id)
    if server.clients:
        check_export(server.clients[path].Export(req, timeout=30, metadata=headers))
    else:
        request = Request(server.target.rstrip('/') + path, req.SerializeToString(),
                          {**dict(headers), 'Content-Type': 'application/x-protobuf'})
        with urlopen(request, timeout=30) as response:
            result = {'/v1/metrics': metrics_service_pb2.ExportMetricsServiceResponse,
                      '/v1/logs': logs_service_pb2.ExportLogsServiceResponse,
                      '/v1/traces': trace_service_pb2.ExportTraceServiceResponse}[path]()
            result.ParseFromString(response.read())
            check_export(result)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path not in REQUESTS:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if length <= 0 or length > 32 * 1024 * 1024:
                raise ValueError('invalid request length')
            payload = self.rfile.read(length)
            req = REQUESTS[self.path]()
            req.ParseFromString(payload)
            if self.server.run_id:
                headers = [(k.lower(), v) for k, v in self.headers.items()
                           if k.lower() not in ('host', 'content-length', 'content-type', 'connection',
                                                 'user-agent', 'accept-encoding', 'accept')]
                forward_live(self.server, self.path, req, headers)
            else:
                with self.server.lock:
                    if self.server.total_bytes + length > 128 * 1024 * 1024:
                        raise ValueError('simulation capture exceeds 128 MiB')
                    self.server.total_bytes += length
                    self.server.requests[self.path].append(req)
            self.send_response(200)
            self.send_header('Content-Type', 'application/x-protobuf')
            self.send_header('Content-Length', '0')
            self.send_header('Connection', 'close')
            self.end_headers()
        except Exception as error:
            self.server.failure = str(error)
            self.send_error(400, str(error))

    def log_message(self, fmt, *args):
        pass


def failure_progress(requests, scenario_dir):
    """Estimate failed workflow progress from executed steps and PSOP step counts."""
    spans = [span for req in requests['/v1/traces'] for resource in req.resource_spans
             for scope in resource.scope_spans for span in scope.spans]
    roots = [span for span in spans if span.name == 'workflow' and not span.parent_span_id]
    if len(roots) != 1:
        raise ValueError(f'expected one root workflow span, found {len(roots)}')
    root = roots[0]
    status_key = 'gen_ai.agent.a2at.workflow.status'
    step_status_key = 'gen_ai.agent.a2at.workflow.step.status'
    if attributes(root.attributes).get(status_key) != 'failed':
        return 1.0

    definitions = {}
    for path in Path(scenario_dir).glob('*.json'):
        definition = json.loads(path.read_text(encoding='utf-8'))
        if definition.get('id') and isinstance(definition.get('steps'), list):
            definitions[definition['id']] = definition['steps']
    children = {}
    for span in spans:
        children.setdefault(span.parent_span_id, []).append(span)

    def progress(workflow):
        workflow_id = attributes(workflow.attributes).get('gen_ai.agent.a2at.workflow.id')
        steps = definitions.get(workflow_id)
        if not steps:
            raise ValueError(f'no PSOP step definition for failed workflow {workflow_id!r}')
        direct = [span for span in children.get(workflow.span_id, []) if span.name.startswith('step.')]
        if not direct:
            raise ValueError(f'no step spans for failed workflow {workflow_id!r}')
        completed = sum(attributes(span.attributes).get(step_status_key) == 'completed' for span in direct)
        failed = [span for span in direct if attributes(span.attributes).get(step_status_key) == 'failed']
        if len(failed) != 1:
            raise ValueError(f'expected one failed step in workflow {workflow_id!r}, found {len(failed)}')
        descendants = list(children.get(failed[0].span_id, []))
        nested = []
        while descendants:
            span = descendants.pop()
            if span.name == 'workflow':
                nested.append(span)
                continue
            descendants.extend(children.get(span.span_id, []))
        partial = (sum(progress(child) if attributes(child.attributes).get(status_key) == 'failed'
                       else 1.0 for child in nested) / len(nested)) if nested else 0.5
        return min(1.0, (completed + partial) / len(steps))

    return progress(root)


def simulated_duration(base, variation, seed=None):
    if base <= 0 or not 0 <= variation < 1:
        raise ValueError('duration must be positive and variation must be in [0, 1)')
    return max(1, round(base * random.Random(seed).uniform(1 - variation, 1 + variation)))


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--port-file', required=True)
    p.add_argument('--finish-file', required=True)
    p.add_argument('--result-file', required=True)
    p.add_argument('--target', required=True)
    p.add_argument('--run-id', default='')
    p.add_argument('--duration', type=int, required=True)
    p.add_argument('--live', choices=('grpc', 'http/protobuf'))
    args = p.parse_args()
    if args.live and not args.run_id:
        p.error('--live requires --run-id')
    endpoint = urlparse(args.target)
    if endpoint.scheme not in ('http', 'https') or not endpoint.netloc:
        raise ValueError('invalid collector endpoint')
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.run_id = args.run_id if args.live else None
    server.target = args.target
    server.clients = None
    channel = None
    if args.live != 'http/protobuf':
        if endpoint.scheme == 'https':
            if not args.live:
                raise ValueError('simulation requires an insecure gRPC collector')
            channel = grpc.secure_channel(endpoint.netloc, grpc.ssl_channel_credentials())
        else:
            channel = grpc.insecure_channel(endpoint.netloc)
        grpc.channel_ready_future(channel).result(timeout=10)
        server.clients = grpc_clients(channel)
    server.requests = {path: [] for path in REQUESTS}
    server.lock = threading.Lock()
    server.total_bytes = 0
    server.failure = None
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    Path(args.port_file).write_text(str(server.server_port), encoding='utf-8')
    try:
        while not Path(args.finish_file).exists():
            time.sleep(.2)
        server.shutdown()
        thread.join()
        if server.failure:
            raise RuntimeError(f'capture failed: {server.failure}')
        if args.live:
            Path(args.result_file).write_text('{"status":"ok"}', encoding='utf-8')
            return
        variation = float(os.environ.get('OPENAN_SIMULATED_VARIATION', '0.15'))
        seed = os.environ.get('OPENAN_SIMULATED_SEED')
        duration = simulated_duration(args.duration, variation, seed)
        progress = failure_progress(server.requests, Path(__file__).parents[1] / 'src' / 'main' / 'resources' / 'scenario')
        duration = max(1, round(duration * progress))
        count, factor, instances = replay(server.requests, duration, args.target, args.run_id)
        Path(args.result_file).write_text(json.dumps({'status': 'ok', 'spans': count, 'scale': factor,
                                                      'metricInstances': instances, 'simulatedDurationSeconds': duration,
                                                      'durationVariation': variation, 'durationSeed': seed,
                                                      'failureProgress': progress}), encoding='utf-8')
    except Exception as error:
        Path(args.result_file).write_text(f'error: {error}\n', encoding='utf-8')
        raise
    finally:
        server.server_close()
        if channel:
            channel.close()


if __name__ == '__main__':
    main()
