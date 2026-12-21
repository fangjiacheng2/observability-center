import React from 'react';
import { useState } from 'react';
import { t } from '../i18n';
import { spanAgentOf } from '../services/trace-metrics';
import { IdChip } from '../ui/common';
import { AttrInspector } from '../ui/inspector';
import { SpanTree } from '../ui/span-tree';

export function TraceContent({ task, onJumpToLog = null }) {
    const [sel, setSel] = useState(null);
    const logsBySpan = new Map();
    for (const l of task.logs || []) {
        if (!l.spanID) continue;
        if (!logsBySpan.has(l.spanID)) logsBySpan.set(l.spanID, []);
        logsBySpan.get(l.spanID).push(l);
    }
    const selSpan = (s) => setSel({
        kind: 'span',
        id: s.spanID,
        attrs: s.tags || {},
        agent: spanAgentOf(s),
        spanRef: s,
        spanLogs: logsBySpan.get(s.spanID) || [],
        totalMs: Math.max(task.durationMs, 1),
        traceStartISO: task.startedAt,
    });
    return (
        <div className="obs-split">
            <div className="obs-panel obs-split-left">
                <div className="obs-prom-panel-head">
                    <div className="obs-prom-panel-title">
                        <span className="obs-prom-expr">{t('rs.trace.title')}</span>
                        <span className="obs-prom-panel-sub">{t('rs.trace.note')}</span>
                    </div>
                    {task.trace?.traceID && <IdChip id={task.trace.traceID} prefix="TraceID" tone="blue" />}
                </div>
                <SpanTree task={task} onSelectSpan={selSpan} sel={sel} />
            </div>
            <AttrInspector sel={sel} onJumpToLog={onJumpToLog} />
        </div>
    );
}

/** Log 顶层页签：三个维度区块共享右侧唯一一个属性查看器。 */
