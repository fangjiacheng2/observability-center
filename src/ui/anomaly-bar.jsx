import React from 'react';
import { t } from '../i18n';
import { fmtMs } from '../lib/format';

const fmtInt = (n) => Math.round(n).toLocaleString('zh-CN');

/** 检测项名（buildChecks 的 id → i18n）。 */
const CHECK_NAME = {
    structure: 'rs.anomaly.symStructure',
    sequence: 'rs.anomaly.symSequence',
    loop: 'rs.anomaly.symLoop',
    duration: 'rs.anomaly.symDuration',
    token: 'rs.anomaly.symToken',
};

/** 正常态没有可展示数值的检测项，各用一句固定句。 */
const CHECK_PASS = {
    structure: 'rs.anomaly.allPass',
    loop: 'rs.anomaly.loopNormal',
};

/** 事实句（带数字可追问到字段）。正常/异常共用同一模板（token 倍数 / 耗时分位，
 *  仅数值不同）；结构完整性与重复循环正常态无 facts，用 CHECK_PASS 固定句。 */
function factOf(a) {
    if (a.type === 'partial-completion') return t('rs.anomaly.partial', { step: a.step });
    if (a.type === 'message-sequence') return t('rs.anomaly.sequenceNormal', { pairs: a.pairs });
    if (a.type === 'ineffective-retry') {
        const params = { requester: a.requester, responder: a.responder, count: a.count, code: a.failureCode };
        return t(!a.sameBody ? 'rs.anomaly.retryTask'
            : (a.failureCode ? 'rs.anomaly.retrySame' : 'rs.anomaly.retryVaried'), params);
    }
    if (a.type === 'repeated-loop') {
        return t('rs.anomaly.loop', {
            step: a.step,
            repeats: a.repeats,
            path: a.path
                .map((c) => t('rs.anomaly.loopCall', { requester: c.requester, responder: c.responder }))
                .join(t('rs.anomaly.loopThen')),
            tokens: fmtInt(a.tokens),
            ms: fmtMs(a.durationMs),
        });
    }
    if (a.type === 'token-usage') return t('rs.anomaly.token', { total: fmtInt(a.total), x: a.multiple.toFixed(1) });
    return t('rs.anomaly.duration', { ms: fmtMs(a.ms), pct: Math.round((1 - a.share) * 100) });
}

const locateTitleKeyOf = (a) => (a.type === 'partial-completion' ? 'rs.anomaly.locateTitle'
    : (a.type === 'ineffective-retry' || a.type === 'repeated-loop'
        ? 'rs.anomaly.locateTraceTitle' : 'rs.anomaly.locateMetricTitle'));

/** 逐项行：状态图标 + 项名 + 事实句（skipped 显示问号，悬停给未检测原因）+ 定位（仅 abnormal）。 */
function checkRow(check, onLocate) {
    const { result } = check;
    const name = t(CHECK_NAME[check.id]);
    if (result?.status === 'pending') {
        return (
            <div key={check.id} className="obs-anomaly-item obs-anomaly-item-pending">
                <span className="obs-anomaly-flag">⋯</span>
                <span className="obs-anomaly-sym">{name}</span>
                <span>{t('rs.anomaly.checking')}</span>
            </div>
        );
    }
    if (result?.status === 'skipped') {
        const reason = result.reason ? t(`rs.anomaly.reason.${result.reason}`) : '';
        return (
            <div key={check.id} className="obs-anomaly-item obs-anomaly-item-skipped">
                <span className="obs-anomaly-flag">—</span>
                <span className="obs-anomaly-sym">{name}</span>
                <span>{t('rs.anomaly.skipped')}</span>
                {reason && <span className="obs-anomaly-q" title={reason} aria-label={reason}>(?)</span>}
            </div>
        );
    }
    const abnormal = result?.status === 'abnormal';
    const facts = result?.facts || [];
    const line = facts.length ? factOf(facts[0]) : t(CHECK_PASS[check.id]); // 正常态无 facts 的项用固定句
    return (
        <div key={check.id} className={`obs-anomaly-item${abnormal ? ' obs-anomaly-item-bad' : ' obs-anomaly-item-ok'}`}>
            <span className="obs-anomaly-flag">{abnormal ? '⚠' : '✓'}</span>
            <span className="obs-anomaly-sym">{name}</span>
            <span>{line}</span>
            {abnormal && facts[0] && onLocate && (
                <button type="button" className="obs-anomaly-jump"
                    onClick={() => onLocate(facts[0])} title={t(locateTitleKeyOf(facts[0]))}>
                    → {t('rs.anomaly.locate')}
                </button>
            )}
        </div>
    );
}

/**
 * 异常识别摘要条（详情页头部之下），逐项结果展示（非仅异常项）：
 *   checks === null → 不渲染（psop 缺失，无场景匹配——详情页连步骤都没有）
 *   摘要行规则：有 pending →「正在检测…」（「无异常」结论被扣住，防先绿后琥珀）；
 *              无 pending 且异常 n 项 →「检测到 n 项异常」（琥珀条）；
 *              无 pending 且全过 →「✓ 未检测到异常」（中性）。
 * 每项行四态：pending（⋯）/ skipped（— + (?) 悬停未检测原因）/ normal（✓ + 带数值
 * 事实句）/ abnormal（⚠ + 事实句 + 定位按钮）。
 * checks 由 task-detail 经 buildChecks 纯函数组装（services/anomaly.js）；
 * onLocate(anomaly) 按症状分派（结构 → 业务观测 / 资源 → Metric 页签）。
 */
export function AnomalySummaryBar({ checks, onLocate }) {
    if (!Array.isArray(checks)) return null;
    const hasPending = checks.some((c) => c.result?.status === 'pending');
    const abnormalCount = checks.filter((c) => c.result?.status === 'abnormal').length;
    if (hasPending) {
        return (
            <div className="obs-anomaly-bar obs-anomaly-bar-pending">
                <div className="obs-anomaly-head">⋯ {t('rs.anomaly.checking')}</div>
                {checks.map((c) => checkRow(c, onLocate))}
            </div>
        );
    }
    if (abnormalCount) {
        return (
            <div className="obs-anomaly-bar" role="alert">
                <div className="obs-anomaly-head">⚠ {t('rs.anomaly.title', { n: abnormalCount })}</div>
                {checks.map((c) => checkRow(c, onLocate))}
            </div>
        );
    }
    return (
        <div className="obs-anomaly-bar obs-anomaly-bar-clean">
            <div className="obs-anomaly-head">✓ {t('rs.anomaly.none')}</div>
            {checks.map((c) => checkRow(c, onLocate))}
        </div>
    );
}
