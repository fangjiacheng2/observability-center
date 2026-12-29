/**
 * 异常识别层（确定性规则，无 LLM）。消费适配层视图模型（task.steps =
 * psop 全量计划步骤 + span 推导状态），不直接接触 API 原始响应——API/mock 双模式同构。
 *
 * 结构完整性（P0）：工作流级不变量「至少一个终态步骤（psop next 指向 end 的步骤）
 * 执行」不满足（全部终态步骤 unknown = 无对应 span = 未执行）→ 提前结束。
 * 不做「计划−实际」全集 diff，也不逐终态步骤判缺失——PSOP 是条件 DAG，存在互斥
 * 终态步骤（如 Transport 场景「验证结果回复」/「失败结果上报」按修复成败二选一），
 * 任何 run 至多执行其一；naive 口径会在 success run 上常驻误报（2026-12-11 用
 * denied run complaint-four-success-031 与 30 个 success run 实测确认，2026-12-14
 * 检视发现互斥终态形态后改为工作流级口径）。
 *
 * 资源基线（P1，docs/异常识别设计方案.md §4）：judgeTokenBaseline（token 均值 × K）
 * 与 judgeDurationTail（duration 尾部分位）纯函数；两账相加的取数拼装在
 * hooks/useAnomalyBaseline（两账口径注释在那里）。
 *
 * A2A 消息序列判读（P2，docs/异常轨迹.md §4.4）：两个同步纯函数读 task.trace.spans 的
 * A2A 消息 span，共用同一套消息配对。judgeMessageSequence 判无效重试（同一请求全部失败
 * 且 ≥ 2 次）；judgeRepeatLoop 判重复循环（同一父节点下的调用路径重复 ≥ 3 次，且各次
 * 出现的业务目标与应答都相同）。两者是摘要条上各自独立的检测项，可同时报出。
 *
 * 判定函数返回 CheckResult（逐项展示口径，正常项也带数值）：
 *   null                        → 不参与该项（仅 detectAnomalies 的 psop 缺失，摘要条整体门槛）
 *   { status, facts, reason }  → status: 'normal' | 'abnormal' | 'skipped'；
 *                               facts: Fact[]（type + 定位素材，正常时也携带 token 倍数/
 *                               耗时尾部占比等数值——事实句与异常共用同一模板）；
 *                               reason: skipped 时的未检测原因 key（i18n rs.anomaly.reason.*）
 * pending 态由组装层（buildChecks）从 hook 的 undefined 注入，判定函数不产出。
 */

/** 检测结构完整性。anomaly：{ type: 'partial-completion', step: 未执行的终态步骤名 } */
export function detectAnomalies(task) {
    const steps = Array.isArray(task?.steps) ? task.steps : [];
    if (!steps.length) return null; // psop 缺失（无场景匹配）→ 摘要条整体不渲染的门槛
    if (steps.every((s) => s.status === 'unknown'))
        return { status: 'skipped', reason: 'trace-unavailable', facts: [] };
    // 工作流级不变量：至少一个终态步骤执行。互斥终态（Transport）其一 unknown 不算异常；
    // 全部终态 unknown → 截断，每个未执行的终态各产一条（定位素材）。
    const terminals = steps.filter((s) => s.terminal);
    const missing = terminals.length && terminals.every((s) => s.status === 'unknown')
        ? terminals
        : [];
    return missing.length
        ? { status: 'abnormal', facts: missing.map((s) => ({ type: 'partial-completion', step: s.name })) }
        : { status: 'normal', facts: [] };
}

/* ---------------- P1 资源基线判定（纯函数，docs/异常识别设计方案.md §4） ---------------- */

/** token 判异常阈值：本次 > 均值 × K（K 常量，口径决策）。 */
export const TOKEN_K = 3;
/** token 基线样本下限：窗口 run 数 < MIN_RUNS 不判（样本不足 → 未检测）。 */
export const TOKEN_MIN_RUNS = 3;
/** duration 判异常阈值：本次值超过同类型 24h 分布的 p95（= 该桶及右侧占比 ≤ 5%）判异常。 */
export const DURATION_TAIL_SHARE = 0.05;

/**
 * token 均值倍数判定。current/baselineTotal/runs 由调用方完成两账相加后传入
 * （两账口径见 useAnomalyBaseline）。
 * CheckResult：skipped = 未检测（runs < MIN_RUNS 或基线无效，reason 区分样本不足/
 * 缺数据）；normal = 无异常（facts 带 total/multiple，正常项也展示倍数）；
 * abnormal = 超阈值（multiple = 本次 ÷ 均值）。
 */
export function judgeTokenBaseline(current, baselineTotal, runs) {
    if (!(runs >= TOKEN_MIN_RUNS)) return { status: 'skipped', reason: 'insufficient-samples', facts: [] };
    if (!(baselineTotal > 0) || !(current > 0)) return { status: 'skipped', reason: 'no-token-data', facts: [] };
    const mean = baselineTotal / runs;
    const fact = { type: 'token-usage', total: current, multiple: current / mean };
    return { status: current > mean * TOKEN_K ? 'abnormal' : 'normal', facts: [fact] };
}

/**
 * duration 尾部分位判定（桶粒度，不依赖展示层 displayGrid 归并——粗化是展示可读性
 * 手段，占比判定用原始桶更准）。buckets = parseWindowHistogram 输出的
 * [{lower, upper, count}]；value 与桶同单位（服务端 workflowDuration 已秒化，
 * useAnomalyBaseline 传入 task.durationMs / 1000）。
 * 定位：第一个 upper > value 的桶，该桶及右侧占比 = P(观测时长 ≥ 本次值)；
 * 占比 ≤ DURATION_TAIL_SHARE（即本次值超过 p95）判异常。桶间隙中的值归下一桶
 * （占比偏大 → 更难命中，误报保守方向）。超出全部桶上界 = 最尾部（占比 0）判异常。
 * CheckResult：skipped = 未检测（无桶 / value 非正 / 计数全零）；normal = 无异常
 * （facts 带 ms/share，正常项也展示分位）；abnormal = 落入尾部。value 与桶同单位
 * （秒），facts.ms 由 hook 层换回真实毫秒（anomaly-bar fmtMs 展示用）。
 */
export function judgeDurationTail(buckets, value) {
    if (!Array.isArray(buckets) || !buckets.length || !(value > 0))
        return { status: 'skipped', reason: 'no-histogram', facts: [] };
    const sorted = [...buckets].sort((a, b) => a.lower - b.lower);
    const total = sorted.reduce((a, b) => a + (b.count || 0), 0);
    if (!(total > 0)) return { status: 'skipped', reason: 'no-histogram', facts: [] };
    const idx = sorted.findIndex((b) => value < b.upper);
    if (idx < 0) return { status: 'abnormal', facts: [{ type: 'duration-tail', ms: value, share: 0 }] };
    const tail = sorted.slice(idx).reduce((a, b) => a + (b.count || 0), 0);
    const share = tail / total;
    const fact = { type: 'duration-tail', ms: value, share };
    return { status: share <= DURATION_TAIL_SHARE ? 'abnormal' : 'normal', facts: [fact] };
}

/* ---------------- P2 A2A 消息序列判读（纯函数，docs/异常轨迹.md §4.4） ---------------- */

/** 判无效重试所需的最少失败次数。 */
export const RETRY_FAIL_MIN = 2;
/** 重复路径至少出现几次才报重复循环；正常 run 里同一父节点下对同一对象的调用最多 2 次。 */
export const REPEAT_LOOP_MIN = 3;

const A2A = {
    messageId: 'gen_ai.agent.a2a.message_id',
    operation: 'gen_ai.agent.a2a.operation.name',
    extension: 'gen_ai.agent.a2at.extension.name',
    authorizationStage: 'gen_ai.agent.a2at.authorization.stage',
    agent: 'gen_ai.agent.name',
    request: 'gen_ai.agent.a2a.request',
    response: 'gen_ai.agent.a2a.response',
    taskId: 'gen_ai.agent.a2a.task_id',
    errorType: 'error.type',
    stepName: 'gen_ai.agent.a2at.workflow.step.name',
    taskType: 'gen_ai.agent.a2at.task.type',
    taskObject: 'gen_ai.agent.a2at.task.object',
    inputTokens: 'gen_ai.usage.input_tokens',
    outputTokens: 'gen_ai.usage.output_tokens',
};

/** 流式消息的子 span（*-event / *-end）与父 span 共享 message_id，不是独立的一次调用。 */
const isStreamChild = (span) => /-(event|end)$/.test(span.operationName || '');

/** 对象按 key 排序后序列化（数组保序），用于 DataPart 规范化。 */
function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/**
 * Part 规范化；返回 null 表示该 Part 不构成内容一致的证据（name/mime 只是元数据的
 * 文件字节、未知类型），整条消息随之不参与指纹比较。
 */
function normalizePart(part) {
    if (!part || typeof part !== 'object') return null;
    if (typeof part.text === 'string') return `text:${part.text.replace(/\r\n/g, '\n')}`;
    const uri = part.uri ?? part.file?.uri;
    if (typeof uri === 'string') return `file-uri:${uri}`;
    if (part.data !== undefined) return `data:${stableStringify(part.data)}`;
    return null;
}

/**
 * 业务指纹：authorization.stage（预授权与执行的正文相同，靠它区分）+ Part 规范化序列
 * （保序）。comparable=false 的消息不参与指纹聚组：请求属性不是合法 JSON，或含不可比较
 * 的 Part，或没有 Part。
 */
function fingerprintOf(span) {
    let parts;
    try {
        parts = JSON.parse(span.tags?.[A2A.request])?.message?.parts;
    } catch {
        parts = undefined;
    }
    const list = Array.isArray(parts) ? parts : [];
    const normalized = list.map(normalizePart);
    if (!list.length || normalized.some((p) => p === null)) return { comparable: false, value: '' };
    const stage = span.tags?.[A2A.authorizationStage];
    return { comparable: true, value: `${stage ? `[${stage}]` : ''}${normalized.join('|')}` };
}

/**
 * 应答指纹：任务状态 + 失败码 + 应答正文各 Part 规范化后拼接。应答里的 task.id、contextId、
 * 时间戳、messageId 每次都不同，不参与比较。返回 null 表示无法比较（应答不是合法 JSON，
 * 或正文含不可比较的 Part），这类调用不按「应答相同」处理。
 */
function responseFingerprintOf(lead) {
    let status;
    try {
        status = JSON.parse(lead.tags?.[A2A.response])?.task?.status;
    } catch {
        status = undefined;
    }
    if (!status || typeof status !== 'object') return null;
    const list = Array.isArray(status.message?.parts) ? status.message.parts : [];
    const normalized = list.map(normalizePart);
    if (normalized.some((p) => p === null)) return null;
    return `${status.state || ''}#${lead.tags?.[A2A.errorType] || ''}#${normalized.join('|')}`;
}

/** 消息对：同一 message_id 的 CLIENT 与 SERVER span，代表一次调用。 */
function messagePairs(spans) {
    const pairs = new Map();
    for (const s of spans) {
        const id = s.tags?.[A2A.messageId];
        if (!id || isStreamChild(s) || (s.kind !== 'CLIENT' && s.kind !== 'SERVER')) continue;
        const pair = pairs.get(id) || { messageId: id, client: null, server: null };
        if (s.kind === 'CLIENT') pair.client = s; else pair.server = s;
        pairs.set(id, pair);
    }
    return [...pairs.values()];
}

/**
 * 失败判定不用 span 状态：失败的消息 span 状态仍是 OK（docs/异常轨迹.md §6）。
 * 失败锚 = SERVER span 的 error.type，或应答里的 task.status.state === TASK_STATE_FAILED。
 */
function failedState(span) {
    if (!span) return { failed: false, failureCode: '' };
    const failureCode = span.tags?.[A2A.errorType] || '';
    if (failureCode) return { failed: true, failureCode };
    let state = '';
    try {
        state = JSON.parse(span.tags?.[A2A.response])?.task?.status?.state || '';
    } catch {
        state = '';
    }
    return { failed: state === 'TASK_STATE_FAILED', failureCode: '' };
}

/** 组内请求全部可比较且指纹一致（才能说「原样」）。 */
const sameBodyOf = (g) => g.every((p) => p.fingerprint.comparable)
    && new Set(g.map((p) => p.fingerprint.value)).size === 1;

/**
 * 是否同一个业务目标的同一种调用：请求方、响应方、操作、扩展一致，任务类型与任务对象一致。
 * task.type / task.object 只有任务类消息携带：两边都没有视为相同，一边有一边没有视为不同。
 */
const sameGoal = (p, q) => p.goalKey === q.goalKey;

/** 路径的一次出现的签名：各位置调用的业务目标 + 应答指纹。任一调用的应答无法比较时返回 null。 */
const signatureOf = (occurrence) => (occurrence.some((c) => c.responseFingerprint === null)
    ? null : occurrence.map((c) => `${c.goalKey}#${c.responseFingerprint}`).join(' ; '));

/**
 * 重复循环（docs/异常轨迹.md §4.4）：先找重复路径，再判断业务目标与状态。
 *  1. 按请求方父节点（CLIENT span 的 parentSpanId）把调用归到各个步骤下，步骤内按时间排序；
 *     父子关系缺失的调用不参与。
 *  2. 找重复路径，只看结构：长度 1 的路径（同一个调用）或长度 2 的路径（相邻两个不同调用
 *     组成的片段）出现 REPEAT_LOOP_MIN 次及以上。
 *  3. 后续判断：把路径的各次出现对齐比较，相同位置上的调用业务目标相同且应答指纹相同的
 *     出现达到 REPEAT_LOOP_MIN 次及以上才报。
 *  4. 向前后扩展路径（extendPath）。
 * 多处满足时取重复次数最多的；次数相同时取路径更长的；仍相同时取在时间上最先出现的。
 * 返回 { path, occurrences, step }：path 是路径里的调用（取时间上最先的一次出现），
 * occurrences 是各次出现（每次出现是一个调用数组），step 是所属步骤名；未命中返回 null。
 */
function findRepeatLoop(pairs) {
    const byParent = new Map();
    for (const p of pairs) {
        if (!p.clientParentId) continue;
        const bucket = byParent.get(p.clientParentId);
        if (bucket) bucket.push(p);
        else byParent.set(p.clientParentId, [p]);
    }

    const structureOf = (c) => JSON.stringify([c.requester, c.responder, c.operation, c.extension]);
    let best = null;
    const better = (a) => !best || a.repeats > best.repeats
        || (a.repeats === best.repeats && a.path.length > best.path.length)
        || (a.repeats === best.repeats && a.path.length === best.path.length && a.start < best.start);

    for (const bucket of byParent.values()) {
        const seq = [...bucket].sort((a, b) => a.startNs - b.startNs);
        for (const length of [1, 2]) {
            const byPath = new Map();
            for (let i = 0; i + length <= seq.length; i++) {
                const occurrence = seq.slice(i, i + length);
                if (new Set(occurrence.map(structureOf)).size < length) continue; // 片段内的调用必须各不相同
                const key = occurrence.map(structureOf).join(' => ');
                const starts = byPath.get(key);
                if (starts) starts.push(i);
                else byPath.set(key, [i]);
            }
            for (const starts of byPath.values()) {
                if (starts.length < REPEAT_LOOP_MIN) continue;
                const bySignature = new Map();
                for (const s of starts) {
                    const signature = signatureOf(seq.slice(s, s + length));
                    if (signature === null) continue;
                    const group = bySignature.get(signature);
                    if (group) group.push(s);
                    else bySignature.set(signature, [s]);
                }
                for (const same of bySignature.values()) {
                    if (same.length < REPEAT_LOOP_MIN) continue;
                    const { front, back } = extendPath(seq, same, length);
                    const candidate = {
                        repeats: same.length,
                        start: same[0] - front,
                        path: seq.slice(same[0] - front, same[0] + length + back),
                    };
                    if (better(candidate)) best = { ...candidate, seq, starts: same, length, front, back };
                }
            }
        }
    }
    if (!best) return null;
    const size = (s) => best.seq.slice(s - best.front, s + best.length + best.back);
    return { path: best.path, occurrences: best.starts.map(size), step: best.path[0].step };
}

/**
 * 向前后扩展重复路径：每次出现的前一个 / 后一个调用存在，各次出现对齐位置上的业务目标与
 * 应答都相同，并且扩展后各次出现互不重叠。返回 { front, back } = 向前、向后各扩展了几位。
 */
function extendPath(seq, starts, length) {
    let front = 0;
    let back = 0;
    // 相邻两次出现的起点间距的最小值减去路径长度 = 两端一共还能扩展的位数
    const room = Math.min(...starts.slice(1).map((s, i) => s - starts[i])) - length;
    const sameAt = (offset) => {
        const lead = seq[starts[0] + offset];
        if (!lead || signatureOf([lead]) === null) return false;
        return starts.every((s) => {
            const c = seq[s + offset];
            return c && signatureOf([c]) === signatureOf([lead]);
        });
    };
    while (front + back < room && sameAt(-front - 1)) front += 1;
    while (front + back < room && sameAt(length + back)) back += 1;
    return { front, back };
}

/** 请求方消息 span 所在的步骤名：沿 parentSpanId 上溯到第一个步骤 span。 */
function enclosingStepName(span, byId) {
    for (let cur = span; cur; cur = byId.get(cur.parentSpanId)) {
        if (/^(?:a2at\.)?step\./.test(cur.operationName || '')) {
            return cur.tags?.[A2A.stepName] || cur.operationName;
        }
    }
    return '';
}

/**
 * 消息序列的前半部分，无效重试与重复循环共用：消息配对 → 提炼特征 → 聚组。
 * 聚组：同一个业务目标的同一种调用（见 sameGoal）之下，SERVER task_id 相同，
 * 或请求正文可比较且指纹相同。
 * 返回 { pairs, groups }；trace 里没有 A2A 消息 span 时返回 null。
 */
function sequenceGroups(task) {
    const spans = Array.isArray(task?.trace?.spans) ? task.trace.spans : [];
    const byId = new Map(spans.map((s) => [s.spanID, s]));
    const pairs = messagePairs(spans).map((pair) => {
        const lead = pair.server || pair.client;
        const sender = pair.client || pair.server;
        const state = failedState(pair.server || pair.client);
        const attr = (key) => lead.tags?.[key] || sender.tags?.[key] || '';
        const requester = sender.tags?.[A2A.agent] || sender.service || '';
        const responder = pair.server?.tags?.[A2A.agent] || pair.server?.service || '';
        const operation = sender.tags?.[A2A.operation] || sender.operationName || '';
        const extension = lead.tags?.[A2A.extension] || '';
        return {
            requester,
            responder,
            operation,
            extension,
            // 业务目标 = 结构 + 任务类型 + 任务对象；两次调用是否同一个业务目标直接比较它
            goalKey: JSON.stringify([requester, responder, operation, extension, attr(A2A.taskType), attr(A2A.taskObject)]),
            taskId: lead.tags?.[A2A.taskId] || '',
            fingerprint: fingerprintOf(lead),
            responseFingerprint: responseFingerprintOf(lead),
            clientParentId: pair.client?.parentSpanId || '',
            step: pair.client ? enclosingStepName(pair.client, byId) : '',
            startNs: sender.startNs || 0,
            tokens: [pair.client, pair.server].reduce((sum, s) => sum
                + (Number(s?.tags?.[A2A.inputTokens]) || 0) + (Number(s?.tags?.[A2A.outputTokens]) || 0), 0),
            durationMs: pair.client?.durationMs || 0,
            ...state,
        };
    });
    if (!pairs.length) return null;

    // 强锚任一命中即入组：SERVER task_id 相同，或请求正文可比较且指纹相同。
    // 失败重试每次是新 task，只靠正文锚聚到一起；多轮会话正文各不相同，只靠 task 锚。
    const groups = [];
    for (const p of pairs) {
        const sameTask = (q) => !!p.taskId && q.taskId === p.taskId;
        const sameBody = (q) => p.fingerprint.comparable && q.fingerprint.comparable
            && q.fingerprint.value === p.fingerprint.value;
        const group = groups.find((g) => g.some((q) => sameGoal(p, q) && (sameTask(q) || sameBody(q))));
        if (group) group.push(p);
        else groups.push([p]);
    }

    return { pairs, groups };
}

/** trace 里没有 A2A 消息 span 时，两个判定共用的未检测结果。 */
const noA2aMessage = () => ({ status: 'skipped', reason: 'no-a2a-message', facts: [] });

/**
 * 无效重试：一组消息对全部失败且不少于 RETRY_FAIL_MIN 次（同一请求：业务目标相同，
 * 见 sameGoal，且 task_id 相同或请求正文相同）。先失败后成功的不报（详情页只看结局）。
 * CheckResult：skipped = trace 里没有 A2A 消息 span；normal = 无命中（facts 带消息对数）；
 * abnormal = fact { type: 'ineffective-retry', requester, responder, count, failureCode,
 * sameBody }，failureCode 为空表示失败码各异，sameBody=false 表示按 task_id 聚组。
 */
export function judgeMessageSequence(task) {
    const seq = sequenceGroups(task);
    if (!seq) return noA2aMessage();

    // 多组都满足时取次数最多的一组
    const hit = seq.groups
        .filter((g) => g.length >= RETRY_FAIL_MIN && g.every((p) => p.failed))
        .sort((a, b) => b.length - a.length)[0];
    if (!hit) return { status: 'normal', facts: [{ type: 'message-sequence', pairs: seq.pairs.length }] };

    const codes = new Set(hit.map((p) => p.failureCode));
    // 组内请求全部可比较且指纹一致，才能说「原样重试」
    const sameBody = sameBodyOf(hit);
    return {
        status: 'abnormal',
        facts: [{
            type: 'ineffective-retry',
            requester: hit[0].requester,
            responder: hit[0].responder,
            operation: hit[0].operation,
            count: hit.length,
            failureCode: codes.size === 1 ? [...codes][0] : '',
            sameBody,
        }],
    };
}

/**
 * 重复循环（见 findRepeatLoop）。与无效重试是各自独立的检测项，可以同时报出。
 * CheckResult：skipped = trace 里没有 A2A 消息 span；normal = 未命中（facts 为空，界面显示固定句）；
 * abnormal = fact { type: 'repeated-loop', step, repeats, path: [{ requester, responder }],
 * tokens, durationMs }：path 是重复的调用路径，repeats 是重复次数，tokens / durationMs 是
 * 各次出现的调用合计，只用于事实句。
 */
export function judgeRepeatLoop(task) {
    const seq = sequenceGroups(task);
    if (!seq) return noA2aMessage();

    const loop = findRepeatLoop(seq.pairs);
    if (!loop) return { status: 'normal', facts: [] };

    const calls = loop.occurrences.flat();
    return {
        status: 'abnormal',
        facts: [{
            type: 'repeated-loop',
            step: loop.step,
            repeats: loop.occurrences.length,
            path: loop.path.map((c) => ({ requester: c.requester, responder: c.responder })),
            tokens: calls.reduce((a, c) => a + c.tokens, 0),
            durationMs: calls.reduce((a, c) => a + c.durationMs, 0),
        }],
    };
}

/* ---------------- 摘要条逐项组装（PR #140 系合并口径的逐项化重构） ---------------- */

/** 组装逐项检测结果（task-detail 的组装口径，纯函数供单测锚定）。
 *  structural = detectAnomalies 输出；baseline = useAnomalyBaseline 输出：
 *    undefined = 加载中（两项注入 pending，摘要行显示「正在检测…」——「无异常」
 *                结论被 pending 天然扣住，三态契约防先绿后琥珀跳变）
 *    null      = 未启用（mock 模式，两项 skipped/mock-mode）
 *    { duration, token } = 两路各自 CheckResult（hook 内已把降级转 skipped）
 *  sequence = judgeMessageSequence 输出；loop = judgeRepeatLoop 输出（均为同步，
 *  与结构项一样不经过 pending）。
 *  返回 null（不渲染摘要条）仅当 structural === null（psop 缺失，无场景匹配）；
 *  其余返回 [{ id, result }]，id ∈ structure | sequence | loop | duration | token
 *  （项名由 UI 层 i18n）。 */
export function buildChecks(structural, baseline, sequence, loop) {
    if (structural === null) return null;
    const asyncResult = (r) => {
        if (baseline === undefined) return { status: 'pending', facts: [] };
        if (baseline === null) return { status: 'skipped', reason: 'mock-mode', facts: [] };
        return r;
    };
    return [
        { id: 'structure', result: structural },
        { id: 'sequence', result: sequence },
        { id: 'loop', result: loop },
        { id: 'duration', result: asyncResult(baseline?.duration) },
        { id: 'token', result: asyncResult(baseline?.token) },
    ];
}
