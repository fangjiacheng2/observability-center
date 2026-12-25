/**
 * 异常识别层单测（node --test）。数据形态取自 2026-12-11 实测：
 * denied run complaint-four-success-031（终态步骤缺失）与 30 个 success run（完整）；
 * 2026-12-14 补 Transport 场景互斥终态形态（终态二选一，工作流级口径）；
 * 同日补 P1 资源基线判定函数（judgeTokenBaseline / judgeDurationTail）。
 *
 * ⚠ 撤除条款（docs/异常识别设计方案.md §4 口径决策 4，锚定以防丢失）：
 * token 本次值与基线均为「trace 协议账 + metric 内部账」两账相加——这是埋点缺口的
 * 过渡补偿；SDK 模型客户端埋点补齐（A2A 服务的推理也进 metric）后 metric 即真总量，
 * useAnomalyBaseline 里两处相加（撤除点 1/2、2/2）必须同步撤掉，否则同一笔消耗加两遍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { baselineEvaluated, detectAnomalies, judgeTokenBaseline, judgeDurationTail, mergeAnomalyFindings, TOKEN_K, TOKEN_MIN_RUNS, DURATION_TAIL_SHARE } from '../src/services/anomaly.js';

/** 视图模型 task.steps 形态（obs-adapter buildTask 输出，terminal 为新增字段）。 */
const step = (name, status, terminal = false) => ({
    name, description: `${name}描述`, owner: 'WAIMO Complaint Agent', skill: 's',
    type: 'AllSuccess', terminal, status, startOffsetMs: 0, durationMs: 100, automated: true,
});

/** success run 形态：6 步全执行，「人工修复」合法跳过（条件分支步骤）。 */
const SUCCESS_STEPS = [
    step('投诉受理', 'completed'),
    step('投诉识别', 'completed'),
    step('定界定位', 'completed'),
    step('检索传输智能体', 'completed'),
    step('投诉诊断处置', 'completed'),
    step('人工修复', 'unknown'),   // 分支步骤：正常跳过，不构成异常
    step('投诉报结', 'completed', true),
];

/** denied run 形态（complaint-four-success-031 实测）：5 步执行后截断。 */
const DENIED_STEPS = [
    step('投诉受理', 'completed'),
    step('投诉识别', 'completed'),
    step('定界定位', 'completed'),
    step('检索传输智能体', 'completed'),
    step('投诉诊断处置', 'error'),
    step('人工修复', 'unknown'),
    step('投诉报结', 'unknown', true),
];

test('denied run：终态步骤未执行 → 命中部分完成', () => {
    const r = detectAnomalies({ steps: DENIED_STEPS });
    assert.deepEqual(r, [{ type: 'partial-completion', step: '投诉报结' }]);
});

test('success run：终态步骤已执行 → 无异常（分支步骤跳过不误报）', () => {
    const r = detectAnomalies({ steps: SUCCESS_STEPS });
    assert.deepEqual(r, []);
});

test('psop 缺失（steps 为空）→ 未检测（null）', () => {
    assert.equal(detectAnomalies({ steps: [] }), null);
    assert.equal(detectAnomalies({}), null);
    assert.equal(detectAnomalies(null), null);
});

test('trace 整体不可用（全部 unknown）→ 未检测（null，防无 trace 误报）', () => {
    const allUnknown = SUCCESS_STEPS.map((s) => step(s.name, 'unknown', s.terminal));
    assert.equal(detectAnomalies({ steps: allUnknown }), null);
});

/** Transport 场景形态（psop_Complaint_Handling_Transport）：两个互斥终态步骤，
 *  「验证结果回复」（修复成功分支）与「失败结果上报」（修复失败分支）按条件二选一，
 *  任何 run 至多执行其一。 */
const TRANSPORT_SUCCESS_STEPS = [
    step('投诉受理', 'completed'),
    step('抢通执行', 'completed'),
    step('验证结果回复', 'completed', true), // 本次 run 走成功分支
    step('失败结果上报', 'unknown', true),    // 互斥终态：合法跳过
];

test('Transport success run：互斥终态其一执行 → 无异常（逐步骤口径会误报的场景）', () => {
    assert.deepEqual(detectAnomalies({ steps: TRANSPORT_SUCCESS_STEPS }), []);
});

test('Transport 截断 run：互斥终态全部未执行 → 逐终态各命中一条', () => {
    const truncated = [
        step('投诉受理', 'completed'),
        step('抢通执行', 'error'),
        step('验证结果回复', 'unknown', true),
        step('失败结果上报', 'unknown', true),
    ];
    assert.deepEqual(detectAnomalies({ steps: truncated }), [
        { type: 'partial-completion', step: '验证结果回复' },
        { type: 'partial-completion', step: '失败结果上报' },
    ]);
});

/* ---------------- P1 资源基线：token 均值倍数判定 ---------------- */

test('judgeTokenBaseline：本次 > 均值 × K → 命中并携带倍数', () => {
    // 基线 3 run 共 300（均值 100），本次 301 × K=3 → 命中
    const r = judgeTokenBaseline(301, 300, 3);
    assert.equal(r.length, 1);
    assert.equal(r[0].type, 'token-usage');
    assert.equal(r[0].total, 301);
    assert.ok(Math.abs(r[0].multiple - 3.01) < 1e-9);
});

test('judgeTokenBaseline：恰等于阈值不命中（严格大于），低于不命中', () => {
    assert.deepEqual(judgeTokenBaseline(300, 300, 3), []); // = 均值×K 不算
    assert.deepEqual(judgeTokenBaseline(100, 300, 3), []); // 正常量级
});

test('judgeTokenBaseline：runs < MIN_RUNS / 基线无效 / 本次非正 → 未检测（null）', () => {
    assert.equal(judgeTokenBaseline(999, 300, 2), null);   // 样本不足
    assert.equal(judgeTokenBaseline(999, 0, 10), null);    // 基线为 0（窗口空）
    assert.equal(judgeTokenBaseline(0, 300, 10), null);    // 本次无观测
});

test('judgeTokenBaseline：常量锚定（K=3、MIN_RUNS=3，口径变更须改文档）', () => {
    assert.equal(TOKEN_K, 3);
    assert.equal(TOKEN_MIN_RUNS, 3);
});

/* ---------------- P1 资源基线：duration 尾部分位判定 ---------------- */

/** 桶构造：log 网格形态（parseWindowHistogram 输出口径 {lower, upper, count}）。 */
const bucket = (lower, upper, count) => ({ lower, upper, count });

test('judgeDurationTail：本次落尾部桶（该桶及右侧 ≤ 5%）→ 命中', () => {
    // 100 个观测：95 个在 [1,100)，5 个在 [100,1000)；本次 150 落尾部桶 → 尾部占比 5%
    const buckets = [bucket(1, 100, 95), bucket(100, 1000, 5)];
    const r = judgeDurationTail(buckets, 150);
    assert.equal(r.length, 1);
    assert.equal(r[0].type, 'duration-tail');
    assert.equal(r[0].ms, 150);
    assert.ok(Math.abs(r[0].share - 0.05) < 1e-9);
});

test('judgeDurationTail：本次落主体桶（尾部占比 > 5%）→ 无异常', () => {
    const buckets = [bucket(1, 100, 95), bucket(100, 1000, 5)];
    assert.deepEqual(judgeDurationTail(buckets, 50), []); // 主体，95% 比它长
});

test('judgeDurationTail：超出全部桶上界 = 最尾部（占比 0）→ 命中', () => {
    const buckets = [bucket(1, 100, 95), bucket(100, 1000, 5)];
    const r = judgeDurationTail(buckets, 2000);
    assert.deepEqual(r, [{ type: 'duration-tail', ms: 2000, share: 0 }]);
});

test('judgeDurationTail：比全部观测都短（头部）→ 无异常（方向性锚定：只报慢尾）', () => {
    const buckets = [bucket(100, 1000, 5), bucket(1000, 10000, 95)];
    assert.deepEqual(judgeDurationTail(buckets, 50), []); // 最快，不构成资源异常
});

test('judgeDurationTail：无桶 / value 非正 / 计数全零 → 未检测（null）', () => {
    assert.equal(judgeDurationTail([], 100), null);
    assert.equal(judgeDurationTail(null, 100), null);
    assert.equal(judgeDurationTail([bucket(1, 10, 1)], 0), null);
    assert.equal(judgeDurationTail([bucket(1, 10, 0), bucket(10, 100, 0)], 50), null);
});

test('judgeDurationTail：常量锚定（尾部占比阈值 0.05 = p95）', () => {
    assert.equal(DURATION_TAIL_SHARE, 0.05);
});

/* ---------------- 摘要条合并口径（PR #140 评审 P1：未检测 ≠ 无异常） ---------------- */

test('mergeAnomalyFindings：结构未检测且基线两路均未检测 → null（不渲染，不显示无异常）', () => {
    assert.equal(mergeAnomalyFindings(null, { duration: null, token: null }), null); // 成员不足/两路均降级
    assert.equal(mergeAnomalyFindings(null, null), null);       // mock 模式（hook 未启用）
    assert.equal(mergeAnomalyFindings(null, undefined), null);  // 加载中
});

test('mergeAnomalyFindings：加载中「无异常」扣住——结构异常先出，否则 null（三态契约，防先绿后琥珀）', () => {
    const structural = [{ type: 'partial-completion', step: '投诉报结' }];
    assert.deepEqual(mergeAnomalyFindings(structural, undefined), structural); // 加载中：琥珀先出（非误导）
    assert.equal(mergeAnomalyFindings([], undefined), null);                  // 加载中：无异常结论等基线 settle
});

test('mergeAnomalyFindings：基线任一路已检测（[]）→ 空清单（无异常，非未检测）', () => {
    assert.deepEqual(mergeAnomalyFindings(null, { duration: [], token: null }), []);
    assert.deepEqual(mergeAnomalyFindings(null, { duration: null, token: [] }), []);
});

test('mergeAnomalyFindings：合并结构 + 基线异常条目；结构已检测 + 基线未检测只出结构项', () => {
    const structural = [{ type: 'partial-completion', step: '投诉报结' }];
    const duration = [{ type: 'duration-tail', ms: 2000, share: 0 }];
    const token = [{ type: 'token-usage', total: 9, multiple: 3.1 }];
    assert.deepEqual(mergeAnomalyFindings(structural, { duration, token }), [...structural, ...duration, ...token]);
    assert.deepEqual(mergeAnomalyFindings(structural, { duration: null, token: null }), structural);
});

test('baselineEvaluated：至少一路返回数组才算已检测（hasBaseline 口径）', () => {
    assert.equal(baselineEvaluated({ duration: [], token: null }), true);    // [] = 已检测无异常
    assert.equal(baselineEvaluated({ duration: null, token: null }), false); // 两路均未检测
    assert.equal(baselineEvaluated(null), false);
    assert.equal(baselineEvaluated(undefined), false);                       // 加载中
});
