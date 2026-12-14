import React from 'react';
import { useState } from 'react';
import { LOG_DIM_ORDER } from '../lib/constants';
import { AttrChip, DimensionBlock } from './common';
import { dimLabel, logDimNote, t } from '../i18n';
import { AttrInspector } from '../ui/inspector';
import { LogList, logsForDim } from '../ui/logs';

export function LogTab({ task, focus = null, onClearFocus = null }) {
    const [sel, setSel] = useState(null);
    const selLog = (l) => setSel({
        kind: 'log',
        id: l.spanID || l.name,
        attrs: l.attributes || {},
        logRef: l,
    });
    // 从 Trace 的 span 详情跳转过来时：按 spanID 筛选，三个维度区块只展示该 Span 的日志
    const spanFilter = focus?.spanID || null;
    const logs = spanFilter ? (task.logs || []).filter((l) => l.spanID === spanFilter) : task.logs;
    const emptyText = spanFilter ? t('rs.log.noLogsForSpan') : t('rs.log.noLogs');
    return (
        <div className="obs-split">
            <div className="obs-split-left">
                {spanFilter && (
                    <div className="obs-attr-row obs-attr-row-note">
                        <span className="obs-attr-row-label">{t('rs.log.filter')}</span>
                        <AttrChip k="spanID" v={spanFilter} />
                        <AttrChip k={t('rs.log.logCount')} v={t('rs.log.logCountValue', { n: (logs || []).length })} />
                        {onClearFocus && (
                            <button
                                type="button"
                                className="obs-btn"
                                onClick={onClearFocus}
                                title={t('rs.log.clearFilterTitle')}
                            >
                                {t('rs.log.clearFilter')}
                            </button>
                        )}
                    </div>
                )}
                {(() => {
                    const blocks = LOG_DIM_ORDER.map((key) => {
                        const dimLogs = logsForDim(logs, key);
                        if (!dimLogs.length) return null;
                        return (
                            <DimensionBlock key={key} label={dimLabel(key)} note={logDimNote(key)}>
                                <div className="obs-panel">
                                    <div className="obs-prom-panel-head">
                                        <div className="obs-prom-panel-title">
                                            <span className="obs-prom-panel-sub">{t('rs.log.indexNote')}</span>
                                        </div>
                                    </div>
                                    <LogList
                                        logs={dimLogs}
                                        category={key}
                                        onSelect={selLog}
                                        sel={sel}
                                        emptyText={emptyText}
                                    />
                                </div>
                            </DimensionBlock>
                        );
                    });
                    if (!blocks.some(Boolean)) {
                        return <div className="obs-attr-row obs-attr-row-note"><span className="obs-sig-none">{emptyText}</span></div>;
                    }
                    return blocks;
                })()}
            </div>
            <AttrInspector sel={sel} />
        </div>
    );
}

/* ======================= Metric 页签（Prometheus 式信息架构，系统现有样式） ======================= */

/** Prometheus 式折线：x 轴三刻度 + 当前任务时间带（样式与系统一致）。 */
