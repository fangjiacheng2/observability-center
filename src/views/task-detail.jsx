import React from 'react';
import { useMemo, useState } from 'react';
import { fmtAgo, fmtMs, fmtTime } from '../lib/format';
import { explainNetworkError } from '../lib/net-error';
import { signalTabs, t, useLocale, workflowTitle } from '../i18n';
import { useAnomalyBaseline } from '../hooks/useAnomalyBaseline';
import { buildChecks, detectAnomalies, judgeMessageSequence, judgeRepeatLoop } from '../services/anomaly';
import { AnomalySummaryBar } from '../ui/anomaly-bar';
import { DimensionBlock, StatusPill } from '../ui/common';
import { DictContent } from '../ui/dict';
import { IconChevronLeft } from '../ui/icons';
import { LogTab } from '../ui/log-tab';
import { MetricPromTab } from '../ui/metric';
import { TopologyGraph } from '../ui/topology';
import { TraceContent } from '../ui/trace';

export function TaskDetailView({ task, dataset, onBack, onOpenBusiness, loading = false, error = null, charts = null, period = null, apiMode = false }) {
    const [signal, setSignal] = useState('metric'); // 顶层：metric | trace | log
    const [logFocus, setLogFocus] = useState(null); // 从 Trace 跳转 Log 时携带的 spanID 筛选（null = 显示全部日志）
    const [topoOpen, setTopoOpen] = useState(false); // 默认折叠为左侧窄条
    // 订阅语言变化：门户切换语言时整页重新渲染
    useLocale();
    const ready = task && !task._summary;
    // 异常识别：结构完整性（同步，视图模型层纯函数，API/mock 双模式同构）
    const structural = useMemo(() => (ready ? detectAnomalies(task) : null), [ready, task]);
    // A2A 消息序列判读（同步）：无效重试与重复循环是两个独立的检测项
    const sequence = useMemo(() => (ready ? judgeMessageSequence(task) : null), [ready, task]);
    const loop = useMemo(() => (ready ? judgeRepeatLoop(task) : null), [ready, task]);
    // 资源基线（异步，仅 API 模式；undefined = 加载中，null = 未启用，见 hook 注释）
    const baseline = useAnomalyBaseline({ task: ready ? task : null, enabled: apiMode && ready });
    // 逐项结果（buildChecks 纯函数，口径注释在 services/anomaly.js）：结构、消息序列两项（同步）+
    // duration/token（异步，加载中注入 pending——「无异常」结论被 pending 天然扣住，
    // 防先绿后琥珀跳变；未启用转 skipped/mock-mode）。
    const checks = useMemo(() => buildChecks(structural, baseline, sequence, loop), [structural, baseline, sequence, loop]);
    // 定位按症状分派：结构 → 业务观测步骤时间线；无效重试 / 重复循环 → Trace 页签；资源 → Metric 页签（24h 基线区块）
    const locateAnomaly = (a) => (a.type === 'partial-completion' ? onOpenBusiness()
        : (a.type === 'ineffective-retry' || a.type === 'repeated-loop' ? setSignal('trace') : setSignal('metric')));
    // trace/log 页签锁定整页高度、左右双栏各自独立滚动；loading/error/未就绪时不锁（错误提示可能超一屏）
    const locked = ready && !loading && !error && (signal === 'trace' || signal === 'log');
    // Span 详情 → Log 页：切到 log 页签，按 spanID 筛选展示该 Span 的全部日志
    const jumpToSpanLogs = (span) => {
        if (!span?.spanID) return;
        setLogFocus({ spanID: span.spanID });
        setSignal('log');
    };
    return (
        <div className={`obs-body ${locked ? 'obs-body-locked' : ''}`}>
            <div className="obs-detail-head">
                <button type="button" className="obs-btn" onClick={onBack}><IconChevronLeft /><span>{t('rs.back')}</span></button>
                <div className="obs-detail-title">
                    <span className="obs-task-name">{workflowTitle(task)}</span>
                    <span className="obs-task-meta">
                        {t('rs.meta', {
                            id: task.trace?.traceID || task.traceId || task.runId,
                            time: fmtTime(task.startedAt),
                            ago: fmtAgo(task.startedAt, t),
                            duration: fmtMs(task.durationMs),
                        })}
                    </span>
                </div>
                <StatusPill status={task.status} />
            </div>

            {loading && (
                <div className="obs-panel obs-detail-state" role="status">
                    <span className="obs-panel-note">{t('rs.loading')}</span>
                </div>
            )}
            {!loading && error && (
                <div className="obs-panel obs-detail-state obs-detail-state-error" role="alert">
                    <div className="obs-panel-title"><span>{t('rs.loadFailed')}</span></div>
                    <p className="obs-panel-note">{error}</p>
                    {explainNetworkError(error).length > 0 && (
                        <ul className="obs-detail-hint">
                            {explainNetworkError(error).map((h, i) => <li key={i}>{h}</li>)}
                        </ul>
                    )}
                </div>
            )}

            {!loading && !error && ready && (
                <AnomalySummaryBar checks={checks} onLocate={locateAnomaly} />
            )}
            {!loading && !error && ready && (
            <div className={`obs-detail-layout ${topoOpen ? '' : 'obs-detail-layout-collapsed'}`}>
                {topoOpen ? (
                    <div className="obs-topo">
                        <div className="obs-panel-title">
                            <span>{t('rs.topo.title')}</span>
                            <span className="obs-panel-note">{t('rs.topo.note')}</span>
                            <button
                                type="button"
                                className="obs-btn obs-topo-toggle"
                                onClick={() => setTopoOpen(false)}
                                title={t('rs.topo.collapseTitle')}
                            >
                                {t('rs.topo.collapse')}
                            </button>
                        </div>
                        <TopologyGraph task={task} />
                    </div>
                ) : (
                    <div className="obs-topo obs-topo-rail">
                        <button
                            type="button"
                            className="obs-btn obs-topo-rail-expand"
                            onClick={() => setTopoOpen(true)}
                            title={t('rs.topo.expandTitle')}
                        >
                            »
                        </button>
                        <span className="obs-topo-rail-label">{t('rs.topo.title')}</span>
                    </div>
                )}
                <div className="obs-dim">
                    <div className="obs-dim-tabs">
                        {signalTabs().map((tab) => (
                            <button
                                key={tab.key}
                                type="button"
                                className={`obs-dim-tab ${signal === tab.key ? 'obs-dim-tab-active' : ''}`}
                                onClick={() => setSignal(tab.key)}
                            >{tab.label}</button>
                        ))}
                    </div>
                    {signal === 'metric' && <MetricPromTab task={task} dataset={dataset} charts={charts} period={period} />}
                    {signal === 'trace' && (
                        <DimensionBlock label={t('rs.trace.block')} note={t('rs.trace.blockNote')}>
                            <TraceContent task={task} onJumpToLog={jumpToSpanLogs} />
                        </DimensionBlock>
                    )}
                    {signal === 'log' && <LogTab task={task} focus={logFocus} onClearFocus={() => setLogFocus(null)} />}
                    {signal === 'dict' && <DictContent />}
                </div>
            </div>
            )}
        </div>
    );
}
