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
import json
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('verify_telemetry', Path(__file__).parents[1] / 'scripts' / 'verify_telemetry.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_stream_links_include_same_and_cross_trace_without_double_counting(tmp_path):
    def span(name, kind, trace, ident, parent=None):
        value = {'name': name, 'kind': kind, 'traceId': trace, 'spanId': ident,
                 'startTimeUnixNano': '1000000000', 'endTimeUnixNano': '2000000000'}
        if parent:
            value['links'] = [{'traceId': 'main', 'spanId': parent}]
        return value

    spans = [span('SendStreamingMessage', 2, 'main', 'server'),
             span('SendStreamingMessage', 3, 'main', 'client')]
    for kind, parent in ((2, 'server'), (3, 'client')):
        spans.extend(span('SendStreamingMessage-event', kind, 'main' if kind == 3 else 'other', f'{parent}-{i}', parent) for i in range(2))
        spans.append(span('SendStreamingMessage-end', kind, 'main' if kind == 3 else 'other', f'{parent}-end', parent))
    spans.append(spans[-1])
    payload = {'result': {'resourceSpans': [{'scopeSpans': [{'spans': spans}]}]}}
    (tmp_path / 'artifacts').mkdir()
    (tmp_path / 'artifacts' / 'run.storage.json').write_text(json.dumps({'trace': {'details': payload}}))
    with patch.object(module, 'ROOT', tmp_path), patch.object(module, '_get_json', return_value={'summaries': []}):
        result = module.verify_stream_links('run')
    for counts in result['linkedSpans'].values():
        assert counts == {'SendStreamingMessage-event': 2, 'SendStreamingMessage-end': 1}
