/**
 * prom-query 维度视图纯逻辑单测（node --test，零依赖）。
 * 覆盖检视 P2 点名的行为：displayGrid 标签重复粗化、dimTabLabel 短名映射、
 * groupByDim 的 MISSING 空态/部分缺、attrWhitelist 归一化（gen-catalog 同口径）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MISSING,
    attrWhitelist,
    dimTabLabel,
    bucketHeader,
    displayGrid,
    groupByDim,
} from '../src/services/prom-query.js';

/* ---------------- dimTabLabel：前缀剥离 / 截尾 / 回退 ---------------- */

test('dimTabLabel: 剥 gen_ai. 前缀，两段 key 原样保留', () => {
    const metric = { attributes: [{ otel: 'gen_ai.operation.name', key: 'gen_ai.operation.name' }] };
    assert.equal(dimTabLabel(metric, 'gen_ai_operation_name'), 'operation.name');
});

test('dimTabLabel: >2 段截到末两段', () => {
    const metric = { attributes: [{ otel: 'gen_ai.policy.request.operation', key: 'gen_ai.policy.request.operation' }] };
    assert.equal(dimTabLabel(metric, 'gen_ai_policy_request_operation'), 'request.operation');
});

test('dimTabLabel: 非 gen_ai 前缀不剥', () => {
    const metric = { attributes: [{ otel: 'agent.name', key: 'agent.name' }] };
    assert.equal(dimTabLabel(metric, 'agent_name'), 'agent.name');
});

test('dimTabLabel: 无匹配属性回退 Prom label 原样', () => {
    assert.equal(dimTabLabel({}, 'gen_ai_operation_name'), 'gen_ai_operation_name');
    assert.equal(dimTabLabel({ attributes: [] }, 'agent_name'), 'agent_name');
});

/* ---------------- attrWhitelist：归一化 + 命中/不命中 ---------------- */

test('attrWhitelist: otel 点名归一化为下划线（与 gen-catalog 同口径）', () => {
    const metric = { attributes: [{ otel: 'gen_ai.operation.name' }, { otel: 'workflow.status' }] };
    assert.deepEqual(attrWhitelist(metric), ['gen_ai_operation_name', 'workflow_status']);
});

test('attrWhitelist: 命中保留、非业务标签滤除', () => {
    const allowed = attrWhitelist({ attributes: [{ otel: 'gen_ai.operation.name' }] });
    const dims = { gen_ai_operation_name: 'chat', instance: '10.0.0.1:9090', __name__: 'x' };
    const kept = Object.entries(dims).filter(([k]) => allowed.includes(k));
    assert.deepEqual(kept, [['gen_ai_operation_name', 'chat']]);
});

test('attrWhitelist: 无属性 → 空表（调用方走兜底分支）', () => {
    assert.deepEqual(attrWhitelist({}), []);
    assert.deepEqual(attrWhitelist({ attributes: null }), []);
});

/* ---------------- groupByDim：MISSING 空态 / 部分缺 / 聚合 ---------------- */

const row = (m, buckets) => ({ m, buckets });

test('groupByDim: 全缺标签 → 仅 MISSING 一键（空态判定依据）', () => {
    const rows = [row({}, [{ lower: 1, count: 2 }]), row({ other: 'x' }, [{ lower: 1, count: 3 }])];
    const g = groupByDim(rows, 'gen_ai_operation_name', 1);
    assert.deepEqual([...g.keys()], [MISSING]);
    assert.equal(g.get(MISSING).get(0), 5);
});

test('groupByDim: 部分缺 → MISSING 与实值并存（仍画（无值）系列）', () => {
    const rows = [row({}, [{ lower: 1, count: 2 }]), row({ gen_ai_operation_name: 'chat' }, [{ lower: 1, count: 7 }])];
    const g = groupByDim(rows, 'gen_ai_operation_name', 1);
    assert.deepEqual([...g.keys()].sort(), [MISSING, 'chat']);
    assert.equal(g.get('chat').get(0), 7);
});

test('groupByDim: 同键多行同桶计数相加（无损归并）', () => {
    const rows = [
        row({ a: 'x' }, [{ lower: 1, count: 2 }, { lower: 2, count: 1 }]),
        row({ a: 'x' }, [{ lower: 1, count: 3 }]),
    ];
    const g = groupByDim(rows, 'a', 1);
    assert.equal(g.get('x').get(0), 5);
    assert.equal(g.get('x').get(1), 1);
});

/* ---------------- displayGrid：标签重复粗化 / 列数上限 ---------------- */

test('displayGrid: 相邻列标签重复时翻倍桶距直至互不相同', () => {
    // 6 个桶步距 2^0.02（min-scale 网格 lowers ≈ 1.0~1.07），bucketHeader 的 <100 取整
    // 粒度把它们显示成 ≥1 ×4 + ≥1.1 ×2 → 触发粗化：width 0.02→0.04（仍重复）→0.08 停。
    const w = 0.02;
    const buckets = Array.from({ length: 6 }, (_, i) => ({
        lower: Math.pow(2, i * w), upper: Math.pow(2, (i + 1) * w), count: 2,
    }));
    const { width, cells } = displayGrid([buckets]);
    assert.ok(Math.abs(width - 0.08) < 1e-9);
    assert.deepEqual([...cells.entries()], [[0, 10], [1, 2]]);
    // 终止条件：粗化后相邻列显示标签互不相同
    const idxs = [...cells.keys()].sort((a, b) => a - b);
    const labels = idxs.map((idx) => bucketHeader(Math.pow(2, idx * width)));
    assert.equal(new Set(labels).size, labels.length);
});

test('displayGrid: 列数超上限（MAX_COLS=10）时粗化归并', () => {
    // 16 个倍程桶（lowers 1..2^15），width=1 时 16 列 > 10 → 粗化到 width=2（8 列）
    const buckets = Array.from({ length: 16 }, (_, i) => ({
        lower: Math.pow(2, i), upper: Math.pow(2, i + 1), count: 1,
    }));
    const { width, cells } = displayGrid([buckets]);
    assert.equal(width, 2);
    assert.ok(cells.size <= 10);
    assert.equal([...cells.values()].reduce((a, b) => a + b, 0), 16);
});

test('displayGrid: 无标签冲突且列数不超时不粗化', () => {
    const buckets = [
        { lower: 1, upper: 2, count: 3 },
        { lower: 4, upper: 8, count: 5 },
    ];
    const { width, cells } = displayGrid([buckets]);
    assert.equal(width, 1);
    assert.deepEqual([...cells.entries()], [[0, 3], [2, 5]]);
});
