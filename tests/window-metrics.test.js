/**
 * 24h 窗口查询纯逻辑单测（node --test）：parseWindowCounts / parseWindowHistogram
 * 按 2026-12-10 实测线上形态（对象桶 + 字符串数值）锚定；markColumnIndex 锚定
 * 「先找包含值的桶、再按桶下界映射列」的 off-by-one 防护（注释实测案例）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseWindowCounts,
    parseWindowHistogram,
    markColumnIndex,
} from '../src/services/prom-query.js';

const TYPE = 'IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_WAIMO_Package';
const TYPE_LABEL = 'gen_ai_agent_a2at_workflow_type';
const STATUS_LABEL = 'gen_ai_agent_a2at_workflow_status';

/* ---------------- parseWindowCounts ---------------- */

test('parseWindowCounts: 按 (type,status) 聚合，字符串数值收敛，null 值组跳过', () => {
    const res = {
        window: { from: '2026-12-09T05:50:00Z', to: '2026-12-10T05:33:40Z' },
        groups: [
            { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed' }, value: '2.0' },
            { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'failed' }, value: 1 },
            { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'running' }, value: null },   // 无效组
            { dimensions: { [TYPE_LABEL]: 'Other_Type', [STATUS_LABEL]: 'completed' }, value: 'abc' }, // 非有限值丢弃
        ],
    };
    const r = parseWindowCounts(res, { typeLabel: TYPE_LABEL, statusLabel: STATUS_LABEL });
    assert.equal(r.from, '2026-12-09T05:50:00Z');
    assert.deepEqual(r.types, [TYPE]);
    assert.deepEqual(r.statuses, ['completed', 'failed']);
    assert.equal(r.cells.size, 2);
    assert.equal(r.cells.get(`${TYPE}|completed`), 2);
    assert.equal(r.cells.get(`${TYPE}|failed`), 1);
});

test('parseWindowCounts: 同 (type,status) 多组累计求和', () => {
    const res = { groups: [
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed' }, value: 2 },
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed' }, value: 3 },
    ] };
    const r = parseWindowCounts(res, { typeLabel: TYPE_LABEL, statusLabel: STATUS_LABEL });
    assert.equal(r.cells.get(`${TYPE}|completed`), 5);
});

test('parseWindowCounts: 缺 type/status 维度的组跳过（含无 service 全服务返回）', () => {
    const res = { groups: [
        { dimensions: { service_name: 'complaint-transport' }, value: 1 },   // 无 type/status
        { dimensions: { [TYPE_LABEL]: TYPE }, value: 1 },                    // 无 status
    ] };
    const r = parseWindowCounts(res, { typeLabel: TYPE_LABEL, statusLabel: STATUS_LABEL });
    assert.equal(r.cells.size, 0);
    assert.deepEqual(r.types, []);
});

/* ---------------- parseWindowHistogram ---------------- */

const histRes = {
    window: { from: '2026-12-09T05:50:00Z', to: '2026-12-10T05:33:40Z' },
    groups: [
        {
            dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed', job: 'complaint-waimo' },
            count: 2.0, sum: 6183.0,
            buckets: [
                { lower: '3065.7646832992978', upper: '3074.0768145949187', boundary: 0, count: 1.0 },
                { lower: '3107.551316373943', upper: '3115.9767427252514', boundary: 0, count: 1.0 },
            ],
        },
        {   // 异类型组：被 type 过滤排除
            dimensions: { [TYPE_LABEL]: 'Other_Type', [STATUS_LABEL]: 'completed' },
            count: 9.0, sum: 999.0, buckets: [{ lower: '1', upper: '2', boundary: 0, count: 9.0 }],
        },
    ],
};

test('parseWindowHistogram: 按 type 过滤、跨组求和、对象桶 + 字符串数值收敛', () => {
    const r = parseWindowHistogram(histRes, { type: TYPE, typeLabel: TYPE_LABEL });
    assert.equal(r.count, 2);
    assert.equal(r.sum, 6183);
    assert.equal(r.buckets.length, 2);
    assert.deepEqual(r.buckets[0], { lower: 3065.7646832992978, upper: 3074.0768145949187, count: 1 });
});

test('parseWindowHistogram: 同键桶跨组归并计数、无效桶丢弃、null 组跳过', () => {
    const res = { groups: [
        { dimensions: { [TYPE_LABEL]: TYPE }, count: 1, sum: 10,
            buckets: [{ lower: '10', upper: '20', boundary: 0, count: 2 }] },
        { dimensions: { [TYPE_LABEL]: TYPE }, count: 1, sum: 5,
            buckets: [
                { lower: '10', upper: '20', boundary: 0, count: 3 },          // 同键 → 相加
                { lower: 'x', upper: '20', count: 1 },                        // 非有限值丢弃
                { lower: '40', upper: '80' },                                 // 缺 count 丢弃
            ] },
        { dimensions: { [TYPE_LABEL]: TYPE }, count: null, sum: null },       // 无效组跳过
    ] };
    const r = parseWindowHistogram(res, { type: TYPE, typeLabel: TYPE_LABEL });
    assert.equal(r.count, 2);
    assert.equal(r.sum, 15);
    assert.deepEqual(r.buckets, [{ lower: 10, upper: 20, count: 5 }]);
});

test('parseWindowHistogram: 无有效桶 → buckets 为 null（调用方降级统计行）', () => {
    const r = parseWindowHistogram(
        { groups: [{ dimensions: { [TYPE_LABEL]: TYPE }, count: 2, sum: 6183, buckets: null }] },
        { type: TYPE, typeLabel: TYPE_LABEL },
    );
    assert.equal(r.buckets, null);
    assert.equal(r.count, 2);
});

test('parseWindowHistogram: 混合组——count>0 的组无桶 → 整体降级，不画缺执行的直方图', () => {
    // 后端桶质量出问题（如边界不兼容）时 count/sum 照常返回、buckets 为 null；
    // 同类型另一 status 组桶正常。只累加有桶组会让直方图缺 failed 的执行。
    const res = { groups: [
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed' }, count: 2, sum: 6183,
            buckets: [{ lower: '3065.7', upper: '3074.0', boundary: 0, count: 2 }] },
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'failed' }, count: 1, sum: 42, buckets: null },
    ] };
    const r = parseWindowHistogram(res, { type: TYPE, typeLabel: TYPE_LABEL });
    assert.equal(r.count, 3);       // count/sum 仍全量（统计行口径）
    assert.equal(r.sum, 6225);
    assert.equal(r.buckets, null);  // 有组缺桶 → 降级统计行
});

test('parseWindowHistogram: count=0 的组无桶不算缺桶（无执行可缺）', () => {
    const res = { groups: [
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'completed' }, count: 2, sum: 6183,
            buckets: [{ lower: '3065.7', upper: '3074.0', boundary: 0, count: 2 }] },
        { dimensions: { [TYPE_LABEL]: TYPE, [STATUS_LABEL]: 'failed' }, count: 0, sum: 0, buckets: null },
    ] };
    const r = parseWindowHistogram(res, { type: TYPE, typeLabel: TYPE_LABEL });
    assert.equal(r.buckets?.length, 1); // 正常出直方图
});

test('parseWindowHistogram: groups / buckets 缺失不抛错（空数组路径）', () => {
    const r = parseWindowHistogram({}, { type: TYPE, typeLabel: TYPE_LABEL });
    assert.deepEqual(r, { from: undefined, to: undefined, count: 0, sum: 0, buckets: null });
});

/* ---------------- markColumnIndex：off-by-one 防护 ---------------- */

test('markColumnIndex: 按桶下界映射列（值直算会偏 1 的场景）', () => {
    // 网格宽 1（倍程列）。桶 [7,9)：bucketGridCells 归到 floor(log2(7)) = 2 列，
    // 值 8 若直算 floor(log2(8)) = 3 —— 偏 1。正确答案是 2（与桶归并同口径）。
    const buckets = [{ lower: 7, upper: 9, count: 1 }];
    assert.equal(markColumnIndex(buckets, 8, 1), 2);
});

test('markColumnIndex: 值落在桶上界 / 图外 / width=0 / 非正值 → null', () => {
    const buckets = [{ lower: 7, upper: 9, count: 1 }, { lower: 16, upper: 32, count: 1 }];
    assert.equal(markColumnIndex(buckets, 9, 1), null);      // 上界不属于该桶（左闭右开）
    assert.equal(markColumnIndex(buckets, 100, 1), null);    // 图外
    assert.equal(markColumnIndex(buckets, 8, 0), null);      // width=0（退化网格不标记）
    assert.equal(markColumnIndex(buckets, 0, 1), null);      // 非正值
    assert.equal(markColumnIndex(null, 8, 1), null);         // 无桶
});

test('markColumnIndex: 粗化网格（width 翻倍）下仍按桶下界归列', () => {
    // 同桶 [7,9)、网格粗化到 width=2：桶下界 7 → floor(log2(7)/2) = 1 列
    const buckets = [{ lower: 7, upper: 9, count: 1 }];
    assert.equal(markColumnIndex(buckets, 8, 2), 1);
});
