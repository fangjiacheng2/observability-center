import React from 'react';
import { useEffect, useState } from 'react';
import { getObsConfig } from '../lib/config';
import { createObsClient } from '../services/obs-api';
import { METRIC_RETENTION_MS, fetchMetricRows } from '../services/prom-query';
import { metricDesc, t } from '../i18n';

/** 服务固定配色（与图表序列配色一致；west/east 是 Agent 角色，不产生 workflow 指标）。 */
const SERVICE_COLORS = {
    'complaint-waimo': '#2563eb',
    'complaint-transport': '#059669',
    'complaint-west': '#f46800',
    'complaint-east': '#7c3aed',
};
const FALLBACK_COLORS = ['#0ea5e9', '#ec4899', '#ca8a04', '#14b8a6'];

/** 颜色只由 service 决定（柱与 legend 一致）：已知服务查表，未知服务按名称散列到备用色。 */
const colorOf = (service) => SERVICE_COLORS[service]
    || FALLBACK_COLORS[[...String(service)].reduce((a, c) => a + c.charCodeAt(0), 0) % FALLBACK_COLORS.length];

/** service 短名：complaint-waimo → waimo。 */
const shortService = (s) => String(s || '').replace(/^complaint-/, '');

/**
 * 类目标签统一截断规则：len ≤ 前后段长 + 1 原样，否则 s[0:2] + '…' + s[-6:]。
 * 类目一律用 label 原始值拼装；tooltip 放完整原始值。
 */
function truncateLabel(s, head = 2, tail = 6) {
    const t = String(s ?? '');
    return t.length <= head + tail + 1 ? t : `${t.slice(0, head)}…${t.slice(-tail)}`;
}

/** 指标卡共用的取数状态机：查询服务 run 窗口取数 + 48h 过期 + 序列缺失 / 查询失败降级。 */
function useRunMetric(task, fetch) {
    const [state, setState] = useState({ status: 'loading' });
    useEffect(() => {
        const startMs = Date.parse(task?.startedAt);
        if (Number.isFinite(startMs) && Date.now() - startMs > METRIC_RETENTION_MS) {
            setState({ status: 'expired' });
            return;
        }
        let alive = true;
        setState({ status: 'loading' });
        fetch(createObsClient(getObsConfig()), task?.runId)
            .then((rows) => { if (alive) setState(rows.length ? { status: 'ok', rows } : { status: 'empty' }); })
            .catch((e) => { if (alive) setState({ status: 'error', message: e?.message || String(e) }); });
        return () => { alive = false; };
    }, [task?.runId]);
    return state;
}

/** 卡片外壳：名称 + 指标类型（Histogram/Counter）+ 含义 + 降级态。 */
function FinalizedCard({ metric, state, children }) {
    return (
        <div className="obs-mcard">
            <div className="obs-mcard-head">
                <span className="obs-mcard-name" title={metric.name}>{metric.name}</span>
                <span className="obs-mcard-type" title={t('rs.m.typeTitle')}>{metric.type === 'histogram' ? 'Histogram' : 'Counter'}</span>
            </div>
            {metric.desc && <div className="obs-mcard-desc" title={metricDesc(metric.name) || metric.desc}>{metricDesc(metric.name) || metric.desc}</div>}
            <div className="obs-mcard-body">
                {state.status === 'loading' && <div className="obs-sig-none">{t('rs.fmc.loading')}</div>}
                {state.status === 'expired' && <div className="obs-sig-none">{t('rs.fmc.expired')}</div>}
                {state.status === 'empty' && <div className="obs-sig-none">{t('rs.fmc.empty')}</div>}
                {state.status === 'error' && <div className="obs-sig-none obs-wfd-error" role="alert">{t('rs.fmc.error', { message: state.message })}</div>}
                {state.status === 'ok' && children(state.rows)}
            </div>
        </div>
    );
}

/** 失败段颜色（与全插件错误色一致）。 */
const FAILED_COLOR = '#dc2626';

/** 柱顶 sum 的单位化显示（duration 卡 tooltip 口径：ms 整数、s 两位小数）。 */
function fmtSumOf(unit, v) {
    return unit === 's' ? `${v.toFixed(2)} s` : `${Math.round(v)} ${unit || ''}`.trim();
}

/** count 形态堆叠段：failedValues 命中 → 红段在柱底，其余 → service 色在上。
 *  仅 count 堆叠（定稿口径，见旧 §8/§15）：柱值与 status 分计同为次数才可相减；
 *  duration/sum 柱值为均值或量纲不同的值，status 只进 tooltip，失败可见性由同族 count 卡承担。 */
function segmentsOf(card, row) {
    if (card.shape !== 'count') return undefined;
    if (!row.splits) return undefined;
    const failed = row.splits
        .filter((s) => card.failedValues.includes(s.value))
        .reduce((a, s) => a + s.count, 0);
    const ok = row.value - failed;
    const segments = [];
    if (failed > 0) segments.push({ value: failed, color: FAILED_COLOR });
    if (ok > 0) segments.push({ value: ok, color: colorOf(row.service) });
    return segments;
}

/**
 * tooltip 组装（超集口径）：非类目、非状态 label 的原始值 + status 分计行 + count/sum/value。
 * status 行：count 形态恒带次数（`failed ×2 · success ×3`），其余形态单值直显、多值才带次数。
 */
function tipOf(metric, row) {
    const { card } = metric;
    const tip = [];
    for (const [k, v] of Object.entries(row.labels || {})) {
        if (!v) continue;
        tip.push({ k, v, long: String(v).length > 24 });
    }
    if (row.splits) {
        const v = row.splits
            .map((s) => (card.shape === 'count' || row.splits.length > 1 ? `${s.value} ×${s.count}` : s.value))
            .join(' · ');
        tip.push({ k: card.status, v });
    }
    if (row.count != null) tip.push({ k: 'count', v: String(row.count) });
    if (row.sum != null) tip.push({ k: 'sum', v: fmtSumOf(metric.unit, row.sum) });
    if (row.count == null && row.sum == null) {
        // sum / value 形态：柱值本身即观测值（轮次 / token 数）
        tip.push({
            k: 'value',
            v: card.format?.thousands ? Math.round(row.value).toLocaleString('en-US') : String(Math.round(row.value)),
        });
    }
    return tip;
}

/** 通用指标卡图：fetchMetricRows 输出 → ServiceBars 输入（截断 / 配色 / 堆叠由各自规则承担）。 */
function SpecBars({ metric, rows }) {
    const { card } = metric;
    const fmt = card.format || {};
    const services = [...new Set(rows.map((r) => r.service))];
    const srows = rows.map((r, i) => ({
        key: `${r.category.map((c) => c.value).join('|')}#${i}`, // 追加序号防同类目多序列 key 撞车
        title: r.category[0]?.value,
        service: r.service,
        labelLines: r.category.map((c) => truncateLabel(c.value)),
        value: r.value,
        segments: segmentsOf(card, r),
        tip: tipOf(metric, r),
    }));
    return (
        <ServiceBars
            caption={card.caption}
            legend={services.length > 1}
            integerTicks={fmt.integerTicks}
            decimals={fmt.decimals || null}
            thousands={fmt.thousands}
            rows={srows}
        />
    );
}

/**
 * 通用指标卡（Phase 2）：指标目录（metric-catalog.generated.js）的 card spec 驱动 ——
 * 取数走 fetchMetricRows（duration/count/sum/value 四种 shape，统一行结构），
 * 渲染走 ServiceBars；降级态（loading / expired / empty / error）由 FinalizedCard 承担。
 * 排序统一字典序；legend 规则 = 类目涉及 >1 个服务即显示；tooltip 为全维度超集口径。
 */
export function SpecMetricCard({ metric, task }) {
    const state = useRunMetric(task, (client, runId) => fetchMetricRows(client, runId, metric));
    return (
        <FinalizedCard metric={metric} state={state}>
            {(rows) => <SpecBars metric={metric} rows={rows} />}
        </FinalizedCard>
    );
}

/**
 * 视觉宽度：CJK（含全角标点）计 2、其余计 1——12px 字号下 ≈6.4px/单位。
 */
const visualWidth = (s) => [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
const isCJK = (c) => c && c.charCodeAt(0) > 0x2e80;

/**
 * 单行标签按类目槽宽换行：
 * 空格 / CJK 字间 / "…" / "·" 为自然断点，贪心取最大自然断点；
 * 无自然断点时硬切兜底。返回行数组（每行视觉宽 ≤ maxUnits）。
 */
function wrapLabelLine(line, maxUnits) {
    const s = String(line);
    if (visualWidth(s) <= maxUnits) return [s];
    let rest = [...s];
    const lines = [];
    while (rest.length) {
        // 能放下的最长前缀 k
        let w = 0;
        let k = 0;
        while (k < rest.length && w + (isCJK(rest[k]) ? 2 : 1) <= maxUnits) {
            w += isCJK(rest[k]) ? 2 : 1;
            k += 1;
        }
        if (k === 0) k = 1;                                  // 单字符超宽也强制至少放一个，防死循环
        if (k >= rest.length) {
            lines.push(rest.join(''));
            break;
        }
        // 在 [1..k] 内找最大自然断点 p（断点前为行、断点起为下行）
        let p = 0;
        for (let i = 1; i <= k; i++) {
            const prev = rest[i - 1];
            if (prev === ' ' || prev === '…' || prev === '·' || isCJK(prev)) p = i;
        }
        if (p === 0) p = k;                                  // 无自然断点，硬切
        lines.push(rest.slice(0, p).join('').trimEnd());
        rest = rest.slice(p);
        while (rest.length && rest[0] === ' ') rest = rest.slice(1);  // 跳过行首空格
    }
    return lines.length ? lines : [s];
}

/**
 * 竖向柱状图（零基线）。rows = [{ key, title?, service, labelLines, value, tip: [{ k, v, long? }] }]。
 * - 颜色 / legend 按 service；labelLines 为 x 轴标签（末行弱化样式）。
 * - 标签先经截断规则，再按类目槽宽动态换行（行数决定图高与底边距）。
 * - integerTicks = true 时 y 轴整数刻度（interval=1；值域过大时回退四分位刻度）。
 * - decimals = N 时柱顶数值与刻度按 N 位小数显示，默认整数。
 * - thousands = true 时柱顶数值千分位显示、y 轴刻度 k 缩写。
 * - rows[].segments = [{ value, color }] 时按段自底向上堆叠（柱高 = r.value 总数，
 *   零值段不渲染）；缺省渲染整根 service 色柱。
 */
function ServiceBars({ rows, caption, integerTicks = false, legend = false, decimals = null, thousands = false }) {
    const [hover, setHover] = useState(null);
    const w = 440;
    const slot = (w - 64) / Math.max(rows.length, 1);
    // 每行容量 =（槽宽 − 8px 邻距）/ 6.4px 每视觉单位，向下取整；截断后的标签按此换行
    const wrapUnits = Math.max(4, Math.floor((slot - 8) / 6.4));
    // 换行展开：保留"是否末行（service 弱化样式）"标记
    const barRows = rows.map((r) => {
        const src = r.labelLines || [''];
        const flat = [];
        src.forEach((l, li) => {
            for (const piece of wrapLabelLine(l, wrapUnits)) flat.push({ text: piece, svc: li === src.length - 1 });
        });
        return { ...r, _labels: flat };
    });
    const maxLines = Math.max(...barRows.map((r) => r._labels.length), 2);
    const h = 170 + (maxLines - 2) * 13;
    const padL = 52;
    const padR = 12;
    const padT = 20;
    const padB = 34 + (maxLines - 2) * 13;
    const max = Math.max(...barRows.map((r) => r.value), 1);
    const Y = (v) => padT + (1 - v / max) * (h - padT - padB);
    const barW = Math.min(slot * 0.55, 46);
    const fmtNum = (v) => {
        if (thousands) return v >= 1000 ? (v >= 10000 ? `${Math.round(v / 1000)}k` : `${(v / 1000).toFixed(1)}k`) : String(Math.round(v));
        if (decimals != null) return Number(v).toFixed(decimals);
        return String(Math.round(v));
    };
    const fmtBarLabel = (v) => (thousands ? Math.round(v).toLocaleString('en-US') : fmtNum(v));
    // 整数刻度：1..max（与 y 轴零基线共用 0 刻度）；max > 8 时柱太密，回退四分位刻度
    const intTicks = integerTicks && max <= 8;
    const ticks = intTicks
        ? Array.from({ length: Math.ceil(max) }, (_, i) => i + 1)
        : [0.25, 0.5, 0.75, 1].map((f) => max * f);
    const active = hover != null ? barRows[hover] : null;
    const legendServices = legend ? [...new Set(barRows.map((r) => r.service))] : [];
    return (
        <div className="obs-wfd-wrap">
            <div className="obs-wfd-caption">
                <span>{caption}</span>
                {legendServices.length > 0 && (
                    <div className="obs-wfd-legend">
                        {legendServices.map((s) => (
                            <span key={s}><i style={{ background: colorOf(s) }} />{shortService(s)}</span>
                        ))}
                    </div>
                )}
            </div>
            <svg viewBox={`0 0 ${w} ${h}`} className="obs-chart-svg" role="img" aria-label={caption}>
                {ticks.map((v) => (
                    <g key={v}>
                        <line x1={padL} y1={Y(v)} x2={w - padR} y2={Y(v)} stroke="rgba(127, 127, 127, 0.18)" strokeWidth="1" />
                        <text x={padL - 6} y={Y(v) + 3} textAnchor="end" className="obs-chart-ylabel">{intTicks ? v : fmtNum(v)}</text>
                    </g>
                ))}
                {/* y 轴零基线（非零基线会视觉失真） */}
                <line x1={padL} y1={Y(0)} x2={w - padR} y2={Y(0)} stroke="rgba(127, 127, 127, 0.4)" strokeWidth="1" />
                {barRows.map((r, i) => {
                    const cx = padL + slot * i + slot / 2;
                    const y = Y(r.value);
                    const n = r._labels.length;
                    // 堆叠段：segments 自底向上堆叠，零值段不渲染；缺省为整根 service 色柱
                    const segs = (r.segments && r.segments.length)
                        ? r.segments.filter((s) => s.value > 0)
                        : [{ value: r.value, color: colorOf(r.service) }];
                    let segAcc = 0;
                    return (
                        <g
                            key={r.key}
                            onMouseEnter={() => setHover(i)}
                            onMouseLeave={() => setHover(null)}
                        >
                            {segs.map((seg, si) => {
                                const yTop = Y(segAcc + seg.value);
                                const yBottom = Y(segAcc);
                                segAcc += seg.value;
                                return (
                                    <rect
                                        key={si} x={cx - barW / 2} y={yTop} width={barW}
                                        height={Math.max(yBottom - yTop, 1.5)} rx="3"
                                        fill={seg.color}
                                        opacity={hover == null || hover === i ? 0.85 : 0.4}
                                    />
                                );
                            })}
                            <text x={cx} y={y - 5} textAnchor="middle" className="obs-chart-barlabel">{fmtBarLabel(r.value)}</text>
                            {r._labels.map((label, li) => (
                                <text
                                    key={li}
                                    x={cx}
                                    y={h - 9 - (n - 1 - li) * 13}
                                    textAnchor="middle"
                                    className={label.svc ? 'obs-chart-xlabel obs-chart-xlabel-svc' : 'obs-chart-xlabel'}
                                >
                                    {label.text}
                                </text>
                            ))}
                        </g>
                    );
                })}
            </svg>
            {active && (
                <div
                    className="obs-wfd-tip"
                    style={{ left: `${((padL + slot * hover + slot / 2) / w) * 100}%` }}
                >
                    <div className="obs-wfd-tip-title">{active.title || active.service}</div>
                    {active.tip.map((t) => (
                        <div
                            key={t.k}
                            className={t.long ? 'obs-wfd-tip-type' : undefined}
                            title={t.long ? t.v : undefined}
                        >
                            {t.k} <b>{t.v}</b>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
