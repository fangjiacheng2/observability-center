/**
 * 单次执行的业务指标，全部从该次执行的 Trace 聚合（依据《业务指标视图.md》）。
 *
 * 统计规则：
 * - A2A 协议操作由调用方（CLIENT）和接收方（SERVER）各记录一个 Span。以 A2A 协议 Span 为来源的
 *   计数、耗时和 token 求和只取 SERVER 一侧，避免重复计数；只有 CLIENT 一侧的操作按 CLIENT 统计。
 * - 流式 / 订阅调用的 -event、-end Span 是调用 Span 的子 Span，不算独立的调用，随调用归入所属步骤。
 * - 成败优先读取应用写入的终态属性；写入的是运行态时，以 Span 状态是否为 error 判定；
 *   写入了未登记的终态值时按失败计，不计为成功。
 * - 步骤、子步骤的 token 是该 Span 之下（含所有子 Span）按上述规则统计的 token 求和。
 *
 * 输入的 Span 列表可以是带 parentSpanId 的扁平列表、带 children 的树，或两者混合：
 * 这里先统一展平、合并两种来源的父子关系，再做统计。
 * 数据不完整时（父节点引用不存在、带用量的调用不在任何步骤之下、出现未登记的协议操作或终态值），
 * 结果的 warnings 里会列出，并在控制台提示一次。
 */

const CALL_NAMES = new Set(['SendMessage', 'SendStreamingMessage', 'SubscribeToTask', 'SendPushNotification', 'GetExtendedAgentCard']);
/** 只有 CLIENT 一侧的协议操作：按 CLIENT 统计，其余操作一律只取 SERVER 一侧。 */
const CLIENT_ONLY_NAMES = new Set(['GetExtendedAgentCard', 'SendPushNotification']);
/** 应用在 Span 上写入的运行态取值：不是终态，成败回退到 Span 状态。 */
const RUNNING_STATUSES = ['active', 'running', 'in-progress'];

const ATTR = {
    operation: 'gen_ai.agent.a2a.operation.name',
    extension: 'gen_ai.agent.a2at.extension.name',
    agent: 'gen_ai.agent.name',
    taskType: 'gen_ai.agent.a2at.task.type',
    taskStatus: 'gen_ai.agent.a2at.task.status',
    negotiationId: 'gen_ai.agent.a2at.negotiation.id',
    negotiationResult: 'gen_ai.agent.a2at.negotiation.result',
    negotiationRound: 'gen_ai.agent.a2at.negotiation.round',
    negotiationTotalRounds: 'gen_ai.agent.a2at.negotiation.total_rounds',
    notificationTopic: 'gen_ai.agent.a2at.notification.topic',
    notificationResult: 'gen_ai.agent.a2at.notification.result',
    authorizationStage: 'gen_ai.agent.a2at.authorization.stage',
    authorizationOperation: 'gen_ai.agent.a2at.authorization.policy.operation.type',
    authorizationResult: 'gen_ai.agent.a2at.authorization.result',
    inputTokens: 'gen_ai.usage.input_tokens',
    outputTokens: 'gen_ai.usage.output_tokens',
    provider: 'gen_ai.provider.name',
    model: 'gen_ai.response.model',
    stepName: 'gen_ai.agent.a2at.workflow.step.name',
    stepOwner: 'gen_ai.agent.a2at.workflow.step.owner_agent',
    stepStatus: 'gen_ai.agent.a2at.workflow.step.status',
    stepAutomated: 'gen_ai.agent.a2at.workflow.step.automated',
    substepName: 'gen_ai.agent.a2at.substep.name',
    substepStatus: 'gen_ai.agent.a2at.substep.status',
    substepAutomated: 'gen_ai.agent.a2at.substep.automated',
};

/**
 * 各类对象写入终态的属性及其取值，失败与成功的枚举集中维护在这里：
 * failed 为失败，ok 为成功，其余非运行态的值按失败计并记入 unknownStatuses。
 */
const TERMINAL = {
    step: { attr: ATTR.stepStatus, failed: ['failed'], ok: ['success', 'completed'] },
    substep: { attr: ATTR.substepStatus, failed: ['failed'], ok: ['success', 'completed'] },
    'task-t': { attr: ATTR.taskStatus, failed: ['failed', 'cancelled'], ok: ['completed'] },
    'negotiation-t': { attr: ATTR.negotiationResult, failed: ['rejected', 'failed'], ok: ['accepted'] },
    'notification-t': { attr: ATTR.notificationResult, failed: ['failed'], ok: ['sent'] },
    'authorization-t': { attr: ATTR.authorizationResult, failed: ['denied', 'error'], ok: ['allowed'] },
};

const STEP_PREFIX = /^(?:a2at\.)?step\./;
const SUBSTEP_PREFIX = /^(?:a2at\.)?substep\./;
/** 建树代码挂在最顶层 Span 上的父节点标记。 */
const ROOT_MARKER = '__root__';

const STREAMING_EVENT_SUFFIX = /-event$/;
const STREAMING_SUFFIX = /-(?:event|end)$/;
const ATTR_STREAMING_EVENT = 'gen_ai.agent.a2a.streaming-event';

const tagsOf = (span) => span.tags || {};
/** Span 的父节点标识；__root__ 是建树时给最顶层 Span 的标记，表示没有父节点。 */
const parentIdOf = (span) => {
    const parentId = span.parentSpanId || span.parentSpanID || '';
    return parentId === ROOT_MARKER ? '' : parentId;
};
const isStep = (span) => STEP_PREFIX.test(span.operationName || '');
const isSubstep = (span) => SUBSTEP_PREFIX.test(span.operationName || '');
const isWorkflow = (span) => span.operationName === 'workflow' || span.operationName === 'a2at.workflow';

/** Span 的协议操作：优先取 gen_ai.agent.a2a.operation.name，没有时取 Span 名称。 */
const operationOf = (span) => tagsOf(span)[ATTR.operation] || span.operationName || '';

/** 判断按哪一侧统计时使用的操作名：Span 名称是已登记的协议操作时以名称为准，否则取操作属性。
 * 例如推送通知的名称是 SendPushNotification，而它的操作属性写的是 SendMessage。 */
const sideOperationOf = (span) => (CALL_NAMES.has(span.operationName || '') ? span.operationName : operationOf(span));

/**
 * A2A 协议 Span：带有 gen_ai.agent.a2a.operation.name 属性，或名称是已登记的协议操作。
 * 按属性识别，协议新增的操作不会因为不在名称列表里而被漏掉。
 */
export const isA2aProtocolSpan = (span) => Boolean(tagsOf(span)[ATTR.operation]) || CALL_NAMES.has(span.operationName || '');

/** 流式事件 Span：名称以 -event 结尾，或带有流式事件属性。 */
export const isStreamingEventSpan = (span) => STREAMING_EVENT_SUFFIX.test(span.operationName || '') || ATTR_STREAMING_EVENT in tagsOf(span);

/** 流式 / 订阅调用的子 Span：流式事件 Span，或名称以 -end 结尾的结束 Span。 */
export const isStreamingChildSpan = (span) => isStreamingEventSpan(span) || STREAMING_SUFFIX.test(span.operationName || '');

/**
 * 该 Span 是否计入统计，即是否算一次 A2A 调用：它得是 A2A 协议 Span，不是流式等子 Span，
 * 并且取在按规则计入的一侧（只有 CLIENT 一侧的操作按 CLIENT，其余一律只取 SERVER 一侧）。
 * 子 Span 不只靠采集端给出的名称识别：
 * - 名称以 -event / -end 结尾，或带有流式事件属性的 Span 是子 Span；
 * - 同一侧的调用 Span 之下再出现同一侧的协议 Span（如接收方流式调用之下的接收方事件）是子 Span。
 * 两侧不同的嵌套不算子 Span：接收方那一侧的 Span 可以挂在发送方 Span 之下，它们同属一次调用。
 * parent 是该 Span 的父 Span，没有时传 undefined。
 */
export const isCountedA2aSpan = (span, parent) => {
    if (isStreamingChildSpan(span)) return false;
    if (parent && isA2aProtocolSpan(parent) && parent.kind === span.kind) return false;
    if (!isA2aProtocolSpan(span)) return false;
    return CLIENT_ONLY_NAMES.has(sideOperationOf(span)) ? span.kind === 'CLIENT' : span.kind === 'SERVER';
};

/** Span 上的 gen_ai.agent.name。 */
export const spanAgentName = (span) => (span.tags || {})[ATTR.agent] || '';

const warned = new Set();
/** 同一条数据问题只提示一次，避免在渲染过程中反复输出。 */
function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(`[observation-center] ${message}`);
}

/** 属性值转非负数；缺失、布尔或非数值按 0 计。 */
function count(value) {
    if (typeof value === 'boolean') return 0;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function addTokens(total, span) {
    const tags = tagsOf(span);
    total.input += count(tags[ATTR.inputTokens]);
    total.output += count(tags[ATTR.outputTokens]);
}

const hasUsage = (span) => count(tagsOf(span)[ATTR.inputTokens]) > 0 || count(tagsOf(span)[ATTR.outputTokens]) > 0;

/**
 * 判定成败。写入的终态在 failed 里为失败，在 ok 里为成功；
 * 写入的是运行态时回退到 Span 状态（该 Span 及其子 Span 是否出错）；
 * 写入了未登记的值时按失败计（不计为成功），并记入 unknownStatuses。
 */
function outcome(span, subject, subtree, unknownStatuses) {
    const rule = TERMINAL[subject];
    const raw = tagsOf(span)[rule.attr];
    const status = raw == null ? '' : String(raw).trim().toLowerCase();
    if (status && rule.failed.includes(status)) return 'failed';
    if (status && rule.ok.includes(status)) return 'ok';
    if (status && !RUNNING_STATUSES.includes(status)) {
        unknownStatuses.add(`${subject}: ${status}`);
        return 'failed';
    }
    return subtree.some((s) => s.status === 'error') ? 'failed' : 'ok';
}

export function deriveBusinessMetrics(spans) {
    // 展平：输入可能只给出根节点、其余在 children 里。按 Span ID 去重（没有 ID 的按对象），
    // 同一个 Span 在列表和 children 里各有一份时只保留先遇到的那份
    const all = [];
    const seen = new Set();
    const collect = (span) => {
        if (!span) return;
        const key = span.spanID || span;
        if (seen.has(key)) return;
        seen.add(key);
        all.push(span);
        for (const child of span.children || []) collect(child);
    };
    for (const span of spans || []) collect(span);
    const byId = new Map(all.filter((s) => s.spanID).map((s) => [s.spanID, s]));

    // 父子关系有两个来源：children 数组和 parentSpanId。两者都有时以 children 为准（建好的树优先），
    // 只有 children 没有给出父节点的 Span 才用 parentSpanId 补上，所以混合形态不会丢失父链。
    const parentOf = new Map();
    for (const span of all) {
        for (const child of span.children || []) parentOf.set(child.spanID, span.spanID);
    }
    const dangling = [];
    for (const span of all) {
        const parentId = parentIdOf(span);
        if (span.spanID && !parentOf.has(span.spanID) && parentId) {
            if (byId.has(parentId)) parentOf.set(span.spanID, parentId);
            else dangling.push(span);
        }
    }
    const childrenOf = new Map();
    for (const [childId, parentId] of parentOf) {
        if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
        childrenOf.get(parentId).push(byId.get(childId));
    }
    // 判断一个 Span 是否算一次 A2A 调用时带上它的父 Span：同一侧的调用之下是子 Span，不算调用
    const counted = (span) => isCountedA2aSpan(span, byId.get(parentOf.get(span.spanID)));

    const subtreeOf = (span) => {
        const out = [];
        const visited = new Set();
        const walk = (current) => {
            for (const child of childrenOf.get(current.spanID) || []) {
                if (visited.has(child)) continue;
                visited.add(child);
                out.push(child);
                walk(child);
            }
        };
        walk(span);
        return out;
    };
    const nearest = (span, predicate) => {
        let current = byId.get(parentOf.get(span.spanID));
        const visited = new Set();
        while (current && !visited.has(current.spanID)) {
            if (predicate(current)) return current;
            visited.add(current.spanID);
            current = byId.get(parentOf.get(current.spanID));
        }
        return null;
    };

    const unknownStatuses = new Set();

    const workflows = all.filter(isWorkflow);
    const root = workflows.find((s) => !parentOf.has(s.spanID)) || workflows[0] || null;
    // 根工作流下的步骤：最近的 workflow 祖先是根工作流；没有 workflow 祖先的步骤也计入
    const ownSteps = all.filter((s) => isStep(s) && (!root || nearest(s, isWorkflow) === root));

    const steps = ownSteps.map((span) => {
        const tags = tagsOf(span);
        const subtree = [span, ...subtreeOf(span)];
        return {
            name: tags[ATTR.stepName] || span.operationName.replace(STEP_PREFIX, ''),
            owner: tags[ATTR.stepOwner] || '',
            status: outcome(span, 'step', subtree, unknownStatuses) === 'failed' ? 'error' : 'completed',
            automated: typeof tags[ATTR.stepAutomated] === 'boolean' ? tags[ATTR.stepAutomated] : undefined,
            startOffsetMs: span.startOffsetMs || 0,
            durationMs: span.durationMs || 0,
            tokens: subtree.reduce((total, s) => { if (counted(s)) addTokens(total, s); return total; }, { input: 0, output: 0 }),
        };
    });

    const substeps = all.filter(isSubstep).map((span) => {
        const tags = tagsOf(span);
        const subtree = [span, ...subtreeOf(span)];
        return {
            name: tags[ATTR.substepName] || span.operationName.replace(SUBSTEP_PREFIX, ''),
            agent: tags[ATTR.agent] || '',
            status: outcome(span, 'substep', subtree, unknownStatuses) === 'failed' ? 'error' : 'completed',
            automated: typeof tags[ATTR.substepAutomated] === 'boolean' ? tags[ATTR.substepAutomated] : undefined,
            startOffsetMs: span.startOffsetMs || 0,
            durationMs: span.durationMs || 0,
            tokens: subtree.reduce((total, s) => { if (counted(s)) addTokens(total, s); return total; }, { input: 0, output: 0 }),
        };
    });

    // A2A 协议调用 Span（不含流式等子 Span）中按规则计入的那些
    const calls = all.filter(counted);

    const messages = calls.filter((s) => tagsOf(s)[ATTR.extension]).map((span) => {
        const tags = tagsOf(span);
        const extension = tags[ATTR.extension];
        const subtree = [span, ...subtreeOf(span)];
        return {
            extension,
            operation: tags[ATTR.operation] || span.operationName,
            agent: tags[ATTR.agent] || '',
            type: tags[ATTR.taskType] || '',
            topic: tags[ATTR.notificationTopic] || '',
            stage: tags[ATTR.authorizationStage] || '',
            authorizationOperation: tags[ATTR.authorizationOperation] || '',
            negotiationId: tags[ATTR.negotiationId] || '',
            negotiationResult: String(tags[ATTR.negotiationResult] || '').trim().toLowerCase(),
            round: count(tags[ATTR.negotiationRound]),
            totalRounds: count(tags[ATTR.negotiationTotalRounds]),
            provider: tags[ATTR.provider] || '',
            model: tags[ATTR.model] || '',
            inTok: count(tags[ATTR.inputTokens]),
            outTok: count(tags[ATTR.outputTokens]),
            failed: TERMINAL[extension] ? outcome(span, extension, subtree, unknownStatuses) === 'failed' : subtree.some((s) => s.status === 'error'),
            startOffsetMs: span.startOffsetMs || 0,
            durationMs: span.durationMs || 0,
        };
    });

    // Demo prompt generation on the sender is distinct from receiver model usage.
    const demoClientUsage = (span, extension) => {
        const parent = byId.get(parentOf.get(span.spanID));
        const tags = tagsOf(span);
        return tags[ATTR.extension] === extension && tags[ATTR.provider] === 'demo.mock'
            && span.kind === 'CLIENT' && isA2aProtocolSpan(span) && !isStreamingChildSpan(span)
            && !CLIENT_ONLY_NAMES.has(sideOperationOf(span))
            && !(parent?.kind === 'CLIENT' && isA2aProtocolSpan(parent));
    };
    const notificationUsage = all.filter((span) => {
        const tags = tagsOf(span);
        return demoClientUsage(span, 'notification-t')
            || (tags[ATTR.extension] === 'notification-t' && tags[ATTR.provider] === 'demo.mock'
                && span.kind === 'INTERNAL' && isSubstep(span));
    }).reduce((total, span) => {
        addTokens(total, span);
        const topic = tagsOf(span)[ATTR.notificationTopic] || '';
        const topicUsage = total.byTopic[topic] ||= { input: 0, output: 0 };
        addTokens(topicUsage, span);
        return total;
    }, { input: 0, output: 0, byTopic: {} });
    const authorizationUsage = all.filter((span) => demoClientUsage(span, 'authorization-t'))
        .reduce((total, span) => {
            addTokens(total, span);
            const operation = tagsOf(span)[ATTR.authorizationOperation] || '';
            const operationUsage = total.byOperation[operation] ||= { input: 0, output: 0 };
            addTokens(operationUsage, span);
            return total;
        }, { input: 0, output: 0, byOperation: {} });

    // 协商按 negotiation.id 去重；轮数优先取 total_rounds，没有时取该协商出现过的最大轮次
    const negotiations = [];
    for (const message of messages.filter((m) => m.extension === 'negotiation-t')) {
        const id = message.negotiationId || `span-${messages.indexOf(message)}`;
        let negotiation = negotiations.find((n) => n.id === id);
        if (!negotiation) {
            negotiation = { id, rounds: 0, result: 'in-progress', failed: false, inTok: 0, outTok: 0 };
            negotiations.push(negotiation);
        }
        negotiation.rounds = Math.max(negotiation.rounds, message.totalRounds, message.round);
        if (message.negotiationResult === 'accepted' || message.negotiationResult === 'rejected' || message.negotiationResult === 'failed') {
            negotiation.result = message.negotiationResult;
        } else if (message.failed) {
            negotiation.result = 'failed';
        }
        negotiation.failed = negotiation.result === 'rejected' || negotiation.result === 'failed';
        negotiation.inTok += message.inTok;
        negotiation.outTok += message.outTok;
    }

    // A negotiation result can be emitted after the request span has ended.
    for (const span of all) {
        const tags = tagsOf(span);
        if (span.kind !== 'INTERNAL' || tags[ATTR.extension] !== 'negotiation-t' || !tags[ATTR.negotiationId]) continue;
        let negotiation = negotiations.find((n) => n.id === tags[ATTR.negotiationId]);
        const result = String(tags[ATTR.negotiationResult] || '').trim().toLowerCase();
        if (!['accepted', 'rejected', 'failed'].includes(result)) continue;
        if (!negotiation) {
            negotiation = { id: tags[ATTR.negotiationId], rounds: 0, result: 'in-progress', failed: false, inTok: 0, outTok: 0 };
            negotiations.push(negotiation);
        }
        negotiation.result = result;
        negotiation.failed = result !== 'accepted';
        negotiation.rounds = Math.max(negotiation.rounds, count(tags[ATTR.negotiationTotalRounds]));
    }

    // token：所有按规则计入的 A2A 协议 Span 上的用量
    const tokens = calls.flatMap((span) => {
        const tags = tagsOf(span);
        const base = {
            agent: tags[ATTR.agent] || '',
            provider: tags[ATTR.provider] || '',
            model: tags[ATTR.model] || '',
            operation: tags[ATTR.operation] || span.operationName,
            extension: tags[ATTR.extension] || '',
        };
        const input = count(tags[ATTR.inputTokens]);
        const output = count(tags[ATTR.outputTokens]);
        const out = [];
        if (input) out.push({ ...base, tokenType: 'input', tokens: input });
        if (output) out.push({ ...base, tokenType: 'output', tokens: output });
        return out;
    });

    // 各 Agent 负责的步骤：该次执行的全部步骤 Span 按 workflow.step.owner_agent 分组，包含被委派的子工作流里的步骤
    const ownedSteps = new Map();
    for (const span of all.filter(isStep)) {
        const owner = tagsOf(span)[ATTR.stepOwner] || '';
        const entry = ownedSteps.get(owner) || { owner, owned: 0, failed: 0 };
        entry.owned++;
        if (outcome(span, 'step', [span, ...subtreeOf(span)], unknownStatuses) === 'failed') entry.failed++;
        ownedSteps.set(owner, entry);
    }

    // 参与 Agent：substep / A2A 协议 Span 上的 gen_ai.agent.name 与步骤的 owner_agent 去重
    const agents = [];
    const addAgent = (name) => { if (name && !agents.includes(name)) agents.push(name); };
    for (const span of all) {
        if (isSubstep(span) || isA2aProtocolSpan(span)) addAgent(tagsOf(span)[ATTR.agent]);
    }
    for (const owner of ownedSteps.keys()) addAgent(owner);

    // 数据不完整时的提示：记入 warnings，并在控制台各提示一次
    const warnings = [];
    if (dangling.length) {
        warnings.push(`${dangling.length} span(s) refer to a parent that is not in the trace`);
    }
    if (all.some(isStep)) {
        const outside = calls.filter((s) => hasUsage(s) && !nearest(s, (x) => isStep(x) || isWorkflow(x)));
        if (outside.length) warnings.push(`${outside.length} A2A call span(s) with usage are not below any step; their tokens are counted for the run but not for a step`);
    }
    const unlistedOperations = [...calls.reduce((map, s) => {
        const operation = operationOf(s);
        if (!CALL_NAMES.has(operation)) map.set(operation, (map.get(operation) || 0) + 1);
        return map;
    }, new Map())].map(([operation, count]) => ({ operation, count }));
    if (unlistedOperations.length) {
        warnings.push(`A2A operations outside the known list: ${unlistedOperations.map((o) => `${o.operation} x${o.count}`).join(', ')}`);
    }
    if (unknownStatuses.size) warnings.push(`terminal values outside the known lists: ${[...unknownStatuses].join(', ')}`);
    for (const warning of warnings) warnOnce(warning);

    return {
        root, steps, substeps, messages, negotiations, notificationUsage, authorizationUsage, tokens, agents, calls,
        ownedSteps: [...ownedSteps.values()], warnings, unlistedOperations, unknownStatuses: [...unknownStatuses],
    };
}

/**
 * 页面使用的业务指标。Trace 里有相应信息时以 Trace 为准；
 * Trace 里没有的（例如模拟数据的 Span 不带步骤、子步骤和用量）回退到 legacy 里给出的同名字段。
 * buildTask 与页面共用这一处判断，保证接口数据与页面展示的口径一致。
 */
export function resolveBusinessMetrics(derived, legacy = {}) {
    const noTokens = { input: 0, output: 0 };
    const items = (value) => (Array.isArray(value) ? value : []);
    const legacyTokens = items(legacy.tokens).map((tk) => ({
        agent: tk.agent, provider: '', model: tk.model || '', tokenType: tk.tokenType, tokens: tk.tokens,
    }));
    // 回退数据的 token 只按 Agent 给出：步骤取负责人（owner）、子步骤取所属 Agent 的合计
    const tokensOfAgent = {};
    for (const tk of legacyTokens) {
        const total = tokensOfAgent[tk.agent] = tokensOfAgent[tk.agent] || { input: 0, output: 0 };
        if (tk.tokenType === 'input') total.input += tk.tokens;
        else if (tk.tokenType === 'output') total.output += tk.tokens;
        else { total.input += tk.tokens / 2; total.output += tk.tokens / 2; }
    }
    return {
        ...derived,
        steps: derived.steps.length ? derived.steps : items(legacy.steps).map((s) => ({ ...s, tokens: s.tokens || tokensOfAgent[s.owner] || noTokens })),
        substeps: derived.substeps.length ? derived.substeps : items(legacy.substeps).map((s) => ({ ...s, tokens: s.tokens || tokensOfAgent[s.agent] || noTokens })),
        tokens: derived.tokens.length ? derived.tokens : legacyTokens,
        agents: derived.agents.length ? derived.agents : items(legacy.agents),
    };
}

/** 页面使用的业务指标：从任务的 Trace 聚合，Trace 里没有的信息回退到任务上的同名字段。 */
export function businessMetrics(task) {
    return resolveBusinessMetrics(deriveBusinessMetrics(task?.trace?.spans), task);
}
