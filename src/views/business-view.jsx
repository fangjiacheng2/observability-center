import React, { useMemo, useState } from 'react';
import { agentLabel, listSeparator, taskTypeLabel, t, useLocale, workflowTitle } from '../i18n';
import { fmtAgo, fmtClockMs, fmtMs, fmtTime } from '../lib/format';
import { BizKpi, StatusPill } from '../ui/common';
import { AgentTopologyGraph } from '../ui/topology';
import { businessMetrics, isStreamingEventSpan, spanAgentName } from '../services/trace-metrics';

/* ────────────────────────── helpers ────────────────────────── */

function DimBlock({ name, note, children }) {
    return (
        <div className="obs-dimblock">
            <div className="obs-dimblock-head">
                <span className="obs-dimblock-name">{name}</span>
                {note && <span className="obs-dimblock-note">{note}</span>}
            </div>
            {children}
        </div>
    );
}

function Panel({ title, note, children }) {
    const isElement = note && typeof note === 'object' && note.$$typeof;
    return (
        <div className="obs-panel">
            <div className="obs-panel-title">
                <h3>{title}</h3>
                {note && (isElement
                    ? <>{note}</>
                    : <span className="obs-panel-note" style={{ margin: 0 }}>{note}</span>)}
            </div>
            {children}
        </div>
    );
}

function msBar(ratio, err) {
    return (
        <span className="obs-biz-step-track">
            <i className={err ? 'err' : ''} style={{ width: `${(ratio * 100).toFixed(0)}%` }} />
        </span>
    );
}

function tokBar(inTok, outTok, maxTotal, err) {
    const tot = inTok + outTok;
    if (!tot) return <span className="obs-bar-track" />;
    return (
        <span className={`obs-bar-track ${err ? 'obs-bar-err' : ''}`}>
            <span className="obs-bar obs-bar-in" style={{ width: `${maxTotal ? (inTok / maxTotal * 100).toFixed(1) : 0}%` }} />
            <span className="obs-bar obs-bar-out" style={{ width: `${maxTotal ? (outTok / maxTotal * 100).toFixed(1) : 0}%` }} />
        </span>
    );
}

function StepRow({ s, idx, bar, right }) {
    return (
        <div className="obs-biz-step">
            <span className="obs-biz-step-idx">{idx + 1}</span>
            <div style={{ minWidth: 0 }}>
                <div className="obs-biz-step-name">{s.name}</div>
                <div className="obs-biz-step-owner">{(s.owner || s.agent || '') + ' · T+' + fmtMs(s.startOffsetMs || s.offset || 0)}</div>
            </div>
            {bar}
            <span className="obs-biz-step-auto"><AutoBadge automated={s.automated} /></span>
            <div className="obs-biz-step-dur">{right}</div>
        </div>
    );
}

/** 单 Agent / 多 Agent 徽章（步骤的 collaboration，见 trace-metrics.js）。 */
function CollabBadge({ collaboration }) {
    const key = collaboration === 'multi' ? 'bv.collab.multi' : collaboration === 'single' ? 'bv.collab.single' : 'common.auto.unreported';
    return <span className={`obs-pill obs-pill-sm ${collaboration === 'multi' ? 'obs-pill-info' : 'obs-pill-neutral'}`}>{t(key)}</span>;
}

/** 自动化徽章（workflow.step.automated / substep.automated 属性），样式与执行列表的自动化列一致：标记为转人工时显示转人工，其余显示全自动。 */
function AutoBadge({ automated }) {
    const manual = automated === false;
    return <span className={`obs-pill ${manual ? 'obs-pill-warn' : 'obs-pill-ok'}`}>{t(manual ? 'common.auto.stepManual' : 'common.auto.full')}</span>;
}

function fmtInt(n) { return Math.round(n).toLocaleString('zh-CN'); }

/** token 数量：没有上报时显示 —，和上报的 0 区分开。 */
function fmtTokens(reported, value) {
    return reported ? fmtInt(value) : '—';
}

/** token 按提供方 / 模型汇总，来自 A2A 协议 Span 上的 gen_ai.provider.name 与 gen_ai.response.model。 */
function tokensByProviderModel(tokens) {
    const by = {};
    for (const tk of tokens) {
        const k = `${tk.provider || '—'} / ${tk.model || '—'}`;
        if (!by[k]) by[k] = { k, in: 0, out: 0 };
        if (tk.tokenType === 'input') by[k].in += tk.tokens;
        else if (tk.tokenType === 'output') by[k].out += tk.tokens;
    }
    return Object.values(by);
}

/* ────────────────────────── Workflow Tab ────────────────────────── */

function SortSeg({ mode, onChange }) {
    const opts = [['time', 'bv.sort.byTime'], ['desc', 'bv.sort.desc'], ['asc', 'bv.sort.asc']];
    return (
        <div className="obs-subtabs">
            {opts.map(([k, key]) => (
                <button key={k} className={`obs-subtab ${mode === k ? 'obs-subtab-active' : ''}`} onClick={() => onChange(k)}>{t(key)}</button>
            ))}
        </div>
    );
}

function SortableTable({ columns, rows, emptyText, rowAttrs }) {
    const [sort, setSort] = useState(null);
    const sorted = sort ? [...rows].sort((a, b) => {
        const va = columns[sort.col].value(a), vb = columns[sort.col].value(b);
        const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
        return sort.dir === 'asc' ? c : -c;
    }) : rows;
    return (
        <table className="obs-biz-table">
            <thead><tr>
                {columns.map((c, i) => {
                    const on = sort && sort.col === i;
                    return (
                        <th key={i} className={`${c.num ? 'num ' : ''}sortable${on ? ' active' : ''}`}
                            onClick={() => setSort(on ? { col: i, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { col: i, dir: c.num ? 'desc' : 'asc' })}>
                            {c.label}{on ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : <span className="sort-hint">⇅</span>}
                        </th>
                    );
                })}
            </tr></thead>
            <tbody>
                {sorted.length > 0 ? sorted.map((r, i) => (
                    <tr key={i} {...(rowAttrs ? rowAttrs(r) : {})}>
                        {columns.map((c) => <td key={c.label} className={c.num ? 'num' : ''}>{c.render(r)}</td>)}
                    </tr>
                )) : <tr><td colSpan={columns.length} className="obs-sig-none">{emptyText || t('bv.noData')}</td></tr>}
            </tbody>
        </table>
    );
}

function sortSteps(arr, value, mode) {
    const order = new Map(arr.map((s, i) => [s, i]));
    return [...arr].sort((a, b) => mode === 'desc' ? value(b) - value(a) : mode === 'asc' ? value(a) - value(b) : order.get(a) - order.get(b));
}

function WorkflowTab({ biz }) {
    const [msSort, setMsSort] = useState('time');
    const [tokSort, setTokSort] = useState('time');
    // 步骤取自 Trace 里根工作流下实际执行的步骤 Span；每个步骤的 token 是该步骤之下按规则统计的用量
    const steps = biz.steps;
    const n = steps.length;
    const failed = steps.filter((s) => s.status === 'error').length;
    const stepTokens = (s) => s.tokens.input + s.tokens.output;
    const tokIn = biz.tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
    const tokOut = biz.tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);
    const tokAll = tokIn + tokOut;
    const maxMs = Math.max(...steps.map((s) => s.durationMs), 1);
    const maxTok = Math.max(...steps.map(stepTokens), 1);

    const msSorted = sortSteps(steps, (s) => s.durationMs, msSort);
    const tokSorted = sortSteps(steps, stepTokens, tokSort);
    const singleAgent = steps.filter((s) => s.collaboration === 'single').length;
    const unreported = steps.filter((s) => s.collaboration === 'unknown').length;
    const multiAgent = steps.length - singleAgent - unreported;

    return (
        <DimBlock name={t('bv.wf.title')} note={t('bv.wf.note')}>
            <div className="obs-biz-kpis">
                <BizKpi label={t('bv.wf.steps')} value={n} />
                <BizKpi label={t('bv.wf.failedSteps')} value={failed} cls={failed ? 'err' : 'ok'} />
                <BizKpi label={t('bv.wf.slowestStep')} value={fmtMs(maxMs)} />
                <BizKpi label={t('bv.wf.stepTokens')} value={fmtTokens(biz.tokenHolders.length > 0, tokAll)} sub={biz.tokenHolders.length ? t('bv.kpi.tokenSub', { input: fmtInt(tokIn), output: fmtInt(tokOut) }) : ''} />
                <BizKpi label={t('bv.wf.stepSuccessRate')} value={n ? `${Math.round(((n - failed) / n) * 100)}%` : '—'} cls={failed ? 'err' : 'ok'} sub={n ? `${n - failed}/${n}` : ''} />
                <BizKpi label={t('bv.wf.singleAgentSteps')} value={singleAgent} sub={unreported ? t('bv.wf.collabUnreported', { n: unreported }) : ''} />
                <BizKpi label={t('bv.wf.multiAgentSteps')} value={multiAgent} cls={multiAgent ? 'info' : ''} />
            </div>
            <div className="obs-biz-grid">
                <Panel title={t('bv.wf.stepDuration')} note={<SortSeg mode={msSort} onChange={setMsSort} />}>
                    <div className="obs-biz-steps">
                        {msSorted.map((s) => {
                            const i = steps.indexOf(s);
                            return (
                                <StepRow key={i} s={s} idx={i} bar={msBar(s.durationMs / maxMs, s.status === 'error')}
                                    right={<>{fmtMs(s.durationMs)} <StatusPill status={s.status} /></>} />
                            );
                        })}
                    </div>
                </Panel>
                <Panel title={t('bv.wf.stepTokenPanel')} note={<SortSeg mode={tokSort} onChange={setTokSort} />}>
                    <div className="obs-biz-steps">
                        {tokSorted.map((s) => {
                            const i = steps.indexOf(s);
                            const tok = stepTokens(s);
                            const sIn = s.tokens.input;
                            const sOut = s.tokens.output;
                            return (
                                <StepRow key={i} s={s} idx={i} bar={tokBar(sIn, sOut, maxTok, s.status === 'error')}
                                    right={s.tokensReported ? (
                                        <><b>{fmtInt(tok)}</b> <span className="obs-list-hint">{`(${tokAll ? Math.round(tok / tokAll * 100) : 0}%)`}</span><div className="obs-cell-sub">{t('bv.inOut', { in: fmtInt(sIn), out: fmtInt(sOut) })}</div></>
                                    ) : '—'} />
                            );
                        })}
                    </div>
                </Panel>
            </div>
            <Panel title={t('bv.wf.collabPanel')} note={t('bv.wf.collabNote')}>
                <SortableTable
                    columns={[
                        { label: t('bv.wf.collabStep'), value: (r) => r.name, render: (r) => <span className="obs-cell-main">{r.name}</span> },
                        { label: t('bv.wf.collabMode'), value: (r) => r.collaboration, render: (r) => <CollabBadge collaboration={r.collaboration} /> },
                        { label: t('bv.wf.collabOwner'), value: (r) => r.owner, render: (r) => <span className="obs-cell-main">{r.owner ? agentLabel(r.owner) : '—'}</span> },
                        { label: t('bv.wf.collabParticipants'), value: (r) => r.agents.length, render: (r) => (r.agents.length > 1 ? (
                            <div className="obs-agent-chips">
                                {r.agents.slice(1).map((name) => <span key={name} className="obs-pill obs-pill-sm obs-pill-info">{agentLabel(name)}</span>)}
                            </div>
                        ) : '—') },
                        { label: t('bv.agent.a2aCalls'), num: true, value: (r) => r.calls, render: (r) => r.calls },
                        { label: t('ov.col.startedAt'), num: true, value: (r) => r.startMs || 0, render: (r) => fmtClockMs(r.startMs) },
                        { label: t('bv.wf.collabEndedAt'), num: true, value: (r) => r.endMs || 0, render: (r) => fmtClockMs(r.endMs) },
                        { label: t('ov.col.duration'), num: true, value: (r) => r.durationMs, render: (r) => fmtMs(r.durationMs) },
                        { label: t('ov.col.token'), num: true, value: stepTokens, render: (r) => (r.tokensReported ? (
                            <>
                                <b>{fmtInt(stepTokens(r))}</b>
                                <div className="obs-cell-sub">{t('bv.inOut', { in: fmtInt(r.tokens.input), out: fmtInt(r.tokens.output) })}</div>
                            </>
                        ) : '—') },
                        { label: t('ov.col.status'), value: (r) => r.status, render: (r) => <StatusPill status={r.status} /> },
                    ]}
                    rows={steps}
                />
            </Panel>
        </DimBlock>
    );
}

/* ────────────────────────── A2A-T Tab ────────────────────────── */

/** 《信号目录》里各类 A2A-T 消息的属性，每类一张表，每条消息（协商为每次协商）一行。 */
const TASK_DIMENSIONS = ['bv.a2at.col.type', 'bv.a2at.col.object', 'bv.a2at.col.status'];
const NEGOTIATION_DIMENSIONS = ['bv.a2at.col.negotiationId', 'bv.a2at.col.negotiationResult'];
const NOTIFICATION_DIMENSIONS = ['bv.a2at.col.topic', 'bv.a2at.col.notificationResult'];
const AUTHORIZATION_DIMENSIONS = ['bv.a2at.col.stage', 'bv.a2at.col.policyOperation', 'bv.a2at.col.authorizationResult'];

/** 属性在消息上的原值：应用写入终态时取终态，没有写入时为空。 */
const ATTRIBUTE_VALUES = {
    'bv.a2at.col.type': (m) => m.type,
    'bv.a2at.col.object': (m) => m.object,
    'bv.a2at.col.status': (m) => m.result,
    'bv.a2at.col.topic': (m) => m.topic,
    'bv.a2at.col.notificationResult': (m) => m.result,
    'bv.a2at.col.stage': (m) => m.stage,
    'bv.a2at.col.policyOperation': (m) => m.authorizationOperation,
    'bv.a2at.col.authorizationResult': (m) => m.result,
};

/** 应用没有写入终态时，按 Span 状态得出的结果。 */
const ATTRIBUTE_FALLBACKS = {
    'bv.a2at.col.status': (m) => (m.failed ? 'failed' : 'completed'),
    'bv.a2at.col.notificationResult': (m) => (m.failed ? 'failed' : 'sent'),
    'bv.a2at.col.authorizationResult': (m) => (m.failed ? 'denied' : 'allowed'),
};

function attributeCells(message, dimensions) {
    return dimensions.map((labelKey) => {
        const value = ATTRIBUTE_VALUES[labelKey](message) || '';
        const fallback = ATTRIBUTE_FALLBACKS[labelKey];
        return { value, fallback: !value && fallback ? fallback(message) : '' };
    });
}

/** 内容可能很长的属性列：最多显示两行，其余用省略号代替，完整内容在鼠标悬停时显示。 */
const CLAMPED_ATTRIBUTES = new Set(['bv.a2at.col.object']);

/** 一次调用的请求方、响应方、请求和响应的时刻、耗时和 token；A2A-T 指标和协议调用的表格共用这几列。 */
function callColumns() {
    return [
        { label: t('bv.a2at.col.requester'), value: (r) => r.requesterService, render: (r) => r.requesterService || '—' },
        { label: t('bv.a2at.col.responder'), value: (r) => r.responderService, render: (r) => r.responderService || '—' },
        { label: t('bv.a2at.col.requestedAt'), num: true, value: (r) => r.requestedAt || 0, render: (r) => fmtClockMs(r.requestedAt) },
        { label: t('bv.a2at.col.respondedAt'), num: true, value: (r) => r.respondedAt || 0, render: (r) => fmtClockMs(r.respondedAt) },
        { label: t('bv.a2at.col.duration'), num: true, value: (r) => r.durationMs, render: (r) => fmtMs(r.durationMs) },
        { label: 'token', num: true, value: (r) => r.tokens, render: (r) => fmtTokens(r.tokensReported, r.tokens) },
    ];
}

/** 一次调用的明细行里，与协议操作和扩展无关的那些值。 */
function callFields(call) {
    return {
        durationMs: call.durationMs, tokens: call.inTok + call.outTok, tokensReported: call.tokensReported,
        requesterService: call.requesterService, responderService: call.responderService, requestedAt: call.requestedAt, respondedAt: call.respondedAt,
    };
}

/** 属性列在前，之后是 stats 里的轮数列，最后是一次调用的请求、响应、耗时和 token。 */
function metricColumns(dimensions, stats = []) {
    const attributeCell = (cell, labelKey) => {
        if (!cell.value) return cell.fallback ? <span className="obs-cell-sub">{cell.fallback}</span> : '—';
        return CLAMPED_ATTRIBUTES.has(labelKey) ? <span className="obs-cell-clamp" title={cell.value}>{cell.value}</span> : cell.value;
    };
    return [
        ...dimensions.map((labelKey, i) => ({
            label: t(labelKey),
            value: (r) => r.cells[i].value || r.cells[i].fallback,
            render: (r) => attributeCell(r.cells[i], labelKey),
        })),
        ...(stats.includes('rounds') ? [{ label: t('bv.a2at.col.negotiationRounds'), num: true, value: (r) => r.rounds, render: (r) => r.rounds || '—' }] : []),
        ...callColumns(),
    ];
}

/** 每条消息一行，带上它的耗时和 token。 */
function messageRows(items, dimensions) {
    return items.map((m) => ({ cells: attributeCells(m, dimensions), ...callFields(m) }));
}

function A2ATTab({ task, biz }) {
    const spans = task.trace?.spans || [];
    // A2A-T 消息取自 Trace 里按规则计入的 A2A 协议 Span（接收方一侧），成败按 Span 上的终态属性或 Span 状态判定；
    // 协商按 negotiation.id 去重，轮数见 biz.negotiations
    const messages = biz.messages;
    const of = (extension) => messages.filter((m) => m.extension === extension);

    // titleKey / failLabelKey / rateLabelKey 是文案键，渲染时再翻译；
    // 判断类别一律用 key，不能依赖标题文案（标题会随语言变化）
    const groups = [
        { key: 'task', titleKey: 'bv.a2at.group.task', items: of('task-t').map((m) => ({ status: m.failed ? 'failed' : 'completed', type: m.type, inTok: m.inTok, outTok: m.outTok, tokensReported: m.tokensReported })), fail: (i) => i.status !== 'completed', failLabelKey: 'bv.a2at.failLabel.task', rateLabelKey: 'bv.a2at.rateLabel.task', dim: 'type', dimLabel: 'task.type' },
        { key: 'negotiation', titleKey: 'bv.a2at.group.negotiation', items: biz.negotiations.map((n) => ({ result: n.result, rounds: n.rounds, inTok: n.inTok, outTok: n.outTok, tokensReported: n.tokensReported })), fail: (i) => i.result === 'rejected' || i.result === 'failed', pending: (i) => i.result === 'in-progress', failLabelKey: 'bv.a2at.failLabel.negotiation', rateLabelKey: 'bv.a2at.rateLabel.negotiation', dim: 'result', dimLabel: 'negotiation.result' },
        { key: 'notification', titleKey: 'bv.a2at.group.notification', items: of('notification-t').map((m) => ({ result: m.failed ? 'failed' : 'sent', topic: m.topic, inTok: m.inTok, outTok: m.outTok, tokensReported: m.tokensReported })), fail: (i) => i.result !== 'sent', failLabelKey: 'bv.a2at.failLabel.notification', rateLabelKey: 'bv.a2at.rateLabel.notification', dim: 'topic', dimLabel: 'notification.topic' },
        { key: 'authorization', titleKey: 'bv.a2at.group.authorization', items: of('authorization-t').map((m) => ({ result: m.failed ? 'denied' : 'allowed', op: m.authorizationOperation, inTok: m.inTok, outTok: m.outTok, tokensReported: m.tokensReported })), fail: (i) => i.result !== 'allowed', failLabelKey: 'bv.a2at.failLabel.authorization', rateLabelKey: 'bv.a2at.rateLabel.authorization', dim: 'op', dimLabel: 'authorization.policy.operation.type' },
    ];
    // 消息数和消息成功率按消息条数计算，与页头一致；协商数是另一个指标，按 negotiation.id 去重。
    // 成功率只统计已有结果的协商：仍在进行中的协商，它的消息不计入分母
    const extensions = [...new Set(messages.map((m) => m.extension))];
    const failedMessages = messages.filter((m) => m.failed).length;
    const pendingNegotiationIds = new Set(biz.negotiations.filter((n) => n.result === 'in-progress').map((n) => n.id));
    const pendingMessages = of('negotiation-t').filter((m) => pendingNegotiationIds.has(m.negotiationId || `span-${messages.indexOf(m)}`)).length;
    const settledMessages = messages.length - pendingMessages;
    const rounds = biz.negotiations.reduce((a, n) => a + n.rounds, 0);
    // 协商表每行一次协商：ID 和结果是应用写入的原值；没有写入 ID 或结果时显示为 —，只有消息出错而应用没有写入结果时显示浅色的 failed；
    // 耗时和 token 是这次协商各条消息的合计，请求方和响应方是各条消息所在服务的去重列表
    const negotiationMessages = of('negotiation-t');
    const negotiationRows = biz.negotiations.map((n) => ({
        cells: [{ value: n.reported ? n.id : '', fallback: '' }, { value: n.reportedResult, fallback: n.result === 'failed' ? 'failed' : '' }],
        rounds: n.rounds,
        durationMs: negotiationMessages.filter((m) => m.negotiationId && m.negotiationId === n.id).reduce((a, m) => a + m.durationMs, 0),
        tokens: n.inTok + n.outTok,
        tokensReported: n.tokensReported,
        requester: n.requesters.join(listSeparator()),
        responder: n.responders.join(listSeparator()),
        requesterService: n.requesterServices.join(listSeparator()),
        responderService: n.responderServices.join(listSeparator()),
        requestedAt: n.requestedAt,
        respondedAt: n.respondedAt,
    }));

    // 协议调用：A2A 协议 Span 中按规则计入的那些，不含流式 / 订阅调用的 -event、-end 子 Span
    const calls = biz.calls;
    const serverSpans = calls;
    // 流式事件：SERVER 一侧的流式事件 Span（名称以 -event 结尾或带有流式事件属性）
    const streamEventSpans = spans.filter((s) => s.kind === 'SERVER' && isStreamingEventSpan(s));
    const streamParent = spans.find((s) => s.operationName === 'SendStreamingMessage' && s.kind === 'CLIENT')
        || spans.find((s) => s.operationName === 'SendStreamingMessage');
    const streamEvents = streamEventSpans.slice().sort((a, b) => a.startOffsetMs - b.startOffsetMs);
    const firstStreamEvent = streamEvents[0];
    const streamFirstLatency = (streamParent && firstStreamEvent) ? firstStreamEvent.startOffsetMs - streamParent.startOffsetMs : null;
    const pushSpans = spans.filter((s) => s.operationName === 'SendPushNotification');
    const pushFailed = pushSpans.filter((s) => s.status === 'error').length;
    const callErrs = serverSpans.filter((s) => s.status === 'error').length;
    const tokens = biz.tokens;
    const tokIn = tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
    const tokOut = tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);

    return (
        <>
        <DimBlock name={t('bv.a2at.title')} note={t('bv.a2at.note')}>
            <div className="obs-biz-kpis">
                <BizKpi label={t('bv.a2at.messages')} value={messages.length} sub={extensions.map((ext) => `${ext} ${of(ext).length}`).join(' · ')} />
                <BizKpi label={t('bv.a2at.messageSuccessRate')} value={settledMessages ? `${Math.round(((settledMessages - failedMessages) / settledMessages) * 100)}%` : '—'} cls={failedMessages ? 'err' : 'ok'} sub={settledMessages ? `${settledMessages - failedMessages}/${settledMessages}` : ''} />
                <BizKpi label={t('bv.a2at.negotiationRounds')} value={rounds} />
                <BizKpi label={t('bv.a2at.messageTokens')} value={fmtTokens(messages.some((m) => m.tokensReported), tokIn + tokOut)} sub={messages.some((m) => m.tokensReported) ? t('bv.a2at.messageTokensSub', { input: fmtInt(tokIn), output: fmtInt(tokOut) }) : ''} />
            </div>
            {/* 四类 A2A-T 扩展：数量作为卡片数值，成功率、失败数、token（协商另加平均轮数）作为数值下方的一行小字；
                失败数只显示数量本身，为 0 时是绿色，不为 0 时是红色 */}
            <div className="obs-biz-kpis">
                {groups.map((g) => {
                    const gn = g.items.length;
                    const gf = g.items.filter(g.fail).length;
                    const done = gn - g.items.filter(g.pending || (() => false)).length;
                    const tok = g.items.reduce((s, i) => s + (i.inTok || 0) + (i.outTok || 0), 0);
                    const negotiationMessages = g.key === 'negotiation' ? of('negotiation-t').length : 0;
                    const tail = [
                        `${t('bv.a2at.tokenUsage')} ${fmtTokens(g.items.some((i) => i.tokensReported), tok)}`,
                        ...(g.key === 'negotiation' ? [`${t('bv.a2at.avgRounds')} ${gn ? (rounds / gn).toFixed(1) : '—'}`] : []),
                        ...(g.key === 'negotiation' && negotiationMessages !== gn ? [t('bv.a2at.messageCount', { n: negotiationMessages })] : []),
                    ].join(' · ');
                    return (
                        <BizKpi
                            key={g.key}
                            label={t(g.titleKey)}
                            value={gn}
                            sub={(
                                <span>
                                    {`${t(g.rateLabelKey)} ${done ? `${Math.round(((done - gf) / done) * 100)}%` : '—'} · ${t(g.failLabelKey)} `}
                                    <b style={{ color: gf ? '#dc2626' : '#16a34a' }}>{gf}</b>
                                    {` · ${tail}`}
                                </span>
                            )}
                        />
                    );
                })}
            </div>
            <Panel title={t('bv.a2at.metrics')} note={t('bv.a2at.metricsNote')}>
                <div className="obs-biz-grid-2">
                    {[
                        { group: t('bv.a2at.group.task'), metrics: 'task.count · task.duration', rows: messageRows(of('task-t'), TASK_DIMENSIONS), columns: metricColumns(TASK_DIMENSIONS) },
                        { group: t('bv.a2at.group.negotiation'), metrics: 'negotiation.count · negotiation.rounds', rows: negotiationRows, columns: metricColumns(NEGOTIATION_DIMENSIONS, ['rounds']) },
                        { group: t('bv.a2at.group.notification'), metrics: 'notification.count', rows: messageRows(of('notification-t'), NOTIFICATION_DIMENSIONS), columns: metricColumns(NOTIFICATION_DIMENSIONS) },
                        { group: t('bv.a2at.group.authorization'), metrics: 'authorization.count · authorization.duration', rows: messageRows(of('authorization-t'), AUTHORIZATION_DIMENSIONS), columns: metricColumns(AUTHORIZATION_DIMENSIONS) },
                    ].map((section) => (
                        <div key={section.group} className="obs-biz-subcard">
                            <div className="obs-section-title">{t('bv.a2at.metricsSection', { group: section.group, metrics: section.metrics })}</div>
                            <div className="obs-table-scroll">
                                <SortableTable columns={section.columns} rows={section.rows} />
                            </div>
                        </div>
                    ))}
                </div>
            </Panel>
        </DimBlock>

        <DimBlock name={t('bv.proto.title')} note={t('bv.proto.note')}>
            <div className="obs-biz-kpis">
                <BizKpi label={t('bv.proto.calls')} value={serverSpans.length} sub={t('bv.proto.callsSub', { n: serverSpans.filter((s) => s.tags?.['gen_ai.agent.a2at.extension.name']).length })} />
                <BizKpi label={t('bv.proto.errorRate')} value={serverSpans.length ? `${(callErrs / serverSpans.length * 100).toFixed(1)}%` : '—'} cls={callErrs ? 'err' : 'ok'} sub={serverSpans.length ? t('bv.proto.errorRateSub', { errors: callErrs, total: serverSpans.length }) : ''} />
                <BizKpi label={t('bv.proto.streamingEvents')} value={streamEventSpans.length} />
                <BizKpi label={t('bv.proto.firstEventLatency')} value={streamFirstLatency != null ? fmtMs(streamFirstLatency) : '—'} sub={streamFirstLatency != null ? t('bv.proto.firstEventLatencySub') : t('bv.proto.noStreaming')} />
                <BizKpi label={t('bv.proto.pushNotifications')} value={pushSpans.length} sub={pushFailed ? t('bv.proto.pushFailedSub', { n: pushFailed }) : ''} />
                <BizKpi label={t('bv.proto.callTokens')} value={fmtTokens(biz.tokenHolders.length > 0, tokIn + tokOut)} sub={biz.tokenHolders.length ? t('bv.kpi.tokenSub', { input: fmtInt(tokIn), output: fmtInt(tokOut) }) : ''} />
            </div>
            <Panel title={t('bv.proto.messageDetails')}>
                <div className="obs-table-scroll">
                <SortableTable
                    columns={[
                        { label: t('bv.proto.operation'), value: (r) => r.operation, render: (r) => <span className="obs-prom-mono">{r.operation}</span> },
                        { label: t('bv.a2at.col.extension'), value: (r) => r.extension, render: (r) => <span className="obs-prom-mono">{r.extension}</span> },
                        { label: t('ov.col.status'), value: (r) => r.inError, render: (r) => <StatusPill status={r.inError ? 'error' : 'ok'} /> },
                        ...callColumns(),
                    ]}
                    // 只列带 A2A-T 扩展的调用，不带扩展的协议调用不在这张表里
                    rows={biz.messages.map((call) => ({ operation: call.operation, extension: call.extension, inError: call.inError, ...callFields(call) }))}
                    emptyText={t('bv.noData')}
                />
                </div>
            </Panel>
            <Panel title={t('bv.proto.tokensByModel')}>
                <SortableTable columns={[
                    { label: 'provider / model', value: (r) => r.k, render: (r) => <span className="obs-prom-mono">{r.k}</span> },
                    { label: t('common.input'), num: true, value: (r) => r.in, render: (r) => fmtInt(r.in) },
                    { label: t('common.output'), num: true, value: (r) => r.out, render: (r) => fmtInt(r.out) },
                    { label: t('common.total'), num: true, value: (r) => r.in + r.out, render: (r) => fmtInt(r.in + r.out) },
                ]} rows={tokensByProviderModel(tokens)} emptyText={t('bv.proto.noTokenData')} />
            </Panel>
        </DimBlock>
        </>
    );
}

/* ────────────────────────── Agent Tab ────────────────────────── */

function AgentTab({ biz, task }) {
    const [selectedAgent, setSelectedAgent] = useState(null);

    // 参与 Agent、子步骤、负责的步骤、token 和 A2A 调用都取自 Trace（统计规则见 trace-metrics.js）。
    // Agent 以 gen_ai.agent.name / workflow.step.owner_agent 识别，不再把 Span 所属的服务名当作 Agent。
    // 表格的行与页头的“参与 Agent 数”一致，只列有名字的 Agent；没有写名字的步骤、子步骤、调用和 token 不归到任何一行，
    // 数量记在 unattributed 里，指标卡片仍显示整次执行的合计
    const agentMap = {};
    const tokenAgents = new Set(biz.tokenHolders.map((holder) => holder.agent));
    const agentOf = (name) => agentMap[name] || (agentMap[name] = { name, substeps: [], owned: 0, ownedFailed: 0, inTok: 0, outTok: 0, calls: [], _tokens: [], tokensReported: tokenAgents.has(name) });
    for (const name of biz.agents) agentOf(name);
    const unattributed = { steps: 0, substeps: 0, calls: 0, tokens: 0 };
    for (const s of biz.substeps) {
        if (s.agent) agentOf(s.agent).substeps.push(s);
        else unattributed.substeps += 1;
    }
    for (const tk of biz.tokens) {
        if (!tk.agent) {
            unattributed.tokens += tk.tokens;
            continue;
        }
        const a = agentOf(tk.agent);
        if (tk.tokenType === 'input') a.inTok += tk.tokens;
        else if (tk.tokenType === 'output') a.outTok += tk.tokens;
        a._tokens.push(tk);
    }
    // 负责的步骤按负责人统计该次执行的全部步骤 Span，包含被委派的子工作流里的步骤
    for (const entry of biz.ownedSteps) {
        if (!entry.owner) {
            unattributed.steps += entry.owned;
            continue;
        }
        const a = agentOf(entry.owner);
        a.owned += entry.owned;
        a.ownedFailed += entry.failed;
    }
    for (const s of biz.calls) {
        const name = spanAgentName(s);
        if (name) agentOf(name).calls.push(s);
        else unattributed.calls += 1;
    }
    const agents = Object.values(agentMap);
    const unattributedNote = [
        unattributed.steps ? t('bv.agent.unattributedSteps', { n: unattributed.steps }) : '',
        unattributed.substeps ? t('bv.agent.unattributedSubsteps', { n: unattributed.substeps }) : '',
        unattributed.calls ? t('bv.agent.unattributedCalls', { n: unattributed.calls }) : '',
    ].filter(Boolean).join(' · ');
    const maxTotal = Math.max(...agents.map((a) => a.substeps.reduce((s, x) => s + x.durationMs, 0)), 1);
    const activeAgent = agents.find((a) => a.name === selectedAgent) || agents[0];

    return (
        <>
        <div className="obs-dimblock-head">
            <span className="obs-dimblock-name">{t('bv.agent.allTitle')}</span>
            <span className="obs-dimblock-note">{t('bv.agent.allNote', { n: agents.length })}</span>
        </div>
        <Panel title={t('rs.topo.title')} note={t('bv.topo.note')}>
            <AgentTopologyGraph biz={biz} spans={task.trace?.spans || []} />
        </Panel>
        <div className="obs-biz-kpis obs-biz-kpis-below-panel">
            <BizKpi label={t('bv.agent.participating')} value={agents.length} sub={unattributedNote ? t('bv.agent.unattributed', { parts: unattributedNote }) : ''} />
            <BizKpi label={t('bv.agent.substepsTotal')} value={biz.substeps.length} />
            <BizKpi label={t('bv.agent.failedSubstepsTotal')} value={biz.substeps.filter((s) => s.status === 'error').length} />
            <BizKpi label={t('bv.agent.ownedStepsTotal')} value={biz.ownedSteps.reduce((a, entry) => a + entry.owned, 0)} />
            <BizKpi label={t('bv.agent.a2aCallsTotal')} value={biz.calls.length} />
            <BizKpi label={t('bv.agent.tokensTotal')} value={fmtTokens(biz.tokenHolders.length > 0, biz.tokens.reduce((a, tk) => a + tk.tokens, 0))} sub={unattributed.tokens ? t('bv.agent.unattributedTokens', { n: fmtInt(unattributed.tokens) }) : ''} />
        </div>
        <Panel title={t('bv.agent.allPanel')} note={t('bv.agent.clickRowHint')}>
            <SortableTable
                columns={[
                    { label: 'Agent', value: (r) => r.a.name, render: (r) => <div className="obs-cell-main">{agentLabel(r.a.name)}</div> },
                    { label: t('bv.agent.substeps'), num: true, value: (r) => r.sub, render: (r) => r.sub },
                    { label: t('bv.agent.failedSubsteps'), num: true, value: (r) => r.fail, render: (r) => r.fail },
                    { label: t('bv.agent.substepSuccessRate'), num: true, value: (r) => r.sub ? (r.sub - r.fail) / r.sub : 0, render: (r) => <span style={{ color: r.sub ? (r.fail ? '#dc2626' : '#16a34a') : '' }}>{r.sub ? Math.round(((r.sub - r.fail) / r.sub) * 100) : '—'}%</span> },
                    { label: t('bv.agent.substepDurationTotal'), num: true, value: (r) => r.total, render: (r) => <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: '160px' }}><span className="obs-bar-track"><span className={`obs-bar ${r.fail ? 'obs-bar-err' : ''} obs-bar-in`} style={{ width: `${(r.total / maxTotal * 100).toFixed(0)}%`, background: r.fail ? '#dc2626' : '#2563eb' }} /></span><span className="obs-list-hint" style={{ whiteSpace: 'nowrap' }}>{fmtMs(r.total)}</span></div> },
                    { label: t('bv.agent.ownedSteps'), num: true, value: (r) => r.a.owned, render: (r) => `${r.a.owned}${r.a.ownedFailed ? ` <span className="obs-pill obs-pill-err">${t('common.nFailed', { n: r.a.ownedFailed })}</span>` : ''}` },
                    { label: t('bv.agent.a2aCalls'), num: true, value: (r) => r.a.calls.length, render: (r) => r.a.calls.length },
                    { label: 'token', num: true, value: (r) => r.a.inTok + r.a.outTok, render: (r) => fmtTokens(r.a.tokensReported, r.a.inTok + r.a.outTok) },
                ]}
                rows={agents.map((a) => {
                    const sub = a.substeps.length;
                    const fail = a.substeps.filter((s) => s.status === 'error').length;
                    const total = a.substeps.reduce((s, x) => s + x.durationMs, 0);
                    return { a, sub, fail, total };
                })}
                rowAttrs={(r) => ({ className: `selectable ${activeAgent?.name === r.a.name ? 'selected' : ''}`, onClick: () => setSelectedAgent(r.a.name) })}
            />
        </Panel>

        {activeAgent && <AgentDetail agent={activeAgent} />}
        </>
    );
}

function AgentDetail({ agent }) {
    const [msSort, setMsSort] = useState('time');
    const [tokSort, setTokSort] = useState('time');
    const sub = agent.substeps.length;
    const fail = agent.substeps.filter((s) => s.status === 'error').length;
    const maxMs = Math.max(...agent.substeps.map((s) => s.durationMs), 1);
    const tokAll = agent.inTok + agent.outTok;
    // 每个子步骤的 token 是该子步骤 Span 之下按规则统计的用量
    const substepTokens = (s) => s.tokens.input + s.tokens.output;
    const maxTok = Math.max(...agent.substeps.map(substepTokens), 1);

    // 该 Agent 的 A2A 调用：按规则计入的 A2A 协议 Span 里 gen_ai.agent.name 等于该 Agent 的那些
    const byExt = {};
    for (const s of agent.calls) {
        const ext = s.tags?.['gen_ai.agent.a2at.extension.name'];
        if (!ext) continue;
        const op = s.tags?.['gen_ai.agent.a2a.operation.name'] || s.operationName || '(unknown)';
        const key = `${ext} / ${op}`;
        if (!byExt[key]) byExt[key] = { n: 0, err: 0 };
        byExt[key].n++;
        if (s.status === 'error') byExt[key].err++;
    }

    const msSorted = sortSteps(agent.substeps, (s) => s.durationMs, msSort);
    const tokSorted = sortSteps(agent.substeps, substepTokens, tokSort);

    return (
        <DimBlock name={t('bv.agent.detailTitle', { name: agentLabel(agent.name) })} note={t('bv.agent.detailNote', { sub, fail })}>
            <div className="obs-biz-kpis">
                <BizKpi label={t('bv.agent.substeps')} value={sub} />
                <BizKpi label={t('bv.agent.substepSuccessRate')} value={sub ? `${Math.round(((sub - fail) / sub) * 100)}%` : '—'} cls={fail ? 'err' : 'ok'} sub={sub ? `${sub - fail}/${sub}` : ''} />
                <BizKpi label={t('bv.agent.substepTokens')} value={fmtTokens(agent.tokensReported, tokAll)} sub={agent.tokensReported ? t('bv.kpi.tokenSub', { input: fmtInt(agent.inTok), output: fmtInt(agent.outTok) }) : ''} />
                <BizKpi label={t('bv.agent.ownedSteps')} value={agent.ownedFailed ? t('bv.agent.ownedStepsValue', { owned: agent.owned, failed: agent.ownedFailed }) : `${agent.owned}`} />
                <BizKpi label={t('bv.agent.a2aCalls')} value={agent.calls.length} />
            </div>
            <div className="obs-biz-grid">
                <Panel title={t('bv.agent.substepDurationPanel')} note={<SortSeg mode={msSort} onChange={setMsSort} />}>
                    {msSorted.length > 0 ? (
                        <div className="obs-biz-steps">
                            {msSorted.map((s) => {
                                const i = agent.substeps.indexOf(s);
                                return (
                                    <StepRow key={i} s={{ ...s, owner: s.agent, startOffsetMs: s.startOffsetMs }} idx={i}
                                        bar={msBar(s.durationMs / maxMs, s.status === 'error')}
                                        right={<>{fmtMs(s.durationMs)} <StatusPill status={s.status} /></>} />
                                );
                            })}
                        </div>
                    ) : <div className="obs-sig-none">{t('bv.agent.noSubsteps')}</div>}
                </Panel>
                <Panel title={t('bv.agent.substepTokenPanel')} note={<SortSeg mode={tokSort} onChange={setTokSort} />}>
                    {tokSorted.length > 0 ? (
                        <div className="obs-biz-steps">
                            {tokSorted.map((s) => {
                                const i = agent.substeps.indexOf(s);
                                const sTok = substepTokens(s);
                                const sIn = s.tokens.input;
                                const sOut = s.tokens.output;
                                return (
                                    <StepRow key={i} s={{ ...s, owner: s.agent, startOffsetMs: s.startOffsetMs }} idx={i}
                                        bar={tokBar(sIn, sOut, maxTok, s.status === 'error')}
                                        right={s.tokensReported ? (
                                            <><b>{fmtInt(sTok)}</b> <span className="obs-list-hint">{`(${tokAll ? Math.round(sTok / tokAll * 100) : 0}%)`}</span><div className="obs-cell-sub">{t('bv.inOut', { in: fmtInt(sIn), out: fmtInt(sOut) })}</div></>
                                        ) : '—'} />
                                );
                            })}
                        </div>
                    ) : <div className="obs-sig-none">{t('bv.agent.noSubsteps')}</div>}
                </Panel>
            </div>
            <div className="obs-biz-grid">
                <Panel title={t('bv.agent.a2aCallsPanel')} note={t('bv.agent.a2aCallsNote')}>
                    {Object.keys(byExt).length > 0 ? (
                        <table className="obs-biz-table">
                            <thead><tr><th>{t('bv.agent.extOperation')}</th><th className="num">{t('bv.agent.callCount')}</th><th className="num">{t('bv.agent.errorCount')}</th></tr></thead>
                            <tbody>
                                {Object.entries(byExt).map(([k, v]) => (
                                    <tr key={k}><td className="obs-prom-mono">{k}</td><td className="num">{v.n}</td><td className="num">{v.err}</td></tr>
                                ))}
                            </tbody>
                        </table>
                    ) : <div className="obs-sig-none">{t('bv.agent.noA2aCalls')}</div>}
                </Panel>
                <Panel title={t('bv.agent.tokensByModel')}>
                    {agent._tokens.length > 0 ? (
                        <table className="obs-biz-table">
                            <thead><tr><th>{t('bv.agent.model')}</th><th className="num">{t('common.input')}</th><th className="num">{t('common.output')}</th><th className="num">{t('common.total')}</th></tr></thead>
                            <tbody>
                                {tokensByProviderModel(agent._tokens).map((v) => (
                                    <tr key={v.k}><td className="obs-prom-mono">{v.k}</td><td className="num">{fmtInt(v.in)}</td><td className="num">{fmtInt(v.out)}</td><td className="num">{fmtInt(v.in + v.out)}</td></tr>
                                ))}
                            </tbody>
                        </table>
                    ) : <div className="obs-sig-none">{t('bv.agent.noTokens')}</div>}
                </Panel>
            </div>
        </DimBlock>
    );
}

/* ────────────────────────── Main View ────────────────────────── */

export function BusinessObservationView({ task, onBack, loading = false, error = null }) {
    const [tab, setTab] = useState('workflow');
    // 单次执行的业务指标，从该次执行的 Trace 聚合（统计规则见 trace-metrics.js）
    const biz = useMemo(() => businessMetrics(task), [task]);
    const steps = biz.steps;
    const failedSteps = steps.filter((s) => s.status === 'error').length;
    const tokens = biz.tokens;
    const tokenTotal = tokens.reduce((a, tk) => a + tk.tokens, 0);
    const ready = task && !task._summary;
    // 订阅语言变化：门户切换语言时整页重新渲染
    const locale = useLocale();

    const tokIn = tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
    const tokOut = tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);

    const a2atMessages = biz.messages.length;
    const manualSteps = [
        ...steps.filter((s) => s.automated === false),
        ...biz.substeps.filter((s) => s.automated === false),
    ];

    const tabs = [
        ['workflow', 'bv.tab.workflow'],
        ['a2at', 'bv.tab.a2at'],
        ['agents', 'bv.tab.agents'],
    ];
    const typeName = taskTypeLabel(task.taskType);

    return (
        <div className="obs-body">
            <div className="obs-detail-head obs-biz-head">
                <button type="button" className="obs-btn" onClick={onBack}><span>{t('bv.back')}</span></button>
                <span className="obs-task-meta">
                    {t('bv.started', { type: typeName, time: fmtTime(task.startedAt), ago: fmtAgo(task.startedAt, t) })}
                </span>
                <div className="obs-biz-head-tags">
                    <span className="obs-btn obs-task-action obs-task-action-biz obs-biz-head-name">{workflowTitle(task)}</span>
                    <StatusPill status={task.status} />
                    <span className={`obs-pill ${task.automated === false ? 'obs-pill-warn' : 'obs-pill-ok'}`}>
                        {t(task.automated === false ? 'common.auto.manual' : 'common.auto.full')}
                    </span>
                    <span className="obs-type-tag" title={task.taskType}>{typeName}</span>
                    <span className="obs-task-meta">{task.workflowId || task.workflow?.id || '—'}</span>
                </div>
            </div>

            {loading && (
                <div className="obs-panel"><span className="obs-panel-note">{t('bv.loading')}</span></div>
            )}
            {error && (
                <div className="obs-panel obs-detail-state-error">
                    <div className="obs-panel-title"><h3>{t('bv.loadFailed')}</h3></div>
                    <p className="obs-panel-note">{error}</p>
                </div>
            )}

            {!loading && !error && ready && (
            <>
            <div className="obs-biz-kpis">
                <BizKpi label={t('bv.kpi.e2e')} value={fmtMs(task.durationMs)} />
                <BizKpi label={t('bv.kpi.steps')} value={steps.length} />
                <BizKpi label={t('bv.kpi.stepSuccessRate')} value={steps.length ? `${Math.round(((steps.length - failedSteps) / steps.length) * 100)}%` : '—'} cls={failedSteps ? 'err' : 'ok'} sub={steps.length ? `${steps.length - failedSteps}/${steps.length}` : ''} />
                <BizKpi label={t('bv.kpi.manualSteps')} value={manualSteps.length ? t('bv.kpi.manualStepsValue', { n: manualSteps.length }) : t('bv.kpi.manualStepsNone')} cls={manualSteps.length ? 'warn' : ''} sub={manualSteps.length ? manualSteps.map((s) => s.name).join(locale === 'zh' ? '、' : ', ') : t('bv.kpi.manualStepsNoneSub')} />
                <BizKpi label={t('bv.kpi.a2atMessages')} value={a2atMessages} />
                <BizKpi label={t('bv.kpi.agents')} value={biz.agents.length} />
                <BizKpi label={t('bv.kpi.tokenUsage')} value={fmtTokens(biz.tokenHolders.length > 0, tokenTotal)} sub={biz.tokenHolders.length ? t('bv.kpi.tokenSub', { input: fmtInt(tokIn), output: fmtInt(tokOut) }) : ''} />
            </div>

            <div className="obs-dim-tabs">
                {tabs.map(([k, key]) => (
                    <button key={k} className={`obs-dim-tab ${tab === k ? 'obs-dim-tab-active' : ''}`} onClick={() => setTab(k)}>{t(key)}</button>
                ))}
            </div>

            {tab === 'workflow' && <WorkflowTab biz={biz} />}
            {tab === 'a2at' && <A2ATTab task={task} biz={biz} />}
            {tab === 'agents' && <AgentTab biz={biz} task={task} />}
            </>
            )}
        </div>
    );
}
