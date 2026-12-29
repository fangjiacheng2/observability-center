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
import { buildChecks, detectAnomalies, judgeTokenBaseline, judgeDurationTail, judgeMessageSequence, judgeRepeatLoop,
    TOKEN_K, TOKEN_MIN_RUNS, DURATION_TAIL_SHARE, RETRY_FAIL_MIN, REPEAT_LOOP_MIN } from '../src/services/anomaly.js';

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
    assert.deepEqual(r, { status: 'abnormal', facts: [{ type: 'partial-completion', step: '投诉报结' }] });
});

test('success run：终态步骤已执行 → 无异常（分支步骤跳过不误报）', () => {
    const r = detectAnomalies({ steps: SUCCESS_STEPS });
    assert.deepEqual(r, { status: 'normal', facts: [] });
});

test('psop 缺失（steps 为空）→ null（摘要条整体不渲染的门槛）', () => {
    assert.equal(detectAnomalies({ steps: [] }), null);
    assert.equal(detectAnomalies({}), null);
    assert.equal(detectAnomalies(null), null);
});

test('trace 整体不可用（全部 unknown）→ skipped + 原因（防无 trace 误报）', () => {
    const allUnknown = SUCCESS_STEPS.map((s) => step(s.name, 'unknown', s.terminal));
    assert.deepEqual(detectAnomalies({ steps: allUnknown }), { status: 'skipped', reason: 'trace-unavailable', facts: [] });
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
    assert.deepEqual(detectAnomalies({ steps: TRANSPORT_SUCCESS_STEPS }), { status: 'normal', facts: [] });
});

test('Transport 截断 run：互斥终态全部未执行 → 逐终态各命中一条', () => {
    const truncated = [
        step('投诉受理', 'completed'),
        step('抢通执行', 'error'),
        step('验证结果回复', 'unknown', true),
        step('失败结果上报', 'unknown', true),
    ];
    assert.deepEqual(detectAnomalies({ steps: truncated }), {
        status: 'abnormal',
        facts: [
            { type: 'partial-completion', step: '验证结果回复' },
            { type: 'partial-completion', step: '失败结果上报' },
        ],
    });
});

/* ---------------- P1 资源基线：token 均值倍数判定 ---------------- */

test('judgeTokenBaseline：本次 > 均值 × K → abnormal 并携带倍数', () => {
    // 基线 3 run 共 300（均值 100），本次 301 × K=3 → 命中
    const r = judgeTokenBaseline(301, 300, 3);
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts.length, 1);
    assert.equal(r.facts[0].type, 'token-usage');
    assert.equal(r.facts[0].total, 301);
    assert.ok(Math.abs(r.facts[0].multiple - 3.01) < 1e-9);
});

test('judgeTokenBaseline：恰等于阈值不命中（严格大于），低于不命中——normal 也带倍数（逐项展示口径）', () => {
    const eq = judgeTokenBaseline(300, 300, 3);   // = 均值×K 不算
    const low = judgeTokenBaseline(100, 300, 3); // 正常量级
    assert.equal(eq.status, 'normal');
    assert.ok(Math.abs(eq.facts[0].multiple - 3.0) < 1e-9);
    assert.equal(low.status, 'normal');
    assert.ok(Math.abs(low.facts[0].multiple - 1.0) < 1e-9);
});

test('judgeTokenBaseline：runs < MIN_RUNS / 基线无效 / 本次非正 → skipped + 原因', () => {
    assert.deepEqual(judgeTokenBaseline(999, 300, 2), { status: 'skipped', reason: 'insufficient-samples', facts: [] });
    assert.deepEqual(judgeTokenBaseline(999, 0, 10), { status: 'skipped', reason: 'no-token-data', facts: [] });
    assert.deepEqual(judgeTokenBaseline(0, 300, 10), { status: 'skipped', reason: 'no-token-data', facts: [] });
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
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].type, 'duration-tail');
    assert.equal(r.facts[0].ms, 150);
    assert.ok(Math.abs(r.facts[0].share - 0.05) < 1e-9);
});

test('judgeDurationTail：本次落主体桶（尾部占比 > 5%）→ normal 也带分位数值', () => {
    const buckets = [bucket(1, 100, 95), bucket(100, 1000, 5)];
    const r = judgeDurationTail(buckets, 50); // 落在主体桶（桶粒度近似：同桶全部计入 ≥ 本次）
    assert.equal(r.status, 'normal');
    assert.ok(Math.abs(r.facts[0].share - 1.0) < 1e-9);
});

test('judgeDurationTail：超出全部桶上界 = 最尾部（占比 0）→ 命中', () => {
    const buckets = [bucket(1, 100, 95), bucket(100, 1000, 5)];
    const r = judgeDurationTail(buckets, 2000);
    assert.deepEqual(r, { status: 'abnormal', facts: [{ type: 'duration-tail', ms: 2000, share: 0 }] });
});

test('judgeDurationTail：比全部观测都短（头部）→ normal（方向性锚定：只报慢尾）', () => {
    const buckets = [bucket(100, 1000, 5), bucket(1000, 10000, 95)];
    assert.equal(judgeDurationTail(buckets, 50).status, 'normal'); // 最快，不构成资源异常
});

test('judgeDurationTail：无桶 / value 非正 / 计数全零 → skipped + no-histogram', () => {
    const skipped = { status: 'skipped', reason: 'no-histogram', facts: [] };
    assert.deepEqual(judgeDurationTail([], 100), skipped);
    assert.deepEqual(judgeDurationTail(null, 100), skipped);
    assert.deepEqual(judgeDurationTail([bucket(1, 10, 1)], 0), skipped);
    assert.deepEqual(judgeDurationTail([bucket(1, 10, 0), bucket(10, 100, 0)], 50), skipped);
});

test('judgeDurationTail：常量锚定（尾部占比阈值 0.05 = p95）', () => {
    assert.equal(DURATION_TAIL_SHARE, 0.05);
});

/* ---------------- 摘要条逐项组装（buildChecks：加载中 pending / 未启用 mock / 降级 skipped） ---------------- */

const NORMAL = { status: 'normal', facts: [] };
const ABNORMAL = { status: 'abnormal', facts: [{ type: 'partial-completion', step: '投诉报结' }] };
const SEQ_NORMAL = { status: 'normal', facts: [{ type: 'message-sequence', pairs: 4 }] };
const LOOP_NORMAL = { status: 'normal', facts: [] };

test('buildChecks：psop 缺失（structural null）→ null（摘要条整体不渲染，与各项状态无关）', () => {
    assert.equal(buildChecks(null, { duration: NORMAL, token: NORMAL }, SEQ_NORMAL), null);
    assert.equal(buildChecks(null, null, SEQ_NORMAL), null);
    assert.equal(buildChecks(null, undefined, SEQ_NORMAL), null);
});

test('buildChecks：加载中（baseline undefined）→ 异步两项 pending，结构、消息序列两项先行（三态契约：摘要行显示检测中）', () => {
    const checks = buildChecks(ABNORMAL, undefined, SEQ_NORMAL, LOOP_NORMAL);
    assert.equal(checks.length, 5);
    assert.deepEqual(checks[0], { id: 'structure', result: ABNORMAL }); // 同步先行
    assert.deepEqual(checks[1], { id: 'sequence', result: SEQ_NORMAL });
    assert.deepEqual(checks[2], { id: 'loop', result: LOOP_NORMAL });
    assert.deepEqual(checks[3], { id: 'duration', result: { status: 'pending', facts: [] } });
    assert.deepEqual(checks[4], { id: 'token', result: { status: 'pending', facts: [] } });
});

test('buildChecks：未启用（baseline null，mock 模式）→ 异步两项 skipped/mock-mode', () => {
    const checks = buildChecks(NORMAL, null, SEQ_NORMAL, LOOP_NORMAL);
    assert.deepEqual(checks[0], { id: 'structure', result: NORMAL });
    assert.deepEqual(checks[1], { id: 'sequence', result: SEQ_NORMAL });
    assert.deepEqual(checks[2], { id: 'loop', result: LOOP_NORMAL });
    assert.deepEqual(checks[3], { id: 'duration', result: { status: 'skipped', reason: 'mock-mode', facts: [] } });
    assert.deepEqual(checks[4], { id: 'token', result: { status: 'skipped', reason: 'mock-mode', facts: [] } });
});

test('buildChecks：两路各自 CheckResult 原样透传（含降级 skipped / 带数值 normal）', () => {
    const duration = { status: 'skipped', reason: 'insufficient-samples', facts: [] };
    const token = { status: 'normal', facts: [{ type: 'token-usage', total: 12000, multiple: 1.4 }] };
    const checks = buildChecks(NORMAL, { duration, token }, SEQ_NORMAL, LOOP_NORMAL);
    assert.deepEqual(checks[0], { id: 'structure', result: NORMAL });
    assert.deepEqual(checks[1], { id: 'sequence', result: SEQ_NORMAL });
    assert.deepEqual(checks[2], { id: 'loop', result: LOOP_NORMAL });
    assert.deepEqual(checks[3], { id: 'duration', result: duration });
    assert.deepEqual(checks[4], { id: 'token', result: token });
});

test('buildChecks：消息序列两项（无效重试、重复循环）的结果各自原样透传，不附带 token 倍数（token 用量由其自身一项展示）', () => {
    const retry = { status: 'abnormal', facts: [{ type: 'ineffective-retry', count: 3, failureCode: 'x' }] };
    const loop = { status: 'abnormal', facts: [{ type: 'repeated-loop', count: 3 }] };
    const token = { status: 'normal', facts: [{ type: 'token-usage', total: 12000, multiple: 1.4 }] };
    const checks = buildChecks(NORMAL, { token }, retry, loop);
    assert.deepEqual(checks[1].result, retry);
    assert.deepEqual(checks[2].result, loop);
});

/* ---------------- P2 A2A 消息序列判读：无效重试 ---------------- */

const REQUEST_TEXT = 'A端接入端口名称不唯一，该端口下存在多个业务接入口，请提供具体的子接口ID或VLAN ID以确认唯一的业务。';
const WEST = 'West-GD NETSpirit';
const TRANSPORT = 'Transport Complaint Agent';

/** A2A 消息 span（视图模型 task.trace.spans 形态，属性键名为 OTel 原名）。 */
function msgSpan(kind, agent, messageId, extra = {}) {
    return {
        spanID: `${kind}-${messageId}`, parentSpanId: '', operationName: 'SendMessage', kind,
        service: agent, startNs: 0, status: 'ok',   // 失败的消息 span 状态仍是 ok（实测）
        tags: {
            'gen_ai.agent.a2a.message_id': messageId,
            'gen_ai.agent.a2a.operation.name': 'SendMessage',
            'gen_ai.agent.name': agent,
            'gen_ai.agent.a2at.extension.name': 'negotiation-t',
            'gen_ai.agent.a2a.request': JSON.stringify({ message: { parts: [{ text: REQUEST_TEXT }] } }),
            ...extra,
        },
    };
}

/** 一次调用 = CLIENT + SERVER 共享 message_id。失败时 SERVER 带 error.type 与 FAILED 应答（132 实测形态）。
 *  reply 是应答正文；taskType / taskObject 是任务类消息携带的业务目标，协商类消息没有这两项。 */
function call(messageId, { failed = true, code = 'negotiation.missing_info', text = REQUEST_TEXT, reply = '',
    stage = '', taskId = '', to = TRANSPORT, from = WEST, operation = 'SendMessage', taskType = '', taskObject = '' } = {}) {
    const tags = (agent) => ({
        'gen_ai.agent.a2a.operation.name': operation,
        'gen_ai.agent.a2a.task_id': taskId,
        ...(stage ? { 'gen_ai.agent.a2at.authorization.stage': stage } : {}),
        ...(taskType ? { 'gen_ai.agent.a2at.task.type': taskType } : {}),
        ...(taskObject ? { 'gen_ai.agent.a2at.task.object': taskObject } : {}),
        ...(failed ? { 'error.type': code } : {}),
        'gen_ai.agent.a2a.request': JSON.stringify({ message: { parts: [{ text }] } }),
        'gen_ai.agent.a2a.response': JSON.stringify({
            task: { status: { state: failed ? 'TASK_STATE_FAILED' : 'TASK_STATE_COMPLETED', ...(reply ? { message: { parts: [{ text: reply }] } } : {}) } },
        }),
    });
    return [
        msgSpan('CLIENT', from, messageId, tags(from)),
        msgSpan('SERVER', to, messageId, tags(to)),
    ];
}
const sequenceOf = (...spans) => judgeMessageSequence({ trace: { spans } });

test('judgeMessageSequence：同一请求原样重试 3 次全部失败，每次是新 task（132）→ 无效重试，失败码一致', () => {
    const r = sequenceOf(...call('m1', { taskId: 'task-1' }), ...call('m2', { taskId: 'task-2' }), ...call('m3', { taskId: 'task-3' }));
    assert.equal(r.status, 'abnormal');
    assert.deepEqual(r.facts, [{
        type: 'ineffective-retry', requester: WEST, responder: TRANSPORT, operation: 'SendMessage',
        count: 3, failureCode: 'negotiation.missing_info', sameBody: true,
    }]);
});

test('judgeMessageSequence：协商 1 次成功（133）→ normal 并带消息对数', () => {
    assert.deepEqual(sequenceOf(...call('m1', { failed: false })),
        { status: 'normal', facts: [{ type: 'message-sequence', pairs: 1 }] });
});

test('judgeMessageSequence：先失败后成功（F,F,S）→ 不报（详情页只看结局）', () => {
    assert.equal(sequenceOf(...call('m1'), ...call('m2'), ...call('m3', { failed: false })).status, 'normal');
});

test('judgeMessageSequence：只失败 1 次不足下限 → 不报', () => {
    assert.equal(sequenceOf(...call('m1')).status, 'normal');
    assert.equal(RETRY_FAIL_MIN, 2);
});

test('judgeMessageSequence：失败码各异 → 命中但 failureCode 留空（事实句走「错误各异」）', () => {
    const r = sequenceOf(...call('m1', { code: 'negotiation.missing_info' }), ...call('m2', { code: 'agent.http' }));
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].failureCode, '');
});

test('judgeMessageSequence：应答为 FAILED 但 SERVER span 没带 error.type → 仍判失败', () => {
    const [client, server] = call('m1');
    delete server.tags['error.type'];
    const r = sequenceOf(client, server, ...call('m2'));
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].count, 2);
});

test('judgeMessageSequence：跨方向同正文（A→B 与 B→A 各失败）→ 不聚组', () => {
    const r = sequenceOf(...call('m1'), ...call('m2', { from: TRANSPORT, to: WEST }));
    assert.equal(r.status, 'normal');
});

test('judgeMessageSequence：授权预授权与执行正文相同 → 按 stage 区分，不聚组', () => {
    const r = sequenceOf(
        ...call('m1', { stage: 'preauthorize', operation: 'Network Operation Authorization' }),
        ...call('m2', { stage: 'execute', operation: 'Network Operation Authorization Request' }),
    );
    assert.equal(r.status, 'normal');
});

test('judgeMessageSequence：正文不可比较（文件字节 Part / 请求不是合法 JSON / 无 Part）→ 不参与聚组', () => {
    const withParts = (id, parts) => msgSpan('SERVER', TRANSPORT, id, {
        'error.type': 'x', 'gen_ai.agent.a2a.task_id': id,
        'gen_ai.agent.a2a.request': JSON.stringify({ message: { parts } }),
    });
    const client = (id) => msgSpan('CLIENT', WEST, id);
    const raw = (id, request) => msgSpan('SERVER', TRANSPORT, id, { 'error.type': 'x', 'gen_ai.agent.a2a.request': request });
    assert.equal(sequenceOf(client('a'), withParts('a', [{ file: { bytes: 'AAA=', name: 'f', mimeType: 'text/plain' } }]),
        client('b'), withParts('b', [{ file: { bytes: 'BBB=', name: 'f', mimeType: 'text/plain' } }])).status, 'normal');
    assert.equal(sequenceOf(client('a'), raw('a', '{"message":{"parts":[{"text":"trunc'), client('b'), raw('b', 'not json')).status, 'normal');
    assert.equal(sequenceOf(client('a'), withParts('a', []), client('b'), withParts('b', [])).status, 'normal');
});

test('judgeMessageSequence：DataPart 与 TextPart 混排可比较，key 顺序不同视为相同正文', () => {
    const req = (id, data) => msgSpan('SERVER', TRANSPORT, id, {
        'error.type': 'x', 'gen_ai.agent.a2a.task_id': id,
        'gen_ai.agent.a2a.request': JSON.stringify({ message: { parts: [{ text: 't' }, { data }] } }),
    });
    const r = sequenceOf(msgSpan('CLIENT', WEST, 'a'), req('a', { site: 'A', issue: 'x' }),
        msgSpan('CLIENT', WEST, 'b'), req('b', { issue: 'x', site: 'A' }));
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].sameBody, true);
});

test('judgeMessageSequence：SERVER task_id 相同 → 按任务聚组（正文不同也成组，sameBody=false）', () => {
    const r = sequenceOf(...call('m1', { taskId: 'task-1', text: '第一轮' }), ...call('m2', { taskId: 'task-1', text: '第二轮' }));
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].sameBody, false);
});

test('judgeMessageSequence：流式子 span（-event / -end）与父 span 共享 message_id，不计为独立调用', () => {
    const child = msgSpan('SERVER', TRANSPORT, 'm1', { 'error.type': 'x' });
    const r = sequenceOf(...call('m1'),
        { ...child, operationName: 'SendMessage-event' }, { ...child, operationName: 'SendMessage-end' });
    assert.deepEqual(r, { status: 'normal', facts: [{ type: 'message-sequence', pairs: 1 }] });
});

test('judgeMessageSequence：trace 里没有 A2A 消息 span → skipped + 原因', () => {
    assert.deepEqual(sequenceOf(), { status: 'skipped', reason: 'no-a2a-message', facts: [] });
    assert.deepEqual(judgeMessageSequence({}), { status: 'skipped', reason: 'no-a2a-message', facts: [] });
});

/* ---------------- P2 A2A 消息序列判读：重复循环（与无效重试是各自独立的检测项） ---------------- */

const EAST = 'East-GD NETSpirit';
const stepSpan = (spanID, name = '双侧根因定位') => ({
    spanID, parentSpanId: '', operationName: `step.${name}`, kind: 'INTERNAL', service: TRANSPORT, startNs: 0,
    tags: { 'gen_ai.agent.a2at.workflow.step.name': name },
});

/** 把 call() 的一次调用归到请求方的父步骤下（重复循环按同一父步骤计数），并标注这次调用的 token 与请求方耗时。 */
function inStep(callSpans, parentSpanId, { tokens = 0, durationMs = 0 } = {}) {
    const [client, server] = callSpans;
    client.parentSpanId = parentSpanId;
    client.durationMs = durationMs;
    server.tags['gen_ai.usage.input_tokens'] = tokens;
    return callSpans;
}

let callSeq = 0;
/** 在同一个父步骤下依次发起多次调用，传入的顺序就是时间顺序；每个参数是一次调用的 call() 选项。 */
const callsUnder = (stepId, ...options) => options
    .flatMap((options_) => inStep(call(`c${++callSeq}`, options_), stepId));

const loopOf = (...spans) => judgeRepeatLoop({ trace: { spans } });
const WEST_TO = (responder) => ({ requester: WEST, responder });
/** 片段用例里的两种调用：A 向 East 查询，B 向 Transport 协商。 */
const CALL_A = { failed: false, to: EAST, reply: '查询结果' };
const CALL_B = { failed: false, reply: '请提供 VLAN ID' };

test('judgeRepeatLoop：同一个调用在同一父步骤下成功 3 次且应答相同 → 报，带路径、重复次数与开销合计', () => {
    const r = loopOf(stepSpan('st-1'),
        ...inStep(call('m1', { failed: false, reply: '已收到' }), 'st-1', { tokens: 100, durationMs: 500 }),
        ...inStep(call('m2', { failed: false, reply: '已收到' }), 'st-1', { tokens: 100, durationMs: 500 }),
        ...inStep(call('m3', { failed: false, reply: '已收到' }), 'st-1', { tokens: 100, durationMs: 500 }));
    assert.deepEqual(r, {
        status: 'abnormal',
        facts: [{ type: 'repeated-loop', step: '双侧根因定位', repeats: 3, path: [WEST_TO(TRANSPORT)],
            tokens: 300, durationMs: 1500 }],
    });
    assert.equal(REPEAT_LOOP_MIN, 3);
});

test('judgeRepeatLoop：最后成功也报（A,A,A,B，最后一次应答不同）→ 报，重复 3 次', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        { failed: false, reply: '处理中' }, { failed: false, reply: '处理中' }, { failed: false, reply: '处理中' },
        { failed: false, reply: '完成' }));
    assert.equal(r.status, 'abnormal');
    assert.equal(r.facts[0].repeats, 3);
});

test('judgeRepeatLoop：请求内容各不相同但应答相同 → 报，请求内容不参与判断', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        { failed: false, text: '第一次的请求' }, { failed: false, text: '第二次的请求' }, { failed: false, text: '第三次的请求' }));
    assert.equal(r.status, 'abnormal');
});

test('judgeRepeatLoop：结构相同的 3 次调用，任务对象各不相同 → 业务目标不同，不报', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        { failed: false, taskType: '投诉诊断', taskObject: '工单 1' },
        { failed: false, taskType: '投诉诊断', taskObject: '工单 2' },
        { failed: false, taskType: '投诉诊断', taskObject: '工单 3' }));
    assert.equal(r.status, 'normal');
});

test('judgeRepeatLoop：一次调用带任务对象、另外两次不带 → 业务目标不同，不报', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        { failed: false }, { failed: false }, { failed: false, taskObject: '工单 1' }));
    assert.equal(r.status, 'normal');
});

test('judgeRepeatLoop：同一父步骤下不足 3 次 → 不报，正常 run 同一步骤下最多 2 次', () => {
    assert.equal(loopOf(stepSpan('st-1'), ...callsUnder('st-1', { failed: false }, { failed: false })).status, 'normal');
});

test('judgeRepeatLoop：相同的调用分布在不同的父步骤下（2 + 1）→ 不报，各步骤各自发起', () => {
    const r = loopOf(stepSpan('st-1'), stepSpan('st-2', '抢通执行'),
        ...callsUnder('st-1', { failed: false }, { failed: false }), ...callsUnder('st-2', { failed: false }));
    assert.equal(r.status, 'normal');
});

test('judgeRepeatLoop：拿不到父子关系（parentSpanId 为空）→ 无法确认是否同一父步骤，不报', () => {
    const r = loopOf(...call('m1', { failed: false }), ...call('m2', { failed: false }), ...call('m3', { failed: false }));
    assert.equal(r.status, 'normal');
});

test('judgeRepeatLoop：应答正文含无法比较的内容（文件字节）→ 不报', () => {
    const spans = callsUnder('st-1', { failed: false }, { failed: false }, { failed: false });
    for (const s of spans) {
        if (s.kind === 'SERVER') {
            s.tags['gen_ai.agent.a2a.response'] = JSON.stringify({
                task: { status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ file: { bytes: 'AAA=', name: 'f', mimeType: 'text/plain' } }] } } },
            });
        }
    }
    assert.equal(loopOf(stepSpan('st-1'), ...spans).status, 'normal');
});

test('judgeRepeatLoop：相邻两个调用组成的片段只重复 2 次（A,B,A,B）→ 不报', () => {
    assert.equal(loopOf(stepSpan('st-1'), ...callsUnder('st-1', CALL_A, CALL_B, CALL_A, CALL_B)).status, 'normal');
});

test('judgeRepeatLoop：片段重复 3 次且各次应答相同（A,B,A,B,A,B）→ 报路径 A,B；单个调用也各出现 3 次，取更长的片段', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1', CALL_A, CALL_B, CALL_A, CALL_B, CALL_A, CALL_B));
    assert.deepEqual(r.facts, [{ type: 'repeated-loop', step: '双侧根因定位', repeats: 3,
        path: [WEST_TO(EAST), WEST_TO(TRANSPORT)], tokens: 0, durationMs: 0 }]);
});

test('judgeRepeatLoop：片段重复 3 次但其中一遍两个调用的应答都变了 → 各条路径应答相同的都只有 2 次，不报', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        CALL_A, CALL_B, { ...CALL_A, reply: '变了' }, { ...CALL_B, reply: '也变了' }, CALL_A, CALL_B));
    assert.equal(r.status, 'normal');
});

test('judgeRepeatLoop：片段重复 3 次但其中一遍只有 B 的应答变了 → 片段不满足，调用 A 仍按单个调用报', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        CALL_A, CALL_B, CALL_A, { ...CALL_B, reply: '另一种答复' }, CALL_A, CALL_B));
    assert.deepEqual(r.facts[0].path, [WEST_TO(EAST)]);
    assert.equal(r.facts[0].repeats, 3);
});

test('judgeRepeatLoop：A,B,A,B,A（A 出现 3 次且应答相同）→ 片段只重复 2 次，按单个调用 A 报', () => {
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1', CALL_A, CALL_B, CALL_A, CALL_B, CALL_A));
    assert.deepEqual(r.facts[0].path, [WEST_TO(EAST)]);
    assert.equal(r.facts[0].repeats, 3);
});

test('judgeRepeatLoop：三种调用连在一起重复 3 次（X,A,B 各 3 遍）→ 向前后扩展，报完整路径 X,A,B', () => {
    const CALL_X = { failed: false, to: EAST, operation: 'Query', reply: '就绪' };
    const r = loopOf(stepSpan('st-1'), ...callsUnder('st-1',
        CALL_X, CALL_A, CALL_B, CALL_X, CALL_A, CALL_B, CALL_X, CALL_A, CALL_B));
    assert.deepEqual(r.facts, [{ type: 'repeated-loop', step: '双侧根因定位', repeats: 3,
        path: [WEST_TO(EAST), WEST_TO(EAST), WEST_TO(TRANSPORT)], tokens: 0, durationMs: 0 }]);
});

test('judgeRepeatLoop：trace 里没有 A2A 消息 span → skipped + 原因', () => {
    assert.deepEqual(judgeRepeatLoop({}), { status: 'skipped', reason: 'no-a2a-message', facts: [] });
});

test('无效重试与重复循环是独立的检测项：同一个调用 3 次全部失败且应答相同，两项各自报出', () => {
    const spans = [stepSpan('st-1'), ...callsUnder('st-1', {}, {}, {})];
    const retry = judgeMessageSequence({ trace: { spans } });
    const loop = judgeRepeatLoop({ trace: { spans } });
    assert.equal(retry.facts[0].type, 'ineffective-retry');
    assert.equal(loop.facts[0].type, 'repeated-loop');
    assert.equal(loop.facts[0].repeats, 3);
});

test('judgeMessageSequence 只判无效重试：同一个调用成功 3 次且应答相同，在无效重试一项里不报', () => {
    const spans = [stepSpan('st-1'), ...callsUnder('st-1', { failed: false }, { failed: false }, { failed: false })];
    assert.equal(judgeMessageSequence({ trace: { spans } }).status, 'normal');
    assert.equal(judgeRepeatLoop({ trace: { spans } }).status, 'abnormal');
});

test('judgeMessageSequence：3 次失败的调用任务对象各不相同 → 不是同一个请求，不报无效重试', () => {
    const r = sequenceOf(stepSpan('st-1'), ...callsUnder('st-1',
        { taskObject: '工单 1' }, { taskObject: '工单 2' }, { taskObject: '工单 3' }));
    assert.equal(r.status, 'normal');
});
