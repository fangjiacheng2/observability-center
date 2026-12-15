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
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "complaint-observability-demo" / "scripts" / "verify_telemetry.py"
SPEC = importlib.util.spec_from_file_location("verify_telemetry", SCRIPT_PATH)
VERIFIER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VERIFIER)


SAMPLE_TRACE = "11111111111111111111111111111111"
LINKED_SERVER_TRACE = "22222222222222222222222222222222"
LINKED_CLIENT_TRACE = "33333333333333333333333333333333"
UNRELATED_TRACE = "44444444444444444444444444444444"


def build_collector_log(extra_span=""):
    return f"""
ResourceSpans #0
Resource attributes:
     -> service.name: Str(complaint-waimo)
Span #0
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      :
    ID             : 0000000000000001
    Name           : SendMessage
    Kind           : Client
    Status code    : Ok
Span #1
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000001
    ID             : 0000000000000010
    Name           : SendStreamingMessage
    Kind           : Client
    Status code    : Ok
Span #2
    Trace ID       : {LINKED_CLIENT_TRACE}
    Parent ID      :
    ID             : 0000000000000011
    Name           : SendStreamingMessage-event
    Kind           : Client
    Status code    : Ok
Attributes:
     -> gen_ai.agent.a2a.streaming-event: Str(status-update)
     -> gen_ai.agent.a2a.task_id: Str(task-1)
     -> gen_ai.agent.a2a.task.status.state: Str(completed)
SpanLinks:
SpanLink #0
    Trace ID       : {SAMPLE_TRACE}
    Span ID        : 0000000000000010
Span #3
    Trace ID       : {LINKED_CLIENT_TRACE}
    Parent ID      :
    ID             : 0000000000000012
    Name           : SendStreamingMessage-end
    Kind           : Client
    Status code    : Ok
SpanLinks:
SpanLink #0
    Trace ID       : {SAMPLE_TRACE}
    Span ID        : 0000000000000010
ResourceSpans #1
Resource attributes:
     -> service.name: Str(complaint-transport)
Span #0
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000001
    ID             : 0000000000000002
    Name           : SendMessage
    Kind           : Server
    Status code    : Ok
Span #1
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000002
    ID             : 0000000000000003
    Name           : SendPushNotification
    Kind           : Client
    Status code    : Ok
Span #2
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000010
    ID             : 0000000000000020
    Name           : SendStreamingMessage
    Kind           : Server
    Status code    : Ok
Span #3
    Trace ID       : {LINKED_SERVER_TRACE}
    Parent ID      :
    ID             : 0000000000000021
    Name           : SendStreamingMessage-event
    Kind           : Server
    Status code    : Ok
Attributes:
     -> gen_ai.agent.a2a.streaming-event: Str(status-update)
     -> gen_ai.agent.a2a.task_id: Str(task-1)
     -> gen_ai.agent.a2a.task.status.state: Str(completed)
SpanLinks:
SpanLink #0
    Trace ID       : {SAMPLE_TRACE}
    Span ID        : 0000000000000020
Span #4
    Trace ID       : {LINKED_SERVER_TRACE}
    Parent ID      :
    ID             : 0000000000000022
    Name           : SendStreamingMessage-end
    Kind           : Server
    Status code    : Ok
SpanLinks:
SpanLink #0
    Trace ID       : {SAMPLE_TRACE}
    Span ID        : 0000000000000020
ResourceSpans #2
Resource attributes:
     -> service.name: Str(complaint-west)
Span #0
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000002
    ID             : 0000000000000030
    Name           : step.west
    Kind           : Internal
    Status code    : Ok
ResourceSpans #3
Resource attributes:
     -> service.name: Str(complaint-east)
Span #0
    Trace ID       : {SAMPLE_TRACE}
    Parent ID      : 0000000000000002
    ID             : 0000000000000040
    Name           : step.east
    Kind           : Internal
    Status code    : Ok
{extra_span}
ResourceLogs #0
LogRecord #0
EventName: demo.webhook.received
Trace ID       : {SAMPLE_TRACE}
Span ID        : 0000000000000003
Attributes:
     -> run_id: Str(run-123)
     -> demo.webhook.trace_context: Str(matched)
"""


class CollectorTraceVerifierTest(unittest.TestCase):
    def test_accepts_cross_trace_linked_stream_spans_in_isolated_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "collector.log"
            log_path.write_text(build_collector_log(), encoding="utf-8")
            result = VERIFIER.verify_collector_log(log_path, "run-123", scenario="success", isolated=True)
            self.assertEqual(result["traceId"], SAMPLE_TRACE)
            self.assertEqual(result["linkedStreamSpans"], 4)
            self.assertEqual(result["streams"]["Client"], {"events": 1, "ends": 1})
            self.assertEqual(result["streams"]["Server"], {"events": 1, "ends": 1})

    def test_rejects_unrelated_trace_in_isolated_mode(self):
        extra = f"""
Span #1
    Trace ID       : {UNRELATED_TRACE}
    Parent ID      :
    ID             : 0000000000000099
    Name           : unrelated
    Kind           : Internal
    Status code    : Ok
"""
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "collector.log"
            log_path.write_text(build_collector_log(extra), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "other traces"):
                VERIFIER.verify_collector_log(log_path, "run-123", scenario="success", isolated=True)

    def test_cli_parser_supports_collector_log_and_stream_links(self):
        parser = VERIFIER.build_parser()
        args = parser.parse_args(["collector-log", "collector.log", "run-1", "--case", "diagnosis-failed", "--isolated"])
        self.assertEqual(args.command, "collector-log")
        self.assertTrue(args.isolated)
        links = parser.parse_args(["stream-links", "run-1"])
        self.assertEqual(links.command, "stream-links")
        self.assertEqual(links.run_id, "run-1")


if __name__ == "__main__":
    unittest.main()
