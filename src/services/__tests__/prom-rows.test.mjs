// fetchMetricRows 单测：罐头 run 快照锚定 4 种 shape 的行结构与字典序排序（防回归）。
// 指标 spec 取自真实生成目录（metric-catalog.generated.js），同时锚定 spec 与取数层。
// 注意：loadRunSnapshot 按 runId 带 TTL 缓存，每个用例必须用独立 runId。
import assert from 'node:assert/strict';
import { fetchMetricRows } from '../prom-query.js';
import { METRIC_GROUPS } from '../../metric-catalog.generated.js';

const byName = Object.fromEntries(METRIC_GROUPS.flatMap((g) => g.metrics).map((m) => [m.name, m]));
const sig = (metric, series) => ({ metric, series });
const s = (labels, value) => ({ metric: labels, values: [[1, String(value)]] });
const fakeClient = (signals) => ({ getMetrics: async () => ({ signals }) });
const cat = (row) => row.category.map((c) => c.value).join('|');

// 1. duration + merge（step.duration）：同 (agent, service) 两 status 序列 → 合并求均、splits 分计
{
    const L = (status) => ({ gen_ai_agent_name: 'A', service_name: 'complaint-waimo', gen_ai_agent_a2at_workflow_step_status: status });
    const rows = await fetchMetricRows(fakeClient([
        sig('gen_ai_agent_a2at_step_duration_milliseconds_sum', [s(L('success'), 100), s(L('failed'), 300)]),
        sig('gen_ai_agent_a2at_step_duration_milliseconds_count', [s(L('success'), 1), s(L('failed'), 3)]),
    ]), 'run-merge', byName['gen_ai.agent.a2at.step.duration']);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].value, 100); // (100 + 300) / (1 + 3)
    assert.equal(rows[0].count, 4);
    assert.equal(rows[0].sum, 400);
    assert.deepEqual(rows[0].splits, [{ value: 'success', count: 1 }, { value: 'failed', count: 3 }]);
}

// 2. duration 不合并（task.duration）：逐序列一柱，类目 (type, service, object) 字典序排序
{
    const L = (object, status) => ({ gen_ai_agent_a2at_task_type: 'diagnosis', service_name: 'complaint-west', gen_ai_agent_a2at_task_object: object, gen_ai_agent_a2at_task_status: status });
    const rows = await fetchMetricRows(fakeClient([
        sig('gen_ai_agent_a2at_task_duration_milliseconds_sum', [s(L('run-b', 'completed'), 200), s(L('run-a', 'failed'), 100)]),
        sig('gen_ai_agent_a2at_task_duration_milliseconds_count', [s(L('run-b', 'completed'), 1), s(L('run-a', 'failed'), 1)]),
    ]), 'run-task', byName['gen_ai.agent.a2at.task.duration']);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(cat), ['diagnosis|complaint-west|run-a', 'diagnosis|complaint-west|run-b']); // 字典序而非插入序
    assert.equal(rows[0].value, 100);
    assert.deepEqual(rows[0].splits, [{ value: 'failed', count: 1 }]);
}

// 3. count（workflow.count）：按 service 分组，value = 总次数，status 拆 splits
{
    const L = (status) => ({ service_name: 'complaint-waimo', gen_ai_agent_a2at_workflow_type: 'fault-diagnosis', gen_ai_agent_a2at_workflow_status: status });
    const rows = await fetchMetricRows(fakeClient([
        sig('gen_ai_agent_a2at_workflow_count_total', [s(L('completed'), 2), s(L('failed'), 1)]),
    ]), 'run-count', byName['gen_ai.agent.a2at.workflow.count']);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].value, 3);
    assert.deepEqual(rows[0].splits, [{ value: 'completed', count: 2 }, { value: 'failed', count: 1 }]);
    assert.equal(rows[0].labels.gen_ai_agent_a2at_workflow_type, 'fault-diagnosis'); // 非类目 label 进 tooltip 素材
}

// 4. sum（negotiation.rounds）：_sum 直读不相除，逐序列一柱
{
    const L = (id) => ({ service_name: 'complaint-transport', gen_ai_agent_a2at_negotiation_id: id, gen_ai_agent_a2at_negotiation_result: 'accepted' });
    const rows = await fetchMetricRows(fakeClient([
        sig('gen_ai_agent_a2at_negotiation_rounds_sum', [s(L('n-1'), 5), s(L('n-0'), 3)]),
    ]), 'run-rounds', byName['gen_ai.agent.a2at.negotiation.rounds']);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(cat), ['n-0|complaint-transport', 'n-1|complaint-transport']);
    assert.equal(rows[0].value, 3);
    assert.deepEqual(rows[0].splits, [{ value: 'accepted', count: 3 }]);
}

// 5. value + dynamicCategory（input_tokens）：>1 取值的 label 进类目，恒定 label 进 tooltip
{
    const L = (modality) => ({ service_name: 'complaint-waimo', gen_ai_agent_name: 'A', gen_ai_token_modality: modality, gen_ai_operation_name: 'chat', gen_ai_provider_name: 'demo.mock' });
    const rows = await fetchMetricRows(fakeClient([
        sig('gen_ai_client_inference_usage_input_tokens_total', [s(L('text'), 100), s(L('image'), 50)]),
    ]), 'run-tokens', byName['gen_ai.client.inference.usage.input_tokens']);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].category.map((c) => c.label), ['gen_ai_agent_name', 'service_name', 'gen_ai_token_modality']);
    assert.equal(rows[0].labels.gen_ai_operation_name, 'chat');
    assert.equal(rows[0].labels.gen_ai_provider_name, 'demo.mock');
}

// 6. 指标缺失 → throw（fetchSeries 口径，卡片显示错误态而非静默清零）
await assert.rejects(
    fetchMetricRows(fakeClient([]), 'run-missing', byName['gen_ai.agent.a2at.workflow.count']),
    /未返回指标/,
);

console.log('fetchMetricRows checks passed');
