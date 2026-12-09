import React from 'react';
import { DIM_TABS } from '../lib/constants';
import { METRIC_GROUPS } from '../metric-catalog.generated';
import { fmtValue, shortAttrKey } from '../lib/format';
import { AttrChip, DimensionBlock } from './common';
import { dimLabel, dimNote, metricDesc, metricGroupName, t } from '../i18n';

export function SignalValueCard({ metric, task, charts, band }) {
    const sampled = (task.signals || [])
        .filter((s) => s.metric === metric.name)
        .flatMap((s) => s.samples || []);
    const line = charts?.lines?.[metric.name];
    const hist = charts?.histograms?.[metric.name];
    return (
        <div className="obs-sigcard">
            <div className="obs-sigcard-head">
                <span className="obs-dict-name">{metric.name}</span>
                <span className="obs-panel-note" title={t('rs.m.typeTitle')}>
                    {metric.type === 'histogram' ? 'Histogram' : 'Counter'} · {t('rs.d.seeDict')}
                </span>
            </div>
            <div className="obs-sigcard-value">
                <span className="obs-attr-row-label">{t('rs.d.currentValue')}</span>
                {sampled.length ? sampled.map((s, i) => (
                    <span key={i} className="obs-sig">
                        <span className="obs-sig-val">{fmtValue(metric.unit, s.value, t)}</span>
                        <span className="obs-sig-attrs">
                            {Object.entries(s.attributes || {}).map(([k, v]) => (
                                <AttrChip key={k} k={shortAttrKey(k)} v={v} />
                            ))}
                        </span>
                    </span>
                )) : (
                    <span className="obs-sig-none">{t('rs.d.notTriggered')}</span>
                )}
            </div>
            {line && (
                <LineChart
                    title={line.label}
                    unit={line.unit}
                    intervalSec={charts?.intervalSec}
                    series={line.series}
                    band={band}
                />
            )}
            {hist && (
                <HistogramChart
                    title={hist.label}
                    unit={hist.unit}
                    buckets={hist.buckets}
                    sampleCount={hist?.buckets?.reduce((a, b) => a + b.count, 0)}
                />
            )}
        </div>
    );
}

/** Metric 页签内的信号值列表（按维度）。 */

export function SignalValueList({ dim, task, charts, band }) {
    const metrics = METRIC_GROUPS.flatMap((g) => g.metrics).filter((m) => m.dim === dim);
    return (
        <>
            {metrics.map((m) => (
                <SignalValueCard key={m.name} metric={m} task={task} charts={charts} band={band} />
            ))}
        </>
    );
}

/** 数据信号字典顶层页签：全部 15 个信号的定义与属性明细（按维度分组）。 */

export function DictContent() {
    const groups = METRIC_GROUPS;
    const total = groups.reduce((a, g) => a + g.metrics.length, 0);
    return (
        <>
            <div className="obs-attr-row obs-attr-row-note">
                <span className="obs-attr-row-label">
                    {t('rs.d.intro', { total })}
                </span>
            </div>
            {DIM_TABS.map((tab) => {
                const dimMetrics = groups.flatMap((g) => g.metrics).filter((m) => m.dim === tab.key);
                return (
                    <DimensionBlock key={tab.key} label={dimLabel(tab.key)} note={dimNote(tab.key)}>
                        <div className="obs-panel">
                            <div className="obs-panel-title">
                                <span>{t('rs.d.sectionTitle', { label: dimLabel(tab.key), count: dimMetrics.length })}</span>
                                <span className="obs-panel-note">{t('rs.d.attrDetail')}</span>
                            </div>
                            {groups.map((g) => {
                                const gm = g.metrics.filter((m) => m.dim === tab.key);
                                if (!gm.length) return null;
                                return (
                                    <div key={g.group} className="obs-dict-group">
                                        <div className="obs-dict-group-title">
                                            {metricGroupName(g.group)} <span className="obs-panel-note">{t('rs.d.definedIn', { source: g.source })}</span>
                                        </div>
                                        <table className="obs-ops-table obs-dict-table">
                                            <thead>
                                                <tr><th>{t('rs.d.th.metric')}</th><th>{t('rs.d.th.type')}</th><th>{t('rs.d.th.attributes')}</th></tr>
                                            </thead>
                                            <tbody>
                                                {gm.map((m) => (
                                                    <tr key={m.name}>
                                                        <td>
                                                            <div className="obs-dict-name">{m.name}</div>
                                                            <div className="obs-dict-prom">
                                                                {m.prom}{m.type === 'histogram' ? t('rs.d.histogramSuffix') : ''}
                                                            </div>
                                                            {m.desc && <div className="obs-dict-desc">{t('rs.d.meaning')}{metricDesc(m.name) || m.desc}</div>}
                                                        </td>
                                                        <td>
                                                            <span className="obs-type-tag">{m.type === 'histogram' ? t('rs.d.histogram') : t('rs.d.counter')}</span>
                                                            <span className="obs-dict-unit">{m.unit || '—'}</span>
                                                        </td>
                                                        <td>
                                                            <div className="obs-attrs">
                                                                {m.attributes.map((a) => (
                                                                    <div key={a.key} className="obs-attr">
                                                                        <div className="obs-attr-key">
                                                                            <span className="obs-attr-key-name">{a.key}</span>
                                                                            {a.required ? <span className="obs-attr-req">{t('rs.d.required')}</span> : <span className="obs-attr-opt">{t('rs.d.optional')}</span>}
                                                                        </div>
                                                                        <div className="obs-attr-otel">
                                                                            {a.otel} · {a.type}{a.values ? t('rs.d.values', { values: a.values.join(' / ') }) : ''}
                                                                        </div>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                );
                            })}
                        </div>
                    </DimensionBlock>
                );
            })}
        </>
    );
}
