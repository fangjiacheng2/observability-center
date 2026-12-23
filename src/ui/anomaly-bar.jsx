import React from 'react';
import { t } from '../i18n';
import { fmtMs } from '../lib/format';

const fmtInt = (n) => Math.round(n).toLocaleString('zh-CN');

/** 症状名：结构完整性（psop diff）与资源基线（24h 分位/均值）两类，见效果图定稿。 */
const symKeyOf = (a) => (a.type === 'partial-completion' ? 'rs.anomaly.symStructure' : 'rs.anomaly.symResource');

/** 事实句（三段式第二段，带数字可追问到字段）。 */
function factOf(a) {
    if (a.type === 'partial-completion') return t('rs.anomaly.partial', { step: a.step });
    if (a.type === 'token-usage') return t('rs.anomaly.token', { total: fmtInt(a.total), x: a.multiple.toFixed(1) });
    return t('rs.anomaly.duration', { ms: fmtMs(a.ms), pct: Math.round((1 - a.share) * 100) });
}

const locateTitleKeyOf = (a) => (a.type === 'partial-completion' ? 'rs.anomaly.locateTitle' : 'rs.anomaly.locateMetricTitle');

/**
 * 异常识别摘要条（详情页头部之下）。三态：
 *   anomalies === null → 不渲染（未检测：psop 缺失 / trace 整体不可用，与「无异常」严格区分）
 *   []                 → 中性一行（检测项清单悬停可见，自证检测已运行）
 *   [{…}]              → 琥珀条（症状名 + 事实句 + 定位链接）
 * anomalies = 结构异常（同步）+ 资源基线异常（异步）合并清单，由 task-detail 组装；
 * onLocate(anomaly) 按症状分派（结构 → 业务观测 / 资源 → Metric 页签）；
 * hasBaseline = 基线已完成（无异常态检测项清单追加「资源基线」；加载中/未检测不追加）。
 * 检测器 = services/anomaly.js（纯函数，单测锚定）；UI 形态 = docs/异常摘要条-场景1-效果图.html。
 */
export function AnomalySummaryBar({ anomalies, onLocate, hasBaseline = false }) {
    if (!Array.isArray(anomalies)) return null;
    if (!anomalies.length) {
        const items = [t('rs.anomaly.symStructure')];
        if (hasBaseline) items.push(t('rs.anomaly.symResource'));
        const coverage = t('rs.anomaly.coverage', { items: items.join(' / ') });
        return (
            <div className="obs-anomaly-none">
                <span>✓ {t('rs.anomaly.none')}</span>
                <span data-coverage title={coverage}>({coverage})</span>
            </div>
        );
    }
    return (
        <div className="obs-anomaly-bar" role="alert">
            <div className="obs-anomaly-head">⚠ {t('rs.anomaly.title', { n: anomalies.length })}</div>
            {anomalies.map((a, i) => (
                <div key={`${a.type}:${a.step ?? a.total ?? a.ms ?? i}`} className="obs-anomaly-item">
                    <span className="obs-anomaly-sym">{t(symKeyOf(a))}</span>
                    <span>{factOf(a)}</span>
                    {onLocate && (
                        <button type="button" className="obs-anomaly-jump"
                            onClick={() => onLocate(a)} title={t(locateTitleKeyOf(a))}>
                            → {t('rs.anomaly.locate')}
                        </button>
                    )}
                </div>
            ))}
        </div>
    );
}
