#!/usr/bin/env bash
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

set -euo pipefail
case_name=${1:-success}
run_id=${2:-four-jvm-$(date +%s%3N)}
scenario=${3:-complaint}
[[ "$scenario" == complaint || "$scenario" == mobile-fault || "$scenario" == broadband-assurance || "$scenario" =~ ^ig[0-9]{4}[a-z]?$ ]] || { echo "unknown scenario: $scenario" >&2; exit 2; }
[[ "$scenario" == complaint || "$case_name" == success ]] || { echo "new scenarios only support success" >&2; exit 2; }
timeout_seconds=${TIMEOUT_SECONDS:-10800}
telemetry=${ENABLE_TELEMETRY:-false}
otel_endpoint=${OTEL_ENDPOINT:-http://127.0.0.1:14317}
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
demo_root=$(cd "$script_dir/../.." && pwd)
artifact_root="$demo_root/artifacts"
log_root="$demo_root/target/four-jvm-logs"
[[ "$case_name" == success || "$case_name" == authorization-denied || "$case_name" == diagnosis-failed ]] || { echo 'case must be success, authorization-denied or diagnosis-failed' >&2; exit 2; }
for command in java mvn curl python3; do command -v "$command" >/dev/null || { echo "Required command not found: $command" >&2; exit 1; }; done
mkdir -p "$artifact_root" "$log_root"
cd "$demo_root"
maven_overrides=()
if [[ -n "${WORKFLOW_ENGINE_VERSION:-}" ]]; then maven_overrides+=("-Dworkflow.engine.version=$WORKFLOW_ENGINE_VERSION"); fi
if [[ -n "${OBSERVABILITY_VERSION:-}" ]]; then maven_overrides+=("-Dobservability.version=$OBSERVABILITY_VERSION"); fi
if [[ -n "${OBSERVABILITY_INTEGRATION_VERSION:-}" ]]; then maven_overrides+=("-Dobservability.integration.version=$OBSERVABILITY_INTEGRATION_VERSION"); fi
mvn -B -ntp package -DskipTests "${maven_overrides[@]}"
mvn -B -ntp dependency:build-classpath -Dmdep.outputFile="$demo_root/target/classpath.txt" -Dmdep.includeScope=runtime -Dmdep.regenerateFile=true "${maven_overrides[@]}"
classpath="$demo_root/target/classes:$(tr -d '\r\n' < "$demo_root/target/classpath.txt")"

roles=("west:9101:complaint-west" "east:9102:complaint-east" "transport:9103:complaint-transport" "waimo:9104:complaint-waimo")
pids=()
cleanup() {
  for entry in "${roles[@]}"; do IFS=: read -r _ port _ <<< "$entry"; curl -fsS --max-time 2 -X POST "http://127.0.0.1:$port/admin/shutdown" >/dev/null || true; done
  for pid in "${pids[@]}"; do for _ in {1..20}; do kill -0 "$pid" 2>/dev/null || break; sleep .25; done; kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT
for entry in "${roles[@]}"; do
  IFS=: read -r role port service <<< "$entry"; url="http://127.0.0.1:$port"; log="$log_root/$run_id.$role.out.log"
  OTEL_EXPORTER_OTLP_PROTOCOL=grpc OTEL_EXPORTER_OTLP_ENDPOINT="$otel_endpoint" java -cp "$classpath" \
    -Ddemo.role="$role" -Ddemo.case="$case_name" -Ddemo.scenario="$scenario" -Ddemo.run.id="$run_id" -Ddemo.port="$port" \
    -Ddemo.public.url="$url" -Ddemo.service.name="$service" -Ddemo.otel.enabled="$telemetry" \
    -Ddemo.west.url=http://127.0.0.1:9101 -Ddemo.east.url=http://127.0.0.1:9102 \
    -Ddemo.transport.url=http://127.0.0.1:9103 -Ddemo.waimo.url=http://127.0.0.1:9104 net.openan.demo.complaint.RoleMain >"$log" 2>&1 &
  pids+=("$!")
  ready=false; for _ in {1..180}; do curl -fsS --max-time 2 "$url/.well-known/agent-card.json" | grep -q '"name"' && { ready=true; break; }; sleep .25; done
  $ready || { echo "AgentCard did not become ready: $url" >&2; exit 1; }
done
for _ in $(seq 1 $((timeout_seconds * 2))); do [[ -f "$artifact_root/$run_id.json" ]] && break; sleep .5; done
[[ -f "$artifact_root/$run_id.json" ]] || { echo "Workflow report timed out: $run_id" >&2; exit 1; }
# Each role writes its report as part of its orderly shutdown.  Stop and join
# all role processes before reading those reports so a completed workflow is
# not reported as a false validation failure.
cleanup
python3 - "$artifact_root" "$case_name" "$run_id" "$scenario" <<'PY'
import json, pathlib, sys
root, case, run, scenario = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
report = json.loads((root / f'{run}.json').read_text(encoding='utf-8'))
failures = []
roles = {}

if report.get('transportMode') != 'multi-http':
    failures.append('expected multi-http')
workflow_ids = {'complaint': '1d4c367d-9f0c-4400-85d2-caaf21ee37af-waimo', 'mobile-fault': '72315c94-a1f3-451b-9244-59fe761616cc', 'broadband-assurance': '437c6d55-6069-4b42-95d8-7d217c44612b'}
if scenario.startswith('ig'):
    definition = json.loads((root.parent / 'src/main/resources/scenario' / f'{scenario}.json').read_text(encoding='utf-8'))
    workflow_ids[scenario] = definition['id']
if report.get('workflowId') != workflow_ids[scenario]:
    failures.append('workflowId mismatch')

for name in ('west', 'east', 'transport', 'waimo'):
    path = root / f'{run}.{name}.json'
    if not path.exists():
        failures.append(f'missing role report: {name}')
        continue
    value = json.loads(path.read_text(encoding='utf-8'))
    roles[name] = value
    if value.get('role') != name or not value.get('roleUrl'):
        failures.append(f'invalid role report: {name}')

records = [record for role in roles.values() for record in role.get('agentRecords', [])]
transport = roles.get('transport', {}).get('agentRecords', [])
west = roles.get('west', {}).get('agentRecords', [])
east = roles.get('east', {}).get('agentRecords', [])
waimo = roles.get('waimo', {}).get('agentRecords', [])
history = report.get('history', [])
steps = [item.get('step') for item in history]
if scenario != 'complaint':
    expected_tasks = sum(len(step.get('subtasks', [])) for step in definition['steps']) if scenario.startswith('ig') else 5
    if not report.get('success') or len(steps) != expected_tasks:
        failures.append('scenario did not complete five tasks')
    if scenario.startswith('ig'):
        for step in definition['steps']:
            for task in step.get('subtasks', []):
                if not any(item.get('agent') == task['agent'] and item.get('task') == task['description']
                           and item.get('status') == 'success' for item in history):
                    failures.append(f"missing completed task: {task['agent']} / {task['description']}")
    if not scenario.startswith('ig') and sum(r.get('kind') == 'workflow-task' and r.get('status') == 'completed' for r in records) < 2:
        failures.append('expected completed HTTP agent records')
    print(json.dumps({'runId': run, 'scenario': scenario, 'success': bool(report.get('success')), 'historyCount': len(steps), 'roleCount': len(roles), 'recordCount': len(records), 'failureCount': len(failures)}, ensure_ascii=False))
    if failures:
        print('\n'.join(failures), file=sys.stderr)
        sys.exit(1)
    sys.exit(0)
if len(transport) != 1 or transport[0].get('skill') != 'Information Negotiation' or transport[0].get('status') != 'completed':
    failures.append('Transport did not receive exactly one information negotiation request')

if case == 'success':
    if not report.get('success') or len(steps) != 6 or '投诉报结' not in steps:
        failures.append('success workflow did not complete six WAIMO steps')
    for step in ('投诉受理', '投诉识别', '定界定位', '检索传输智能体', '投诉报结'):
        if sum(item.get('step') == step and item.get('agent') == 'WAIMO Complaint Agent'
               and item.get('status') == 'success' for item in history) != 1:
            failures.append(f'WAIMO local PSOP substep did not complete: {step}')
    for skill in ('Restoration Result Reply',):
        if sum(item.get('skill') == skill and item.get('status') == 'completed' for item in waimo) != 1:
            failures.append(f'WAIMO notification missing: {skill}')
    stages = [item.get('data', {}).get('artifact_id') for item in report.get('events', [])
              if item.get('type') == 'agent_artifact_update'
              and item.get('data', {}).get('artifact_id') in ('restoration-plan', 'restoration-result')]
    if stages != ['restoration-plan', 'restoration-result']:
        failures.append('Restoration SSE plan/result events missing or out of order')

    west_diagnosis = [item for item in west if item.get('step') == '双侧根因定位'
                      and item.get('status') == 'completed']
    east_diagnosis = [item for item in east if item.get('step') == '双侧根因定位'
                      and item.get('status') == 'completed']
    if len(west_diagnosis) != 1:
        failures.append('West OMC diagnosis record is missing')
    if len(east_diagnosis) != 1:
        failures.append('East OMC diagnosis record is missing')
    for step in ('授权校验', '动网操作授权', '抢通执行'):
        if sum(item.get('step') == step and item.get('status') == 'completed'
               for item in west) != 1:
            failures.append(f'Selected OMC step did not complete: {step}')
    if len(west_diagnosis) == 1 and len(east_diagnosis) == 1:
        diagnosis = west_diagnosis + east_diagnosis
        if max(int(item['startedNanos']) for item in diagnosis) >= min(
                int(item['finishedNanos']) for item in diagnosis):
            failures.append('regional diagnosis did not overlap')
elif case == 'authorization-denied':
    if report.get('success') or len(steps) != 5 or '投诉诊断处置' not in steps \
            or '投诉报结' in steps or '人工修复' in steps:
        failures.append('authorization-denied workflow state invalid')
    denied = [item for item in west if item.get('step') == '动网操作授权'
              and item.get('status') == 'failed'
              and item.get('errorCode') == 'authorization.denied']
    if len(denied) != 1:
        failures.append('Selected OMC authorization denial record is missing')
else:
    if report.get('success') or len(steps) != 5 or '投诉报结' in steps:
        failures.append('diagnosis-failed workflow state invalid')
    if sum(item.get('step') == '双侧根因定位' and item.get('status') == 'failed' and item.get('errorCode') == 'diagnosis.unavailable' for item in west) != 1:
        failures.append('West diagnosis failure record missing')
    if any(item.get('step') in ('授权校验', '抢通执行') for item in west):
        failures.append('Authorization or repair ran after diagnosis failed')

print(json.dumps({
    'runId': run,
    'case': case,
    'success': bool(report.get('success')),
    'historyCount': len(steps),
    'roleCount': len(roles),
    'recordCount': len(records),
    'failureCount': len(failures),
    'report': str(root / f'{run}.json'),
}, ensure_ascii=False))
if failures:
    print('\n'.join(failures), file=sys.stderr)
    sys.exit(1)
PY
