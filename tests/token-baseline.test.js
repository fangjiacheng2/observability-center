/**
 * fetchTokenBaseline（B 档口径）单测：骨架筛（同类型/已完成/running/自身）、
 * 两账同骨架、metric 缺失记 0、缺 trace 成员剔除（不再整体降级）、空成员不调批量端点。
 * mock client 注入（listWorkflows / getRunMetricTokens），anchor 逐用例错开绕 60s TTL 缓存。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTokenBaseline } from '../src/services/prom-query.js';

const TYPE = 'wf-complaint';
const ANCHOR = '2026-12-21T12:00:00.000Z'; // 窗口 [12-20 12:00, 12-21 12:00)

function run(n, { workflowType = TYPE, startedAt = '2026-12-21T10:00:00Z', durationMs = 60_000,
                  status = 'success', tokens = { client: { input: 100, output: 10 } } } = {}) {
    return { runId: `run-${n}`, workflowType, startedAt, durationMs, status, tokens };
}

function makeClient({ items, batch = {}, calls = [] }) {
    return {
        listWorkflows: async () => ({ items, nextCursor: null }),
        getRunMetricTokens: async (ids) => { calls.push(ids); return { runs: batch }; },
    };
}

test('骨架只进同类型成员：runs=trace 只数同类型，其他类型不进分子', async () => {
    const client = makeClient({ items: [run(1), run(2), run(3, { workflowType: 'wf-other' })],
        batch: { 'run-1': { inputTokens: 883, outputTokens: 121 }, 'run-2': { inputTokens: 442 } } });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:01.000Z', excludeRunId: 'me' });
    assert.equal(r.runs, 2);
    assert.equal(r.traceTokens, 220); // 只含 run-1/2
    assert.equal(r.metricTokens, 883 + 121 + 442); // batch 里其他类型的 run-3 不存在 → 不加
});

test('completedAt 出窗的成员被排除（startedAt 在窗内、时间线尾巴过 anchor）', async () => {
    const client = makeClient({ items: [run(1, { startedAt: '2026-12-21T11:30:00Z', durationMs: 60 * 60 * 1000 })], batch: {} });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:02.000Z' });
    assert.equal(r.runs, 0); // completedAt 12:30 > anchor → 排除
    assert.equal(r.traceTokens, 0);
    assert.equal(r.metricTokens, 0);
});

test('running 成员被排除（durationMs 是移动靶）', async () => {
    const client = makeClient({ items: [run(1, { status: 'running' })], batch: { 'run-1': { inputTokens: 1 } } });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:03.000Z' });
    assert.equal(r.runs, 0);
    assert.equal(r.metricTokens, 0);
});

test('failed 成员照常参与（终态 run 是历史的一部分）', async () => {
    const client = makeClient({ items: [run(1, { status: 'error' })], batch: { 'run-1': { inputTokens: 500 } } });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:04.000Z' });
    assert.equal(r.runs, 1);
    assert.equal(r.traceTokens, 110);
    assert.equal(r.metricTokens, 500);
});

test('排除自身：excludeRunId 命中的 run 不进骨架', async () => {
    const client = makeClient({ items: [run(1), run(2)], batch: { 'run-1': { inputTokens: 7 }, 'run-2': { inputTokens: 9 } } });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:05.000Z', excludeRunId: 'run-2' });
    assert.equal(r.runs, 1);
    assert.equal(r.traceTokens, 110);
    assert.equal(r.metricTokens, 7);
});

test('批量端点缺失的成员 metric 记 0，分母不减', async () => {
    const client = makeClient({ items: [run(1), run(2, { tokens: { client: { input: 50, output: 5 } } })],
        batch: { 'run-1': { inputTokens: 883, outputTokens: 121 } } }); // run-2 缺失
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:06.000Z' });
    assert.equal(r.runs, 2);           // 分母不减
    assert.equal(r.traceTokens, 165);  // trace 两成员都在
    assert.equal(r.metricTokens, 883 + 121); // run-2 的 metric 记 0
});

test('tokens 非数字的成员剔除（缺 trace 观测失败）——有效成员继续判定，非成员的缺口不拖垮', async () => {
    const bad = run(2, { tokens: {} });
    const other = run(3, { workflowType: 'wf-other', tokens: {} }); // 非成员缺口 → 无影响
    const client = makeClient({ items: [run(1), bad, other], batch: {} });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:07.000Z' });
    assert.equal(r.runs, 1);           // 坏成员剔除，分母 = 有效成员数
    assert.equal(r.traceTokens, 110); // 只有 run-1 的 trace 账
});

test('剔除坏成员后有效数不足 → runs 为有效数（判定层 insufficient-samples 拦截）', async () => {
    const client = makeClient({ items: [run(1), run(2, { tokens: {} })], batch: {} }); // 2 个骨架成员，1 个缺 trace
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:01:00.000Z' });
    assert.equal(r.runs, 1);           // < MIN_RUNS=3，由 judgeTokenBaseline 判 insufficient-samples
    assert.equal(r.traceTokens, 110);
});

test('成员为空时不调批量端点（端点对空数组 400）', async () => {
    const calls = [];
    const client = makeClient({ items: [run(1, { workflowType: 'wf-other' })], calls });
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:08.000Z' });
    assert.equal(r.runs, 0);
    assert.equal(r.metricTokens, 0);
    assert.equal(calls.length, 0);
});

test('窗口左界外的出生 run 不进骨架（列表语义兜底）', async () => {
    const client = makeClient({ items: [run(1, { startedAt: '2026-12-20T11:59:00Z', durationMs: 60_000 })], batch: {} });
    // startedAt 12-20 11:59 早于 from 12-20 12:00 —— 正常不会由列表返回（列表筛 startedAt），
    // 这里模拟列表漏筛，骨架的时间过滤也不应纳入
    const r = await fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:09.000Z' });
    assert.equal(r.runs, 0);
});

test('批量端点软错误（SOURCE_UNAVAILABLE）→ 整体失败，不把 metric 账记 0 拉低基线', async () => {
    const client = {
        listWorkflows: async () => ({ items: [run(1)], nextCursor: null }),
        getRunMetricTokens: async () => ({ runs: {}, partial: true,
            sourceStatus: { metric: { status: 'unavailable' } },
            error: { code: 'SOURCE_UNAVAILABLE', message: 'Prometheus query failed: boom' } }),
    };
    await assert.rejects(
        fetchTokenBaseline(client, { type: TYPE, anchor: '2026-12-21T12:00:10.000Z' }),
        /Prometheus query failed/,
    );
});
