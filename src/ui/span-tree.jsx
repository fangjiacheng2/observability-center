import React from 'react';
import { useState } from 'react';
import { agentLabel, t } from '../i18n';
import { fmtMs } from '../lib/format';
import { buildSpanTree } from '../lib/span';
import { spanAgentOf } from '../services/trace-metrics';
import { TOKEN_ATTR_INPUT, TOKEN_ATTR_OUTPUT, hasTokenUsage, getTokenTotal, isTokenCardKey } from '../lib/token-attrs';
import { IdChip, KindBadge } from '../ui/common';

export function SpanTree({ task, onSelectSpan, sel }) {
    const spans = task.trace?.spans || [];
    const total = Math.max(task.durationMs, 1);
    const [treeOpen, setTreeOpen] = useState({});
    const { roots, children } = buildSpanTree(spans);
    // 行归属 Agent（口径见 trace-metrics spanAgentOf）：没有 agent 属性的 span 为 ''，行上显示「—」，不计入 Agent 数
    const agentBySpan = new Map(spans.map((s) => [s.spanID, spanAgentOf(s)]));

    // 统计条：Span 总数 / 错误 Span / 协作智能体 + 父子树一键收起/展开
    const parentSpans = spans.filter((s) => (children.get(s.spanID) || []).length > 0);
    const allTreeOpen = parentSpans.every((s) => treeOpen[s.spanID] ?? true);
    const errCount = spans.filter((s) => s.status === 'error').length;
    const agentCount = new Set([...agentBySpan.values()].filter(Boolean)).size;
    const toggleAllTree = () => {
        setTreeOpen(allTreeOpen ? Object.fromEntries(parentSpans.map((s) => [s.spanID, false])) : {});
    };
    const statsBar = (
        <div className="obs-chips obs-trace-stats">
            <div className="obs-chip">
                <span className="obs-chip-value">{spans.length}</span>
                <span className="obs-chip-label">{t('rs.trace.spanTotal')}</span>
            </div>
            <div className="obs-chip">
                <span className="obs-chip-value" style={errCount > 0 ? { color: '#dc2626' } : undefined}>{errCount}</span>
                <span className="obs-chip-label">{t('rs.trace.errorSpans')}</span>
            </div>
            <div className="obs-chip">
                <span className="obs-chip-value">{agentCount}</span>
                <span className="obs-chip-label">{t('rs.trace.agents')}</span>
            </div>
            {parentSpans.length > 0 && (
                <button
                    type="button"
                    className="obs-btn obs-trace-logtoggle"
                    onClick={toggleAllTree}
                    title={allTreeOpen ? t('rs.trace.collapseAllTitle') : t('rs.trace.expandAllTitle')}
                >
                    {allTreeOpen ? t('rs.trace.collapseAll') : t('rs.trace.expandAll')}
                </button>
            )}
        </div>
    );

    const renderRow = (s, depth) => {
        const kids = children.get(s.spanID) || [];
        const tagKeys = Object.keys(s.tags || {});
        const displayTagCount = tagKeys.filter((k) => !(hasTokenUsage(s.tags) && isTokenCardKey(k))).length;
        const tokenInput = s.tags?.[TOKEN_ATTR_INPUT];
        const tokenOutput = s.tags?.[TOKEN_ATTR_OUTPUT];
        const hasTokens = hasTokenUsage(s.tags);
        const tokenTotal = getTokenTotal(s.tags);
        // 父子层级默认展开（未手动切换过时 open=true）
        const kidsOpen = treeOpen[s.spanID] ?? true;
        // 选中态：当前查看的 Span 行高亮
        const isSel = sel?.kind === 'span' && sel.spanRef === s;
        return (
            <div key={s.spanID}>
                <div
                    className={`obs-tree-row ${s.status === 'error' ? 'obs-tree-row-err' : ''} ${isSel ? 'obs-tree-row-sel' : ''}`}
                    onClick={(e) => { e.stopPropagation(); onSelectSpan?.(s); }}
                    role="button"
                    tabIndex={0}
                    title={t('rs.trace.rowTitle')}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); onSelectSpan?.(s); } }}
                >
                <div className="obs-tree-row-inner">
                    <div className="obs-tree-main" style={{ marginLeft: depth * 10 }}>
                        {kids.length > 0 && (
                            <button
                                type="button"
                                className="obs-btn obs-tree-treetoggle"
                                onClick={(e) => { e.stopPropagation(); setTreeOpen((v) => ({ ...v, [s.spanID]: !kidsOpen })); }}
                                title={kidsOpen ? t('rs.trace.collapseChildren') : t('rs.trace.expandChildren', { n: kids.length })}
                                aria-label={kidsOpen ? t('rs.trace.collapseChildren') : t('rs.trace.expandChildrenShort')}
                            >
                                {kidsOpen ? '▾' : '▸'} {kids.length}
                            </button>
                        )}
                        <KindBadge kind={s.kind} />
                        <span className="obs-tree-op" title={s.operationName}>{s.operationName}</span>
                        <span className="obs-wf-service">{agentBySpan.get(s.spanID) ? agentLabel(agentBySpan.get(s.spanID)) : '—'}</span>
                        {s.tags?.['gen_ai.agent.a2at.extension.name'] && (
                            <span className="obs-pill-ext">{s.tags['gen_ai.agent.a2at.extension.name']}</span>
                        )}
                        {hasTokens && (
                            <span className="obs-pill obs-pill-token" title={`Input: ${tokenInput ?? '—'} / Output: ${tokenOutput ?? '—'}`}>
                                Token {(tokenInput != null || tokenOutput != null) ? tokenTotal : '—'}
                            </span>
                        )}
                        {s.status === 'error' && s.tags?.['error.type'] && (
                            <span className="obs-pill obs-pill-err">{s.tags['error.type']}</span>
                        )}
                    </div>
                    <IdChip id={s.spanID} prefix="spanID" tone="indigo" />
                    <div className="obs-tree-bar-wrap">
                        <span className="obs-tree-bar-track">
                            <span
                                className={`obs-wf-bar obs-wf-bar-${(s.kind || 'INTERNAL').toLowerCase()} ${s.status === 'error' ? 'obs-wf-bar-err' : ''}`}
                                style={{ left: `${(s.startOffsetMs / total) * 100}%`, width: `${Math.max((s.durationMs / total) * 100, 1.5)}%` }}
                            />
                        </span>
                    </div>
                    <span className="obs-wf-dur">{fmtMs(s.durationMs)}</span>
                    <div className="obs-tree-logcol">
                        {tagKeys.length > 0 && onSelectSpan && (
                            <button
                                type="button"
                                className="obs-btn obs-tree-logbtn"
                                onClick={(e) => { e.stopPropagation(); onSelectSpan(s); }}
                                title={t('rs.trace.attrsTitle')}
                            >
                                {t('rs.trace.attrsButton', { n: displayTagCount })}
                            </button>
                        )}
                    </div>
                </div>
                </div>
                {kidsOpen && kids.length > 0 && (
                    <div className="obs-tree-children">
                        {kids.map((k) => renderRow(k, depth + 1))}
                    </div>
                )}
            </div>
        );
    };

    if (!roots.length) {
        return (
            <>
                {statsBar}
                <span className="obs-sig-none">{t('rs.trace.noSpans')}</span>
            </>
        );
    }
    return (
        <>
            {statsBar}
            <div className="obs-tree">{roots.map((r) => renderRow(r, 0))}</div>
        </>
    );
}
