/**
 * fetchRunMetrics / loadRunSnapshot 缓存语义单测（node --test，零依赖）。
 * 锚定三个行为：传输失败不缓存（下次重发）、软错误（res.error）由 loadRunSnapshot 清键、
 * 并发共享同一请求（详情预取与指标卡合并为一次 getMetrics）。
 * 注意：snapshotCache 按 runId 带 TTL 缓存，每个用例必须用独立 runId。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchRunMetrics, fetchSeries } from '../src/services/prom-query.js';

/** 计数 fake client：记录每次调用参数，响应行为由每个用例注入。 */
const countingClient = (getMetrics) => {
    const calls = [];
    return { calls, client: { getMetrics: async (...args) => { calls.push(args); return getMetrics(calls.length); } } };
};

test('fetchRunMetrics: 传输失败不缓存，两次调用重发（client 计数 = 2）', async () => {
    const { calls, client } = countingClient(() => { throw new Error('boom'); });
    await assert.rejects(fetchRunMetrics(client, 'run-reject'), /boom/);
    await assert.rejects(fetchRunMetrics(client, 'run-reject'), /boom/);
    assert.equal(calls.length, 2); // 拒绝后缓存已清，第二次是真请求
});

test('fetchRunMetrics: 请求参数为 windowMin:0（run 窗口分支）', async () => {
    const { calls, client } = countingClient(() => ({ signals: [] }));
    await fetchRunMetrics(client, 'run-params');
    assert.deepEqual(calls[0], [ 'run-params', { windowMin: 0 } ]);
});

test('loadRunSnapshot: 软错误（res.error）清缓存，下次挂载重试（client 计数 = 2）', async () => {
    const { calls, client } = countingClient(() => ({ error: { message: 'source degraded' } }));
    await assert.rejects(fetchSeries(client, 'run-soft-err', 'any.metric'), /source degraded/);
    await assert.rejects(fetchSeries(client, 'run-soft-err', 'any.metric'), /source degraded/);
    assert.equal(calls.length, 2); // 毒条目已清，第二次是真请求
});

test('fetchRunMetrics: 同一 runId 并发两次只发一次请求，共享同一响应', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { calls, client } = countingClient(() => gate.then(() => ({ signals: [] })));
    const p1 = fetchRunMetrics(client, 'run-concurrent');
    const p2 = fetchRunMetrics(client, 'run-concurrent');
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls.length, 1); // 详情预取与卡片快照合并为一次 getMetrics
    assert.equal(r1, r2); // 共享同一响应对象
});

test('fetchRunMetrics: TTL 内命中缓存不重发（client 计数 = 1）', async () => {
    const { calls, client } = countingClient(() => ({ signals: [] }));
    const r1 = await fetchRunMetrics(client, 'run-ttl-hit');
    const r2 = await fetchRunMetrics(client, 'run-ttl-hit');
    assert.equal(calls.length, 1);
    assert.equal(r1, r2);
});
