

export function buildSpanTree(spans) {
    const byId = new Map(spans.map((s) => [s.spanID, s]));
    const byTraceAndId = new Map();
    for (const span of spans) {
        const key = `${span.traceID}/${span.spanID}`;
        const matches = byTraceAndId.get(key) || [];
        matches.push(span);
        byTraceAndId.set(key, matches);
    }
    const children = new Map();
    const parentOf = new Map();
    const roots = [];
    for (const s of spans) {
        let parent = s.parentSpanID && byId.get(s.parentSpanID);
        if (s.operationName === 'SendStreamingMessage-event') {
            const targets = (s.links || [])
                .map((link) => byTraceAndId.get(`${link.traceId}/${link.spanId}`) || [])
                .filter((matches) => matches.length === 1)
                .map((matches) => matches[0])
                .filter((target) => target?.operationName?.startsWith('substep.'));
            if (targets.length === 1) {
                let ancestor = targets[0];
                const seen = new Set();
                while (ancestor && ancestor !== s && !seen.has(ancestor.spanID)) {
                    seen.add(ancestor.spanID);
                    ancestor = byId.get(ancestor.parentSpanID);
                }
                if (!ancestor) parent = targets[0];
            }
        }
        if (!parent && s.relatedTo?.type === 'span_link'
                && ['SendStreamingMessage-event', 'SendStreamingMessage-end'].includes(s.operationName)) {
            const ref = s.relatedTo;
            const linked = (s.links || []).some((link) => link.traceId === ref.traceId && link.spanId === ref.spanId);
            const matches = byTraceAndId.get(`${ref.traceId}/${ref.spanId}`) || [];
            const target = matches.length === 1 ? matches[0] : null;
            if (linked && target?.operationName === 'SendStreamingMessage' && target.kind === 'SERVER') {
                let ancestor = target;
                const seen = new Set();
                while (ancestor && ancestor !== s && !seen.has(ancestor.spanID)) {
                    seen.add(ancestor.spanID);
                    ancestor = byId.get(ancestor.parentSpanID);
                }
                if (!ancestor) parent = target;
            }
        }
        if (parent) {
            parentOf.set(s.spanID, parent.spanID);
            if (!children.has(parent.spanID)) children.set(parent.spanID, []);
            children.get(parent.spanID).push(s);
        } else {
            roots.push(s);
        }
    }
    for (const list of children.values()) list.sort((a, b) => a.startOffsetMs - b.startOffsetMs);
    roots.sort((a, b) => a.startOffsetMs - b.startOffsetMs);
    // parentOf 基于上面最终确定的父子关系（含流事件 span 走 span link 重挂父的情况），
    // 供沿父链查发起方的逻辑使用（如 trace-metrics 的 callerAgentOf）
    return { roots, children, byId, parentOf };
}

/** workflow 语义 span 判定：tag 精确匹配 workflow.name / workflow.id
 *（不能用前缀匹配——step span 携带的 workflow.step.name 会误中）。 */
const WF_NAME_TAG = 'gen_ai.agent.a2at.workflow.name';
const WF_ID_TAG = 'gen_ai.agent.a2at.workflow.id';

/**
 * 根 workflow 判定（docs/指标展示设计.md §4.1）：workflow 语义 span 中，
 * 沿 parentSpanId 上溯父链、父链中无其他 workflow span 者为根。
 * 结构不变量：PSOP 分层再深，顶层 workflow 恰好没有 workflow 祖先（换故事线无需配置）。
 * 入参为 flattenSpans 输出形态（spanID / parentSpanId / tags）。
 */
export function rootWorkflowSpans(spans) {
    if (!Array.isArray(spans)) return [];
    const isWf = (s) => !!(s?.tags && (s.tags[WF_NAME_TAG] || s.tags[WF_ID_TAG]));
    const wf = spans.filter(isWf);
    const byId = new Map(spans.map((s) => [s.spanID, s]));
    return wf.filter((s) => {
        let cur = byId.get(s.parentSpanId);
        while (cur) {
            if (isWf(cur)) return false;
            cur = byId.get(cur.parentSpanId);
        }
        return true;
    });
}

/** 可复制的高亮 ID 徽章（TraceID / spanID）。点击复制 ID；冒泡不拦截——
 * 在 Trace 树行内点击时同时触发行选中（复制 + 查看属性两全）。 */
