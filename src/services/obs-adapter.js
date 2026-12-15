/**
 * 适配器：把查询服务的真实响应（OTLP / Prometheus 形态）映射为视图已消费的 task 模型。
 *
 * 纯函数、无 IO，便于单测。输入形状以实测为准：
 *   - Trace 的 span 没有 parentSpanId，层级按名称顺序推导：`a2at.step.stepN` 之后紧跟的
 *     `SendMessage` / 其它 span 归属于该步骤。
 *   - Log 没有 category / 事件时间 / 级别文本：SDK 未设事件时间（timeUnixNano 为 "0"）、
 *     severityText 为 ""，只有 severityNumber 与观测时间 observedTimestampUnixNano。
 *     类别由 attributes.step / agent / skill 推导，排序按观测时间，展示时间按 span 对齐。
 *   - Metric 的 signals[].series[].values 是 Prometheus range 形态 [ts, "字符串值"]，
 *     且 type 为 null，需从指标名后缀推导 histogram / counter。
 *   - charts 为 null，图表数据由 series 在前端生成。
 */
import { attrsToObject } from './obs-api.js';
import { t } from '../i18n/index.js';
import { deriveBusinessMetrics, resolveBusinessMetrics } from './trace-metrics.js';

/* ---------------------------------- 基础工具 ---------------------------------- */

/** Prometheus range 值：[ts, "1.5"] → { ts, value }，非法点丢弃。 */
export function parsePoints(values) {
    const out = [];
    for (const p of values || []) {
        if (!Array.isArray(p) || p.length < 2) continue;
        const ts = Number(p[0]);
        const value = Number(p[1]);
        if (Number.isFinite(ts) && Number.isFinite(value)) out.push({ ts, value });
    }
    return out;
}

/** 指标类型：从 Prometheus 名称后缀推导（服务端 type 字段为 null）。 */
export function inferMetricType(promName) {
    const n = String(promName || '');
    if (/(^|_)(bucket|sum|count)$/.test(n) || /_(bucket|sum|count)$/.test(n)) {
        return /_bucket$/.test(n) ? 'histogram' : /_sum$/.test(n) ? 'histogram' : 'counter';
    }
    if (/_total$/.test(n)) return 'counter';
    return 'gauge';
}

/** 把一组同前缀的 histogram 分片（_bucket/_sum/_count）归并成一个逻辑直方图。 */
function baseMetricName(promName) {
    return String(promName || '').replace(/_(bucket|sum|count)$/, '');
}

const STATUS_MAP = { success: 'ok', completed: 'ok', error: 'error', failed: 'error', running: 'running' };

function toIso(nano) {
    const n = Number(nano);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n / 1e6).toISOString();
}

/* ---------------------------------- Trace ---------------------------------- */

const STEP_NAME_RE = /^(?:a2at\.)?step\.(.+)$/;

/**
 * 推导 span 层级：根 = a2at.workflow；每个 a2at.step.X 开启一个步骤节点，
 * 其后的非步骤 span 归到当前步骤下（直到下一个 a2at.step 或 workflow）。
 */
export function flattenSpans(resourceSpans) {
    const spans = [];
    for (const rs of resourceSpans || []) {
        const resource = attrsToObject(rs?.resource?.attributes);
        for (const ss of rs?.scopeSpans || []) {
            for (const s of ss?.spans || []) {
                const attrs = attrsToObject(s.attributes);
                const startNs = Number(s.startTimeUnixNano);
                const endNs = Number(s.endTimeUnixNano);
                spans.push({
                    spanID: s.spanId,
                    parentSpanId: s.parentSpanId || '',   // v2 从 OpenSearch 注入的 Jaeger 真实父子关系
                    traceID: s.traceId,
                    links: s.links || [],
                    relatedTo: s.relatedTo || null,
                    operationName: s.name,
                    kind: spanKindName(s.kind),
                    service: resource.service_name || resource['service.name'] || '',
                    startOffsetMs: 0,
                    durationMs: Number.isFinite(startNs) && Number.isFinite(endNs) ? Math.max(0, (endNs - startNs) / 1e6) : 0,
                    startNs,
                    endNs,
                    tags: attrs,
                    status: s.status && s.status.code >= 2 ? 'error' : 'ok',
                    _step: null,
                });
            }
        }
    }
    spans.sort((a, b) => a.startNs - b.startNs);
    return spans;
}

function spanKindName(kind) {
    switch (Number(kind)) {
        case 1: return 'INTERNAL';
        case 2: return 'SERVER';
        case 3: return 'CLIENT';
        case 4: return 'PRODUCER';
        case 5: return 'CONSUMER';
        default: return 'INTERNAL';
    }
}

/**
 * 为扁平 span 列表建立父子关系。
 * 第一优先：真实 parentSpanId（v2 后端从 OpenSearch 注入的 Jaeger 父子关系）；
 * 无真实父的 span（后端不可用时）退回名称/时间启发式：
 *   1. workflow 之间按时间区间嵌套（外层编排 ⊃ 内层 PSOP）。
 *   2. 步骤 span 归属到「时间上覆盖它、且已存在」的最内层 workflow。
 *   3. 步骤内的消息 span 挂到它前面最近的步骤。
 * 真实 span 名（workflow / step.<中文名>）与 mock 名（a2at.workflow / a2at.step.X）都兼容。
 */
export function buildSpanTreeFromFlat(spans, workflowStartNs) {
    const root = { spanID: '__root__', operationName: 'trace', children: [], startNs: workflowStartNs, endNs: workflowStartNs, _step: null };
    const byId = new Map();
    for (const s of spans) {
        s.children = [];
        byId.set(s.spanID, s);
    }

    const attach = (child, parent) => {
        child.parentSpanID = parent.spanID;
        parent.children.push(child);
    };

    // 第一优先：真实父子（Jaeger/OpenSearch 权威数据）
    const pending = [];
    for (const s of spans) {
        if (s.relatedTo?.type === 'span_link') {
            attach(s, root);
            continue;
        }
        const parent = s.parentSpanId && byId.get(s.parentSpanId);
        if (parent) {
            attach(s, parent);
            const m = STEP_NAME_RE.exec(s.operationName);
            if (m) s._step = m[1];
        } else {
            pending.push(s);
        }
    }

    // 启发式兜底：处理没有真实父的 span（真实数据下只剩根 workflow）
    const workflows = [];           // 已出现的 workflow 根（按出现顺序）
    let currentStep = root;         // 当前 workflow 内最近的一个步骤

    for (const s of pending) {
        if (s.operationName === 'a2at.workflow' || s.operationName === 'workflow') {
            s._step = null;
            s._isWorkflowRoot = true;
            s._workflowId = s.tags['gen_ai.agent.a2at.workflow.id'] || '';
            // 跨 service 的 workflow = 被委托的子流程：挂到发起委托的步骤下（优先于"被 workflow 包含"，
            // 因为外层编排 workflow 在时间上也会把它包住）。
            const delegatingStep = findDelegatingStep(workflows, currentStep, s);
            if (delegatingStep) {
                attach(s, delegatingStep);
            } else {
                // 同 service：被另一个 workflow 完整包含 → 成为它的子节点（外层编排 ⊃ 内层 PSOP）
                const enclosingWf = workflows
                    .filter((w) => w.startNs <= s.startNs && w.endNs >= s.endNs && w.spanID !== s.spanID)
                    .sort((a, b) => (a.endNs - a.startNs) - (b.endNs - b.startNs))[0];          // 最内层
                attach(s, enclosingWf || root);
            }
            workflows.push(s);
            currentStep = s;
            continue;
        }

        const m = STEP_NAME_RE.exec(s.operationName);
        if (m) {
            s._step = m[1];
            const wf = innermostWorkflowAt(workflows, s.startNs);
            attach(s, wf || root);
            currentStep = s;
            continue;
        }

        // 普通消息 span：挂到当前步骤；当前没有步骤则挂到所在 workflow
        const inStep = currentStep !== root && !currentStep._isWorkflowRoot;
        const parent = inStep ? currentStep : (innermostWorkflowAt(workflows, s.startNs) || root);
        s._step = parent._step ?? null;
        attach(s, parent);
    }
    return root;
}

/** 时间上覆盖 t 的最内层 workflow。 */
function innermostWorkflowAt(workflows, t) {
    let best = null;
    for (const w of workflows) {
        if (w.startNs <= t && w.endNs >= t) {
            if (!best || (w.endNs - w.startNs) < (best.endNs - best.startNs)) best = w;
        }
    }
    return best;
}

/** 发起委托的步骤：时间上覆盖 wfSpan 起点、且不属于 wfSpan 所在 service 的步骤。 */
function findDelegatingStep(workflows, currentStep, wfSpan) {
    if (currentStep && currentStep._step && !currentStep._isWorkflowRoot
        && currentStep.service !== wfSpan.service
        && currentStep.startNs <= wfSpan.startNs && currentStep.endNs >= wfSpan.startNs) {
        return currentStep;
    }
    // 回退：在所有步骤里找覆盖者（排除同 service），取最内层
    const candidates = [];
    for (const w of workflows) {
        for (const c of w.children || []) {
            if (c._step && !c._isWorkflowRoot && c.service !== wfSpan.service
                && c.startNs <= wfSpan.startNs && c.endNs >= wfSpan.startNs) candidates.push(c);
        }
    }
    candidates.sort((a, b) => (a.endNs - a.startNs) - (b.endNs - b.startNs));
    return candidates[0] || null;
}

/* ---------------------------------- Log ---------------------------------- */

/**
 * 日志类别：按事件名精确匹配信号目录的五个标准事件（message / workflow / step /
 * agent.lcm / substep）；其余一律归原生日志（native）——模拟器事件（agent.task、
 * demo.task）、系统/第三方输出与无事件名的历史数据同属此类，不再按属性猜测。
 */
const LOG_EVENT_CATEGORIES = {
    message: 'message',
    workflow: 'workflow',
    step: 'workflow',
    substep: 'agent',
    'agent.lcm': 'agent',
};

export function categorizeLog(eventName) {
    return LOG_EVENT_CATEGORIES[String(eventName || '')] || 'native';
}

/* ---------------------------------- Task 模型 ---------------------------------- */

const AGENT_KEYS = ['gen_ai.agent.name', 'gen_ai.agent.a2at.agent.name', 'agent', 'gen_ai.agent'];

function pickAgentName(attrs) {
    for (const k of AGENT_KEYS) {
        const v = attrs[k];
        if (typeof v === 'string' && v) return v;
    }
    return null;
}

/**
 * 组装一个完整的 task（视图模型）。
 * @param summary  列表项或详情响应（含 runId / status / startedAt / durationMs / spanCount / workflowType / psop）
 * @param trace    getTrace 响应
 * @param logs     getLogs 响应
 * @param metrics  getMetrics 响应
 */
export function buildTask(summary, trace, logs, metrics) {
    const startNs = Date.parse(summary.startedAt);
    const spans = flattenSpans(trace?.resourceSpans);
    const startNsBase = spans.length ? spans[0].startNs : (Number.isFinite(startNs) ? startNs * 1e6 : 0);
    for (const s of spans) s.startOffsetMs = Math.max(0, (s.startNs - startNsBase) / 1e6);
    const root = buildSpanTreeFromFlat(spans, startNsBase);

    // 日志：对齐到所属 span，推导类别与可显示的时间
    const spanById = new Map(spans.map((s) => [s.spanID, s]));
    const logRows = (logs?.items || []).map((l) => {
        const attrs = attrsToObject(l.attributes);
        const span = l.spanId ? spanById.get(l.spanId) : null;
        return {
            offsetMs: span ? span.startOffsetMs : 0,
            // 观测时间（OTel observedTime；SDK 未设事件时间，timeUnixNano 为 0）：
            // 纳秒值超出 Number 安全整数（2^53），经 BigInt 转精确毫秒。
            // 时间缺失（"0"/空）时置最大值落尾，与服务端 missing:_last 对齐，避免坏数据顶到最前
            tsMs: !l.observedTimestampUnixNano || Number(l.observedTimestampUnixNano) === 0
                ? Number.MAX_SAFE_INTEGER
                : Number(BigInt(l.observedTimestampUnixNano) / 1000000n),
            severity: severityName(l.severityNumber),
            severityNumber: l.severityNumber,
            name: l.eventName || 'log',
            category: categorizeLog(l.eventName),
            body: typeof l.body?.stringValue === 'string' ? l.body.stringValue : (l.body?.stringValue ?? ''),
            service: attrs.agent || span?.service || '',
            spanID: l.spanId || span?.spanID || '',
            attributes: attrs,
        };
    });
    // 按日志真实观测时间排序；同毫秒并列由 ES2019 稳定排序保持服务端原始顺序
    logRows.sort((a, b) => a.tsMs - b.tsMs);

    // PSOP → 步骤。PSOP 描述的是主流程，其步骤对应主流程 service 下的 step span。
    // 被委托的子流程（如 transport）有自己同名的 step1/step2…，必须按 service 区分。
    const mainService = primaryWorkflowService(root);
    const steps = ((summary.psop?.steps) || []).map((st, i) => ({
        index: i,
        name: st.name,
        description: st.subtasks?.[0]?.description || '',
        owner: st.subtasks?.[0]?.agent || '',
        skill: st.subtasks?.[0]?.skill || '',
        type: st.type,
        status: stepStatus(spans, st, mainService),
        startOffsetMs: stepOffset(spans, st, mainService),
        durationMs: stepDuration(spans, st, mainService),
        automated: stepAutomated(spans, st, mainService),
    }));

    // 单次执行的 token、子步骤和参与 Agent 以 Trace 为准，统计规则见 trace-metrics.js。
    // 与页面共用 resolveBusinessMetrics 的回退规则，保证接口数据与页面展示一致：
    // Trace 里没有 Agent 信息时（例如模拟数据）回退到 PSOP 子任务里的 agent（去重，保持顺序），
    // 再回退到 Span 属性里的 agent 名称。查询服务的 Trace 之外没有按次执行的 token 和子步骤来源，
    // 所以这两项不做回退。
    const psopAgents = [];
    for (const st of summary.psop?.steps || []) {
        for (const sub of st.subtasks || []) {
            if (sub.agent && !psopAgents.includes(sub.agent)) psopAgents.push(sub.agent);
        }
    }
    for (const s of spans) { const a = pickAgentName(s.tags); if (a && !psopAgents.includes(a)) psopAgents.push(a); }
    const traceMetrics = resolveBusinessMetrics(deriveBusinessMetrics(spans), { agents: psopAgents });
    const agents = traceMetrics.agents;
    const tokens = traceMetrics.tokens;
    // Metric token：Prometheus 的 gen_ai_client_inference_usage_*_tokens_total，
    // 取每条 series 最后一个采样值求和（与 Metric 页签 SpecMetricCard 同一数据源）
    const metricTokenTotal = sumMetricTokens(metrics?.signals);
    // Trace token：trace span 上 gen_ai.usage.* 的总和
    const traceTokenTotal = tokens.reduce((a, tk) => a + tk.tokens, 0);
    // 详情页 token 总数 = trace token + metric token；两者都无时为 undefined
    const tokenTotal = (traceTokenTotal > 0 || metricTokenTotal > 0)
        ? traceTokenTotal + metricTokenTotal
        : undefined;

    const agentsStats = {};
    for (const s of spans) {
        const a = pickAgentName(s.tags) || s.service;
        if (!a) continue;
        agentsStats[a] = agentsStats[a] || { spans: 0, durationMs: 0 };
        agentsStats[a].spans += 1;
        agentsStats[a].durationMs += s.durationMs;
    }

    return {
        taskId: summary.workflowId || summary.runId,
        runId: summary.runId,
        taskType: summary.workflowType || '',
        automated: workflowAutomated(spans),
        title: humanizeWorkflowType(summary.workflowType),
        extension: summary.name || '',
        status: STATUS_MAP[summary.status] || summary.status || 'ok',
        startedAt: summary.startedAt,
        durationMs: summary.durationMs ?? 0,
        agents,
        serviceName: spans[0]?.service || '',
        workflow: {
            id: summary.workflowId,
            type: summary.workflowType,
            status: summary.status,
            sessionId: summary.psop?.sessionId || '',
            name: summary.psop?.name || '',
            description: summary.psop?.description || '',
        },
        negotiation: null,
        notification: null,
        steps,
        substeps: traceMetrics.substeps,
        tokens,
        tokenTotal,
        spanCount: summary.spanCount ?? spans.length,
        trace: {
            traceID: summary.traceId || spans[0]?.traceID || '',
            spans,
            _root: root,
        },
        metrics: {},
        signals: buildSignals(metrics?.signals),
        logs: logRows,
        _partial: { trace: trace?.partial, log: logs?.partial, metric: metrics?.partial },
        _sourceStatus: {
            trace: trace?.sourceStatus?.trace?.status,
            log: logs?.sourceStatus?.log?.status,
            metric: metrics?.sourceStatus?.metric?.status,
        },
    };
}

function severityName(n) {
    switch (Number(n)) {
        case 1: case 2: case 3: case 4: return 'TRACE';
        case 5: case 6: case 7: case 8: return 'DEBUG';
        case 9: case 10: case 11: case 12: return 'INFO';
        case 13: case 14: case 15: case 16: return 'WARN';
        case 17: case 18: case 19: case 20: return 'ERROR';
        case 21: case 22: case 23: case 24: return 'FATAL';
        default: return 'INFO';
    }
}

/**
 * PSOP 所属的 service。PSOP 描述的是主流程，其步骤 span 落在主流程 service 下。
 * 取根下最早的那个 workflow（外层编排）的 service 即可——它与内层 PSOP workflow 同 service。
 */
function primaryWorkflowService(root) {
    const first = (root.children || []).find((c) => c._isWorkflowRoot);
    return first ? first.service : null;
}

/** 找指定 PSOP 步骤对应的步骤 span：兼容 PSOP 名（step1）/ 中文步骤名 / span 属性 step.name。 */
function stepNode(spans, step, service) {
    const wantName = step?.name;
    const wantDesc = step?.subtasks?.[0]?.description;
    return spans.find((s) => (!service || s.service === service) && (
        s._step === wantName
        || (wantDesc && (s._step === wantDesc
            || s.tags['gen_ai.agent.a2at.workflow.step.name'] === wantDesc
            || s.operationName === `step.${wantDesc}`))
        || (wantName && s.operationName === `a2at.step.${wantName}`)
    )) || null;
}
function stepStatus(spans, step, service) {
    const n = stepNode(spans, step, service);
    if (!n) return 'unknown';
    const anyErr = [n, ...(n.children || [])].some((s) => s.status === 'error');
    return anyErr ? 'error' : 'completed';
}
function stepOffset(spans, step, service) {
    const n = stepNode(spans, step, service);
    return n ? n.startOffsetMs : 0;
}
function stepDuration(spans, step, service) {
    const n = stepNode(spans, step, service);
    if (!n) return 0;
    const all = [n, ...(n.children || [])];
    const start = Math.min(...all.map((s) => s.startNs));
    const end = Math.max(...all.map((s) => s.endNs));
    return Math.max(0, (end - start) / 1e6);
}

/** 步骤级自动化标记：该步骤对应的 step Span 上的 gen_ai.agent.a2at.workflow.step.automated；未上报为 undefined。 */
function stepAutomated(spans, step, service) {
    const v = stepNode(spans, step, service)?.tags?.['gen_ai.agent.a2at.workflow.step.automated'];
    return typeof v === 'boolean' ? v : undefined;
}

/** `IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_WAIMO_Package` → 可读标题。 */
export function humanizeWorkflowType(t) {
    if (!t) return '未命名工作流';
    // 长键优先，避免 "…_Transport_Package" 被 "…_WAIMO_Package" 之前的短键抢先命中
    const known = [
        ['Enterprise_Private_Line_Complaint_Handling_Transport_Package', '企业专线投诉处理（传输）'],
        ['Enterprise_Private_Line_Complaint_Handling_WAIMO_Package', '企业专线投诉处理（WAIMO）'],
        ['Enterprise_Private_Line_Complaint_Handling', '企业专线投诉处理'],
    ];
    for (const [k, v] of known) if (t.includes(k)) return v;
    return t.replace(/_/g, ' ');
}

/**
 * 执行级自动化标记：来自 workflow Span 上的 gen_ai.agent.a2at.workflow.automated。
 * 列表和详情接口不返回该字段，只能从 Trace 取。各服务的 workflow Span 都会带这个标记，
 * 这里合并全部上报值：任一为 false 即含人工（返回 false），全部为 true 返回 true，都没有上报返回 undefined。
 */
export function workflowAutomated(spans) {
    let reported = false;
    let all = true;
    for (const s of spans || []) {
        const v = s.tags?.['gen_ai.agent.a2at.workflow.automated'];
        if (typeof v !== 'boolean') continue;
        reported = true;
        if (!v) all = false;
    }
    return reported ? all : undefined;
}

/* ---------------------------------- Metric ---------------------------------- */

/**
 * 把 signals[] 归并为视图期望的形状：
 *   { metric, prom, type, unit, samples:[{ value, attributes }] }
 * histogram 只保留 _bucket（带 le）；另给出 _sum/_count 供计算 avg/last。
 */
export function buildSignals(signals) {
    const out = [];
    for (const sg of signals || []) {
        const prom = sg.metric;
        const type = inferMetricType(prom);
        const samples = [];
        for (const ser of sg.series || []) {
            const { __name__, ...labels } = ser.metric || {};
            const pts = parsePoints(ser.values);
            if (!pts.length) continue;
            const last = pts[pts.length - 1];
            samples.push({ value: last.value, attributes: labels, _points: pts });
        }
        if (!samples.length) continue;
        out.push({ name: sg.name, metric: prom, type, unit: sg.unit, samples });
    }
    return out;
}

/** 把 signals 拆成 lines（counter/gauge）与 histograms（_bucket 系列），供图表直接使用。 */
/**
 * 把 signals[] 整理为图表可直接使用的结构：
 *   {
 *     lines:      { <base>: [{ labels, points }] }            counter / gauge（每条 series 一组点）
 *     histograms: { <base>: [{ le, labels, points }] }        histogram 的 _bucket，按 le 升序
 *     sums:       { <base>: [{ labels, points }] }            histogram 的 _sum（用于算 avg = sum/count）
 *     counts:     { <base>: [{ labels, points }] }            histogram 的 _count
 *   }
 * histogram 的 _sum/_count 不进 lines（不单独画折线），但必须保留——均值要从它们算。
 */
export function buildCharts(signals) {
    const lines = {};
    const histograms = {};
    const sums = {};
    const counts = {};
    const histogramBases = new Set((signals || []).filter((sg) => /_bucket$/.test(sg.metric || '')).map((sg) => baseMetricName(sg.metric)));

    const stripName = (m) => Object.fromEntries(Object.entries(m || {}).filter(([k]) => k !== '__name__'));
    const seriesOf = (sg, keepLe) => (sg.series || []).map((ser) => ({
        le: keepLe ? String(ser.metric?.le ?? '+Inf') : undefined,
        labels: stripName(keepLe ? Object.fromEntries(Object.entries(ser.metric || {}).filter(([k]) => k !== 'le')) : ser.metric),
        points: parsePoints(ser.values),
    })).filter((s) => s.points.length > 0);

    for (const sg of signals || []) {
        const prom = sg.metric || '';
        const base = baseMetricName(prom);
        const series = seriesOf(sg, /_bucket$/.test(prom));
        // v2 对目录里全部指标都返回信号壳：无样本的（如未触发的 notification/authorization）
        // 必须跳过，否则空数组会被当成有效序列，画出空图（Invalid Date）
        if (!series.length) continue;
        if (/_bucket$/.test(prom)) {
            histograms[base] = series.sort((a, b) => leNumber(a.le) - leNumber(b.le));
        } else if (/_sum$/.test(prom) && histogramBases.has(base)) {
            sums[base] = series;
        } else if (/_count$/.test(prom) && histogramBases.has(base)) {
            counts[base] = series;
        } else {
            // counter / gauge：折线。注意非 histogram 的 *_count（如 negotiation_rounds_count）也走这里
            lines[base] = series;
        }
    }
    return { lines, histograms, sums, counts, supported: Array.isArray(signals) ? [...new Set(signals.map((sg) => baseMetricName(sg.metric || '')))] : null };
}

function leNumber(le) {
    return le === '+Inf' || le === 'Inf' ? Infinity : Number(le);
}

/* ---------------------------------- Token ---------------------------------- */

/**
 * 列表接口 tokens 字段求和：{ client: { input, output }, server: { input, output }, scope, partial }。
 * 一次 A2A 调用的发起方（client）和接收方（server）各自记录自己的模型用量，token 是两侧之和，
 * 所以两侧的输入和输出都累加；两侧都没有任何数值时返回 undefined。
 */
export function sumListTokens(tokens) {
    if (!tokens || typeof tokens !== 'object') return undefined;
    const values = [];
    for (const side of ['client', 'server']) {
        for (const kind of ['input', 'output']) {
            const v = tokens[side]?.[kind];
            if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
        }
    }
    return values.length ? values.reduce((a, v) => a + v, 0) : undefined;
}

/**
 * Metric token 总数：从 getMetrics 响应的 signals 里取
 * gen_ai_client_inference_usage_{input,output}_tokens_total 每条 series 的
 * 最后一个采样值求和。Prometheus 无数据时返回 0。
 */
export function sumMetricTokens(signals) {
    let total = 0;
    for (const sg of signals || []) {
        const name = sg.metric || '';
        if (!/_tokens_total$/.test(name)) continue;
        for (const ser of sg.series || []) {
            const vals = ser.values || [];
            if (!vals.length) continue;
            const last = vals[vals.length - 1];
            const v = Array.isArray(last) ? Number(last[1]) : Number(last.value);
            if (Number.isFinite(v)) total += v;
        }
    }
    return total;
}

/** 列表页用：把列表项映射为行摘要（不拉详情，保证列表快速）。 */
export function buildListTask(it) {
    return {
        taskId: it.workflowId || it.runId,
        runId: it.runId,
        workflowId: it.workflowId || '',
        taskType: it.workflowType || '',
        title: humanizeWorkflowType(it.workflowType),
        status: STATUS_MAP[it.status] || it.status || 'ok',
        startedAt: it.startedAt,
        durationMs: it.durationMs ?? 0,
        spanCount: it.spanCount ?? 0,
        traceId: it.traceId || '',
        name: it.name || '',
        agents: Array.isArray(it.agents) ? it.agents : [],   // v2 列表接口已返回（报告 history 的执行 Agent 去重）
        stepCount: typeof it.stepCount === 'number' ? it.stepCount : undefined,   // 本次执行实际执行的步骤数（来自运行报告）
        steps: Array.isArray(it.steps) ? it.steps : undefined,
        automated: typeof it.automated === 'boolean' ? it.automated : undefined,   // 执行级自动化标记；接口未返回时为 undefined
        tokenTotal: (() => {
            const trace = sumListTokens(it.tokens);
            const metric = typeof it.metricTokens === 'number' ? it.metricTokens
                : (it.tokens && typeof it.tokens.metricTokens === 'number' ? it.tokens.metricTokens : 0);
            if (typeof trace === 'number' || metric > 0) return (trace || 0) + metric;
            return undefined;
        })(),                                     // tokens 字段里发起方和接收方两侧的输入输出之和；没有数据时为 undefined
        _summary: true,
    };
}

/** 列表页用：aggregates + facets 映射为视图的汇总信息。 */
export function buildListMeta(list) {
    return {
        total: list?.aggregates?.total ?? (list?.items || []).length,
        success: list?.aggregates?.success ?? 0,
        error: list?.aggregates?.error ?? 0,
        successRate: list?.aggregates?.successRate ?? null,
        avgDurationMs: list?.aggregates?.avgDurationMs ?? null,
        workflowTypes: (list?.facets?.workflowTypes || []).map((f) => ({ value: f.value, count: f.count })),
        partial: !!list?.partial,
        sourceStatus: list?.sourceStatus || {},
        nextCursor: list?.nextCursor ?? null,
        window: list?.meta?.window || null,   // 实际查询的时间区间 { from, to }，起点包含、终点不包含；未设置的边界为 null
    };
}

/* ---------------- 单任务视角：按分解标签聚合（Prometheus 形态 series → 分解条形/单值） ---------------- */

/** 单任务内多次观测、可按语义分组的信号 → 分解标签。未列出的 duration 类 → 单值卡。 */
const BREAKDOWN_LABEL = {
    'gen_ai.client.operation.duration': 'gen_ai.agent.a2a.operation.name',
    // 信号目录口径：step/substep.duration 只有 workflow.step.status 与 gen_ai.agent.name 两个维度，
    // 没有步骤名维度——真实 Prom 序列里也只有 _status 标签，按 Agent 分解才是可命中的分组。
    'gen_ai.agent.a2at.step.duration': 'gen_ai.agent.name',
    'gen_ai.agent.a2at.substep.duration': 'gen_ai.agent.name',
};

export function breakdownLabelOf(metricName) {
    return BREAKDOWN_LABEL[metricName] || null;
}

/**
 * 标签取值，兼容两种命名：mock 数据集用 OTel 点分属性名（gen_ai.agent.name），
 * 真实 Prometheus 序列的标签是导出时的下划线形式（gen_ai_agent_name）。
 */
function labelValueOf(attrs, labelKey) {
    const a = attrs || {};
    if (a[labelKey] != null) return a[labelKey];
    const promKey = String(labelKey).replace(/\./g, '_');
    if (a[promKey] != null) return a[promKey];
    return null;
}

const lastSampleValue = (entry) => (entry.samples && entry.samples.length
    ? entry.samples[entry.samples.length - 1].value : null);

function shardEntries(signals, base, suffix) {
    return (signals || []).filter((s) => s.metric === base + suffix);
}

/** sum/count 分片 → { avg, count, sum }；counter → { value }。base 为查询服务分片基名。 */
export function metricStatFromShards(base, signals) {
    if (!base || !signals) return null;
    const sums = shardEntries(signals, base, '_sum');
    const counts = shardEntries(signals, base, '_count');
    if (sums.length || counts.length) {
        const sumTotal = sums.reduce((acc, s) => acc + (lastSampleValue(s) || 0), 0);
        const countTotal = counts.reduce((acc, s) => acc + (lastSampleValue(s) || 0), 0);
        const avg = countTotal > 0 ? sumTotal / countTotal : null;
        return { avg, count: countTotal, sum: sumTotal };
    }
    const baseEntry = (signals || []).find((s) => s.metric === base);
    if (baseEntry) {
        const v = lastSampleValue(baseEntry);
        if (v != null) return { value: v };
    }
    return { value: null };
}

/** 按分解标签分组：[{ label, sum, count, avg }]，按 avg 降序。标签 key 兼容点分/下划线两种命名。 */
export function breakdownFromShards(base, labelKey, signals) {
    if (!base || !labelKey || !signals) return [];
    const groups = new Map();
    for (const s of shardEntries(signals, base, '_sum')) {
        const k = labelValueOf(s.samples?.[0]?.attributes, labelKey) ?? t('rs.m.otherLabel');
        const g = groups.get(k) || { sum: 0, count: 0 };
        g.sum += lastSampleValue(s) || 0;
        groups.set(k, g);
    }
    for (const s of shardEntries(signals, base, '_count')) {
        const k = labelValueOf(s.samples?.[0]?.attributes, labelKey) ?? t('rs.m.otherLabel');
        const g = groups.get(k) || { sum: 0, count: 0 };
        g.count += lastSampleValue(s) || 0;
        groups.set(k, g);
    }
    return [...groups.entries()]
        .map(([label, { sum, count }]) => ({ label, sum, count, avg: count > 0 ? sum / count : 0 }))
        .sort((a, b) => b.avg - a.avg);
}
