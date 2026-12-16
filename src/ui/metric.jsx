import React from 'react';
import { DIM_TAB_ORDER } from '../lib/constants';
import { METRIC_GROUPS } from '../metric-catalog.generated';
import { agentStats, fmtMs, fmtValue, shortAttrKey } from '../lib/format';
import { PromHistogram } from './charts';
import { AttrChip, DimensionBlock } from './common';
import { SignalValueList } from './dict';
import { SpecMetricCard } from './finalized-metric-cards';
import { MetricViewsCard, WindowPeriodContext } from './metric-views';
import { agentLabel, dimLabel, dimNote, metricDesc, t } from '../i18n';

export function MetricContent({ dim, task, charts }) {
    const band = Number.isNaN(Date.parse(task.startedAt))
        ? null
        : { from: Date.parse(task.startedAt), to: Date.parse(task.startedAt) + task.durationMs };
    if (dim === 'workflow') {
        const m = task.metrics || {};
        const dur = m.taskDuration || {};
        return (
            <>
                <div className="obs-metric-grid">
                    <div className="obs-chip"><span className="obs-chip-value">{m.taskCount ?? '—'}</span><span className="obs-chip-label">{t('rs.m.taskCount')}</span></div>
                    <div className="obs-chip"><span className="obs-chip-value">{fmtValue(dur.unit, dur.avg, t)}</span><span className="obs-chip-label">{t('rs.m.taskDurationAvg')}</span></div>
                    <div className="obs-chip"><span className="obs-chip-value">{fmtValue(dur.unit, dur.p95, t)}</span><span className="obs-chip-label">{t('rs.m.taskP95')}</span></div>
                    <div className="obs-chip"><span className="obs-chip-value">{task.spanCount}</span><span className="obs-chip-label">{t('rs.m.spanCount')}</span></div>
                </div>
                <div className="obs-attr-row obs-attr-row-note">
                    <span className="obs-attr-row-label">{t('rs.m.taskDimAttrs')}</span>
                    <AttrChip k="extension.name" v="task-t" />
                    <AttrChip k="task.type" v={task.taskType} />
                    <AttrChip k="task.object" v={task.runId} />
                </div>
                {m.promql && (
                    <div className="obs-panel">
                        <div className="obs-panel-title"><span>{t('rs.m.promql')}</span></div>
                        <div className="obs-promql">
                            {m.promql.duration}<br />
                            {m.promql.count}
                        </div>
                    </div>
                )}
                <SignalValueList dim="workflow" task={task} charts={charts} band={band} />
            </>
        );
    }
    if (dim === 'agent') {
        const stats = agentStats(task);
        const total = Math.max(task.durationMs, 1);
        return (
            <>
                <div className="obs-metric-grid">
                    <div className="obs-chip"><span className="obs-chip-value">{stats.length}</span><span className="obs-chip-label">{t('rs.m.participatingAgents')}</span></div>
                    <div className="obs-chip"><span className="obs-chip-value">{stats.filter((e) => e.errors > 0).length}</span><span className="obs-chip-label">{t('rs.m.errorAgents')}</span></div>
                    <div className="obs-chip"><span className="obs-chip-value">{stats.reduce((a, e) => a + e.messages, 0)}</span><span className="obs-chip-label">{t('rs.m.messagesHandled')}</span></div>
                </div>
                <div className="obs-panel">
                    <div className="obs-panel-title">
                        <span>{t('rs.m.agentLoad')}</span>
                        <span className="obs-panel-note">{t('rs.m.totalWindow', { duration: fmtMs(total) })}</span>
                    </div>
                    <table className="obs-ops-table">
                        <thead><tr><th>{t('rs.th.agent')}</th><th>Span</th><th>{t('rs.th.messages')}</th><th>{t('rs.th.totalDuration')}</th><th>{t('rs.th.avgDuration')}</th><th>{t('rs.th.loadShare')}</th><th>{t('rs.th.errors')}</th></tr></thead>
                    <tbody>
                            {stats.map((e) => (
                                <tr key={e.service}>
                                    <td>
                                        <div className="obs-agent-cell">
                                            <span>{agentLabel(e.service)}</span>
                                            <AttrChip k="gen_ai.agent.name" v={e.service} />
                                        </div>
                                    </td>
                                    <td>{e.spans}</td>
                                    <td>{e.messages}</td>
                                    <td>{fmtMs(e.totalMs)}</td>
                                    <td>{fmtMs(e.avgMs)}</td>
                                    <td>
                                        <div className="obs-load">
                                            <div className="obs-load-bar"><span style={{ width: `${e.share}%` }} /></div>
                                            <span className="obs-load-num">{e.share}%</span>
                                        </div>
                                    </td>
                                    <td>{e.errors > 0 ? <span className="obs-pill obs-pill-err">{e.errors}</span> : '—'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <SignalValueList dim="agent" task={task} charts={charts} band={band} />
            </>
        );
    }
    // A2A-T 消息（默认）
    const spans = task.trace?.spans || [];
    const m = task.metrics || {};
    const handled = spans.filter((s) => s.kind === 'SERVER');
    const sent = spans.filter((s) => s.kind === 'CLIENT' && s.operationName === 'SendMessage');
    const streamEvents = spans.filter((s) => s.operationName === 'SendStreamingMessage-event').length;
    const errCount = spans.filter((s) => s.status === 'error').length;
    const handledAvg = handled.length ? Math.round(handled.reduce((a, s) => a + s.durationMs, 0) / handled.length) : 0;
    return (
        <>
            <div className="obs-metric-grid">
                <div className="obs-chip"><span className="obs-chip-value">{handled.length}</span><span className="obs-chip-label">{t('rs.m.handledMessages')}</span></div>
                <div className="obs-chip"><span className="obs-chip-value">{sent.length}</span><span className="obs-chip-label">{t('rs.m.sentMessages')}</span></div>
                <div className="obs-chip"><span className="obs-chip-value">{fmtMs(handledAvg)}</span><span className="obs-chip-label">{t('rs.m.avgMessageDuration')}</span></div>
                <div className="obs-chip"><span className="obs-chip-value">{streamEvents}</span><span className="obs-chip-label">{t('rs.m.streamingEvents')}</span></div>
                <div className="obs-chip"><span className="obs-chip-value">{errCount}</span><span className="obs-chip-label">{t('rs.m.errorSpans')}</span></div>
            </div>
            <div className="obs-panel">
                <div className="obs-panel-title">
                    <span>{t('rs.m.a2aOps')}</span>
                    <span className="obs-panel-note">{t('rs.m.unitSeconds')}</span>
                </div>
                <table className="obs-ops-table">
                    <thead><tr><th>{t('rs.th.operation')}</th><th>{t('rs.th.dimAttrs')}</th><th>{t('rs.th.count')}</th><th>{t('rs.th.avgDuration')}</th></tr></thead>
                    <tbody>
                        {(m.operations || []).map((op) => (
                            <tr key={op.operation}>
                                <td>{op.operation}</td>
                                <td>
                                    <div className="obs-attr-row">
                                        <AttrChip k="operation.name" v={op.operation} />
                                        <AttrChip k="gen_ai.system" v="A2A" />
                                    </div>
                                </td>
                                <td>{op.count}</td>
                                <td>{op.avgDurationS} s</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <SignalValueList dim="message" task={task} charts={charts} band={band} />
        </>
    );
}

/**
 * 单指标卡片：API 模式走通用 SpecMetricCard（指标目录 card spec 驱动，Phase 2 起 18 个
 * 定稿卡片组件退役）；模拟数据模式直取 dataset 图表与本任务采样值。
 */
function MetricCard({ metric, task, usingApi, dataset }) {
    // API 模式：三分类视图（views spec 驱动，docs/指标展示设计.md §4）；无 views 的旧指标兜底原卡片
    if (usingApi) {
        return metric.views ? <MetricViewsCard metric={metric} task={task} /> : <SpecMetricCard metric={metric} task={task} />;
    }
    const hist = dataset?.charts?.histograms?.[metric.name] || null;
    const vals = (task.signals || []).filter((s) => s.metric === metric.name).flatMap((s) => s.samples || []);
    const headline = vals.length ? fmtValue(metric.unit, vals[vals.length - 1].value, t) : null;
    const showHist = metric.type === 'histogram' && hist && hist.buckets.length > 0;
    return (
        <div className="obs-mcard">
            <div className="obs-mcard-head">
                <span className="obs-mcard-name" title={metric.name}>{metric.name}</span>
                <span className="obs-mcard-type" title={t('rs.m.typeTitle')}>{metric.type === 'histogram' ? 'Histogram' : 'Counter'}</span>
            </div>
            {metric.desc && <div className="obs-mcard-desc" title={metricDesc(metric.name) || metric.desc}>{metricDesc(metric.name) || metric.desc}</div>}
            <div className="obs-mcard-body">
                {headline != null && (
                    <div className="obs-mcard-value">
                        <span className="obs-chip-value">{headline}</span>
                        <span className="obs-chip-label">{t('rs.m.headlineSample')}</span>
                    </div>
                )}
                {showHist && <PromHistogram hist={hist} />}
                {headline == null && !showHist && (
                    <div className="obs-sig-none obs-prom-missing">{t('rs.m.noSamples')}</div>
                )}
            </div>
        </div>
    );
}

/**
 * API / 模拟两种模式下统一的指标卡片视图：
 * 顶部一行采集信息，下面按维度（协作工作流 / A2A-T 消息 / Agent）分区展示各自的指标卡片，
 * 区块顺序 DIM_TAB_ORDER 与 Log 页页签共用（lib/constants.jsx）。
 */
export function MetricPromTab({ task, dataset, charts = null, period = null }) {
    const usingApi = !!charts;
    const collection = dataset?.collection;
    const allMetrics = METRIC_GROUPS.flatMap((g) => g.metrics);
    const rangeLabel = collection ? (collection.windowMin >= 60 ? `${collection.windowMin / 60}h` : `${collection.windowMin}m`) : '5m';
    return (
        <WindowPeriodContext.Provider value={period}>
            <>
            <div className="obs-attr-row obs-attr-row-note">
                <span className="obs-attr-row-label">{t('rs.m.collection')}</span>
                <AttrChip k={t('rs.m.interval')} v={collection?.intervalSec ? `${collection.intervalSec}s` : '15s'} />
                {collection?.retentionHours > 0 && <AttrChip k={t('rs.m.retention')} v={`${collection.retentionHours}h`} />}
                <span className="obs-panel-note">
                    {(usingApi ? 'Observability Query Service · OTLP histogram' : (collection?.storage || 'Prometheus / Thanos'))
                        + (collection?.note ? ` · ${collection.note}` : '')}
                </span>
            </div>
            {DIM_TAB_ORDER.map((key) => {
                const metrics = allMetrics.filter((m) => m.dim === key);
                return (
                    <DimensionBlock key={key} label={dimLabel(key)} note={t('rs.m.dimNoteCount', { note: dimNote(key), count: metrics.length })}>
                        <div className="obs-mcards">
                            {metrics.map((m) => (
                                <MetricCard key={m.name} metric={m} task={task} usingApi={usingApi} dataset={dataset} />
                            ))}
                        </div>
                    </DimensionBlock>
                );
            })}
            </>
        </WindowPeriodContext.Provider>
    );
}
