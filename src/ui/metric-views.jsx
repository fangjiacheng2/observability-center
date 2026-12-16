import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { getObsConfig } from '../lib/config';
import { periodBounds, periodKeyOf } from '../lib/period';
import { createObsClient } from '../services/obs-api';
import {
    METRIC_RETENTION_MS,
    fetchMetricHistograms,
    fetchMetricSeries,
    fetchWorkflowWindowHistogram,
    fetchWorkflowWindowCounts,
    gridLower,
    MISSING,
    dimValue,
    cascadePool,
    countGrid,
    attrWhitelist,
    dimTabLabel,
    bucketHeader,
    displayGrid,
    groupByDim,
    markColumnIndex,
} from '../services/prom-query';
import { rootWorkflowSpans } from '../lib/span';
import { niceMax, unitLabel, fmtTime } from '../lib/format';
import { metricDesc, t } from '../i18n';

/**
 * 三分类指标视图（docs/指标展示设计.md §4，metric-catalog 的 views spec 驱动）：
 *   workflow  → trace 判根 + 本体筛根 series → 单值 + 维度列表
 *   histogram → 每维度一个 tab（该维度做分组轴，其余聚合掉；直方图，桶列多时横向滚动）
 *               + 末位「维度筛选」tab（级联下钻，≥2 维才有）
 *   count     → 每维度一个 tab（直方图，x = 维度取值）+ 末位「维度筛选」tab（≥2 维才有：
 *               行选择 + 其余维度级联值指定 + 钉死切片的直方图）
 * 数据源：run 快照（prom-query loadRunSnapshot，run 窗口直读，12-08 起 native 单序列）。
 */

const STATUS_BLUE = '#2563eb';
const STATUS_RED = '#dc2626';
const STATUS_AMBER = '#d97706';

/**
 * 详情页窗口组件的周期上下文：{ type, key }（列表页周期看板在点开详情时的快照，
 * index.jsx openTask 里定格，MetricPromTab 处 provide）。窗口组件深处卡片第 5 层，
 * 用 context 免逐层穿 props。null = 无周期信息（mock 数据模式），窗口退化为最近 24h。
 */
export const WindowPeriodContext = createContext(null);

/** 当前周期上下文 → 窗口边界与缓存键（key 为空 = 初始态，取该粒度的当前周期）。 */
function useWindowBounds() {
    const period = useContext(WindowPeriodContext);
    return useMemo(() => {
        const type = period?.type || 'day';
        const key = period?.key || periodKeyOf(type, new Date());
        const { start, end } = periodBounds(type, key);
        return { from: start, to: end, periodKey: key };
    }, [period?.type, period?.key]);
}

/** 非状态维度的直方图系列色板（固定序，按维度取值排序依次取色）。 */
const SERIES_PALETTE = ['#2563eb', '#7c3aed', '#0891b2', '#059669', '#d97706', '#dc2626', '#db2777', '#65a30d', '#475569', '#9333ea'];

/** 维度取值（label 缺失 → MISSING，展示为「（无值）」占位，设计 §7）。 */
const displayValue = (v) => (v === MISSING ? t('rs.mv.noValue') : v);

/** 类目标签截断：len ≤ 22 原样，否则头 6 … 尾 15（保留可辨识的尾部，如 *_WAIMO_Package）。 */
const truncLabel = (s) => {
    const v = String(s ?? '');
    return v.length <= 22 ? v : `${v.slice(0, 6)}…${v.slice(-15)}`;
};

/** 语义色：failedValues 命中 → 红；枚举已知（或无枚举）→ 蓝；枚举外未知值 → 琥珀。 */
function statusColor(value, metric, statusLabel) {
    if (metric.card?.failedValues?.includes(value)) return STATUS_RED;
    const attr = (metric.attributes || []).find((a) => String(a.otel || '').replace(/\./g, '_') === statusLabel);
    const known = attr?.values;
    if (Array.isArray(known) && known.length && !known.includes(value)) return STATUS_AMBER;
    return STATUS_BLUE;
}

/* ---------------- 取数状态机（同 finalized-metric-cards 口径） ---------------- */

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

/** 卡片外壳：名称 + 类型 + 含义 + loading/过期/空/错误态。 */
function CardShell({ metric, state, children, extra }) {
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
            {extra}
        </div>
    );
}

/* ---------------- 通用小件 ---------------- */

function TabBar({ tabs, active, onChange }) {
    return (
        <div className="obs-mv-tabs" role="tablist">
            {tabs.map((tb) => (
                <button key={tb.key} type="button" role="tab" aria-selected={active === tb.key} title={tb.label}
                    className={`obs-mv-tab${active === tb.key ? ' obs-mv-tab-on' : ''}`}
                    onClick={() => onChange(tb.key)}>{tb.label}</button>
            ))}
        </div>
    );
}

/**
 * 级联下拉（histogram 筛选 tab / count 角色分配 tab 共用）：按 dims 顺序取值域，前面选择过滤后面选项，
 * 默认取联动后第一个值（避免维度相关时空切片，设计 §4.2）。
 * 纯逻辑在 prom-query 的 cascadePool（供单测锚定）；dims 只传筛选维度。
 */
function useCascade(entries, dims) {
    const [userSel, setUserSel] = useState({});
    const { domains, filtered } = cascadePool(entries, dims, userSel);
    const set = (label, value) => setUserSel((s) => ({ ...s, [label]: value }));
    return { selects: domains, set, filtered };
}

/** 柱图绘图区高度（px）：柱高与网格线共用同一标度映射。 */
const PLOT_H = 60;

/** 柱高（px）：按 scaleMax 比例映射到绘图区（与网格线同一标度），0 值 2px 占位。 */
const barHeight = (c, scaleMax) => (c > 0 ? Math.max(2, Math.round((c / scaleMax) * (PLOT_H - 2))) : 2);

/** 直方图横向滚动区里每列的最小宽度（px）：bar 12px + 组间距 + 11px 标签的呼吸位。 */
const BAR_COL_MIN = 36;

/** 水平网格线 + 刻度：0 / 半档 / 满档，线高按 scaleMax 比例（主题无关半透明），yUnit 为顶部轴单位。
 *  半档不取整（标度 5 时显示 2.5），三条线间距均匀、位置与标签自洽。 */
function GridLines({ scaleMax, yUnit }) {
    const ticks = [0, scaleMax / 2, scaleMax];
    return (
        <div className="obs-mv-grid">
            {yUnit && <span className="obs-mv-gridunit">{yUnit}</span>}
            {ticks.map((tk) => (
                <div key={tk} className="obs-mv-gridline" style={{ bottom: `${(tk / scaleMax) * 100}%` }}>
                    <span className="obs-mv-gridtick">{tk}</span>
                </div>
            ))}
        </div>
    );
}

/** 分组柱图（直方图（维度 tab / 筛选 tab）、count 柱状形态、24h 窗口直方图共用）。
 *  columns: [{ id, label, labelTitle?, title? }]，series: [{ key, color, cells: Map<id, value> }]，
 *  列的标签 / tooltip 由调用方生成（直方图传桶下界，count 传类目）；
 *  yUnit 顶部 y 轴单位，xUnit 尾部 x 轴单位 chip；series key 为空串时不进 tooltip。
 *  highlightId（可选）= 命中列 id：该列柱子琥珀色 + 标签加粗（24h 直方图标记本 run 所在桶）。
 *  绘图区最小宽度按「列数 × 单列最小宽」计，单列宽随系列数放大（每系列 12px 柱 + 1px 间距）：
 *  列是 min-width:0 的 flex 项，宽度算少了列会被压到比柱组窄，柱子越列溢出、相邻桶重叠。 */
function GroupedBars({ columns, series, yUnit, xUnit, highlightId }) {
    const maxCount = Math.max(1, ...series.flatMap((s) => columns.map((c) => s.cells.get(c.id) || 0)));
    const scaleMax = niceMax(maxCount);
    const colW = Math.max(BAR_COL_MIN, series.length * 13 + 4);
    const minW = 28 + columns.length * colW + Math.max(0, columns.length - 1) * 10 + 34;
    return (
        <div className="obs-mv-chart" style={{ minWidth: `${minW}px` }}>
            <GridLines scaleMax={scaleMax} yUnit={yUnit} />
            <div className="obs-mv-bars">
                {columns.map((col) => {
                    const tip = series.filter((s) => s.key).map((s) => `${displayValue(s.key)}: ${s.cells.get(col.id) || 0}`).join(' / ');
                    const hl = highlightId != null && highlightId === col.id;
                    return (
                        <div key={col.id} className="obs-mv-barcol" title={[col.title, tip].filter(Boolean).join(' ')}>
                            <div className="obs-mv-bargroup">
                                {series.map((s) => {
                                    const c = s.cells.get(col.id) || 0;
                                    return (
                                        <div key={s.key} className="obs-mv-barwrap">
                                            {c > 0 && <span className="obs-mv-bar-num">{Math.round(c)}</span>}
                                            <div className="obs-mv-bar" style={{ height: `${barHeight(c, scaleMax)}px`, background: hl ? STATUS_AMBER : s.color, opacity: c ? 1 : 0.45 }} />
                                        </div>
                                    );
                                })}
                            </div>
                            <div className={hl ? 'obs-mv-barlabel obs-mv-barlabel-hl' : 'obs-mv-barlabel'} title={col.labelTitle}>{col.label}</div>
                        </div>
                    );
                })}
                {xUnit && <span className="obs-mv-unit">{xUnit}</span>}
            </div>
        </div>
    );
}

function Legend({ items }) {
    if (!items.length) return null;
    return (
        <div className="obs-mv-legend">
            {items.map((it) => (
                <span key={it.key} className="obs-mv-legend-item">
                    <span className="obs-mv-dot" style={{ background: it.color }} />
                    {displayValue(it.key)}
                </span>
            ))}
        </div>
    );
}

/* ---------------- 第二类：histogram 维度 tab（直方图） ---------------- */

function HistogramViewsCard({ metric, task }) {
    const state = useRunMetric(task, (client, runId) => fetchMetricHistograms(client, runId, metric));
    const dimTabs = useMemo(() => metric.views.dropdowns.map((label) => ({ key: label, label: dimTabLabel(metric, label) })), [metric]);
    const hasFilter = metric.views.dropdowns.length >= 2;
    const tabs = [...dimTabs, ...(hasFilter ? [{ key: 'filter', label: t('rs.mv.tabFilter') }] : [])];
    const [tab, setTab] = useState(dimTabs[0]?.key);
    return (
        <CardShell metric={metric} state={state}>
            {(rows) => (
                <>
                    <TabBar tabs={tabs} active={tab} onChange={setTab} />
                    <div className="obs-mv-tabbody">
                        {dimTabs.map((dt) => tab === dt.key && <DimTab key={dt.key} rows={rows} metric={metric} dim={dt.key} />)}
                        {tab === 'filter' && <FilterTab rows={rows} metric={metric} />}
                    </div>
                </>
            )}
        </CardShell>
    );
}

/** 维度 tab：该维度做分组轴、其余维度聚合掉；直方图（x = duration 桶，系列 = 维度取值）。
 *  状态维度 tab 系列沿用语义色（statusColor），非状态维度用 SERIES_PALETTE；
 *  桶列/系列多时绘图区最小宽度放大（GroupedBars 内部计算），外层横向滚动，柱不压扁也不越列。 */
function DimTab({ rows, metric, dim }) {
    const { width, cells } = useMemo(() => displayGrid(rows.map((r) => r.buckets)), [rows]);
    const colIdxs = useMemo(() => [...cells.keys()].sort((a, b) => a - b), [cells]);
    const groups = useMemo(() => groupByDim(rows, dim, width), [rows, dim, width]);
    const keys = useMemo(() => [...groups.keys()].sort((a, b) => (a < b ? -1 : 1)), [groups]);
    // 维度定义了但本 run 全部序列都缺该标签（全 MISSING）→ 不画图：柱状分布会伪装成"叫『无值』的实体的真实分布"。
    if (keys.length && keys.every((k) => k === MISSING)) return <div className="obs-sig-none">{t('rs.mv.noDimValues')}</div>;
    const isStatus = metric.views.status === dim;
    const series = keys.map((k, i) => ({
        key: k,
        color: isStatus ? statusColor(k, metric, dim) : SERIES_PALETTE[i % SERIES_PALETTE.length],
        cells: groups.get(k),
    }));
    if (!colIdxs.length) return <div className="obs-sig-none">{t('rs.mv.noBuckets')}</div>;
    const columns = colIdxs.map((idx) => {
        const label = bucketHeader(gridLower(idx, width));
        return { id: idx, label, title: `[${label} ${unitLabel(metric.unit, t)} …]` };
    });
    return (
        <div className="obs-mv-panel">
            <Legend items={series.map((s) => ({ key: s.key, color: s.color }))} />
            <div className="obs-mv-bars-scroll">
                <GroupedBars columns={columns} series={series} yUnit={t('rs.mv.yUnit')} xUnit={unitLabel(metric.unit, t)} />
            </div>
        </div>
    );
}

/** 维度筛选 tab：全维度级联下拉 + 筛后切片分组柱（不聚合，下钻）。 */
function FilterTab({ rows, metric }) {
    const { selects, set, filtered } = useCascade(rows, metric.views.dropdowns);
    const statusLabel = metric.views.status;
    const { width, cells } = useMemo(() => displayGrid(filtered.map((r) => r.buckets)), [filtered]);
    const colIdxs = [...cells.keys()].sort((a, b) => a - b);
    const series = useMemo(() => {
        const g = new Map();
        for (const r of filtered) {
            const key = statusLabel ? dimValue(r.m, statusLabel) : t('rs.mv.allObs');
            const s = g.get(key) || { key, cells: new Map() };
            for (const b of r.buckets) {
                const idx = Math.floor(Math.log2(b.lower) / (width || 1));
                s.cells.set(idx, (s.cells.get(idx) || 0) + b.count);
            }
            g.set(key, s);
        }
        return [...g.values()].sort((a, b) => (a.key < b.key ? -1 : 1))
            .map((s) => ({ ...s, color: statusLabel ? statusColor(s.key, metric, statusLabel) : STATUS_BLUE }));
    }, [filtered, width]);
    const columns = colIdxs.map((idx) => {
        const label = bucketHeader(gridLower(idx, width));
        return { id: idx, label, title: `[${label} ${unitLabel(metric.unit, t)} …]` };
    });
    return (
        <div className="obs-mv-panel">
            <div className="obs-mv-filters">
                {selects.map((s) => (
                    <label key={s.label} className="obs-mv-filter">
                        <span className="obs-mv-filter-label" title={s.label}>{dimTabLabel(metric, s.label)}</span>
                        <select value={s.value} onChange={(e) => set(s.label, e.target.value)}>
                            {s.values.map((v) => <option key={v} value={v}>{displayValue(v)}</option>)}
                        </select>
                    </label>
                ))}
            </div>
            {colIdxs.length ? (
                <div className="obs-mv-bars-scroll">
                    <GroupedBars columns={columns} series={series} yUnit={t('rs.mv.yUnit')} xUnit={unitLabel(metric.unit, t)} />
                </div>
            ) : <div className="obs-sig-none">{t('rs.mv.emptySlice')}</div>}
        </div>
    );
}

/* ---------------- 第三类：count 维度 tab + 维度筛选（行选择 + 值指定） ---------------- */

/** 筛选 tab 的默认行维度：目录规则（views.row，无非状态维度时取第一个维度）。 */
function defaultRow(metric) {
    return metric.views.row || metric.views.dropdowns[0] || null;
}

/** 维度 tab：每维度一页（直方图，x = 维度取值，其余聚合掉）+ 末位「维度筛选」tab（≥2 维才有）：
 *  行选择器（规则默认 + 人工可换）+ 其余维度级联值指定 + 钉死切片的直方图。 */
function CountViewsCard({ metric, task }) {
    const state = useRunMetric(task, (client, runId) => fetchMetricSeries(client, runId, metric));
    const dimTabs = useMemo(() => metric.views.dropdowns.map((label) => ({ key: label, label: dimTabLabel(metric, label) })), [metric]);
    const hasFilter = metric.views.dropdowns.length >= 2;
    const tabs = [...dimTabs, ...(hasFilter ? [{ key: 'filter', label: t('rs.mv.tabFilter') }] : [])];
    const [tab, setTab] = useState(dimTabs[0]?.key);
    return (
        <CardShell metric={metric} state={state}>
            {(rows) => (
                <>
                    <TabBar tabs={tabs} active={tab} onChange={setTab} />
                    <div className="obs-mv-tabbody">
                        {dimTabs.map((dt) => tab === dt.key && <CountDimTab key={dt.key} rows={rows} metric={metric} dim={dt.key} />)}
                        {tab === 'filter' && <CountFilterTab rows={rows} metric={metric} />}
                    </div>
                </>
            )}
        </CardShell>
    );
}

/** count 维度 tab：只画直方图（x = 该维度取值，y = 计数），单系列；数据 = countGrid 的 rowTotals。
 *  取值多时横向滚动（每列最小宽度，柱不压扁）。 */
function CountDimTab({ rows, metric, dim }) {
    const { rowKeys, rowTotals } = useMemo(() => countGrid(rows, dim, null), [rows, dim]);
    // 维度定义了但本 run 全部序列都缺该标签（全 MISSING）→ 空态，不画单柱"（无值）"。
    if (rowKeys.length && rowKeys.every((k) => k === MISSING)) return <div className="obs-sig-none">{t('rs.mv.noDimValues')}</div>;
    return (
        <div className="obs-mv-panel">
            <div className="obs-mv-bars-scroll">
                <GroupedBars
                    columns={rowKeys.map((rk) => ({
                        id: rk,
                        label: truncLabel(displayValue(rk)),
                        labelTitle: displayValue(rk),
                        title: `${displayValue(rk)} · ${rowTotals.get(rk) || 0}`,
                    }))}
                    series={[{ key: '', color: STATUS_BLUE, cells: rowTotals }]}
                    yUnit={unitLabel(metric.unit, t) || t('rs.mv.yUnit')}
                />
            </div>
        </div>
    );
}

/** count 筛选 tab：行选择器（x 轴维度，规则默认 + 人工可换）+ 其余维度级联值指定 +
 *  直方图（x = 行维度取值，柱值 = 钉死切片的本体值求和，countGrid 的 rowTotals）。 */
function CountFilterTab({ rows, metric }) {
    const dims = metric.views.dropdowns;
    const [rowDim, setRowDim] = useState(() => defaultRow(metric));
    const filterDims = useMemo(() => dims.filter((l) => l !== rowDim), [dims, rowDim]);
    const { selects, set, filtered } = useCascade(rows, filterDims);
    const { rowKeys, rowTotals } = useMemo(() => countGrid(filtered, rowDim, null), [filtered, rowDim]);
    // 类目维度本 run 全缺标签 → 空态（同维度 tab 口径）。
    if (rowKeys.length && rowKeys.every((k) => k === MISSING)) return <div className="obs-sig-none">{t('rs.mv.noDimValues')}</div>;
    return (
        <div className="obs-mv-panel">
            <div className="obs-mv-catsel">
                <span className="obs-mv-catsel-label">{t('rs.mv.categoryDim')}</span>
                <select value={rowDim} onChange={(e) => setRowDim(e.target.value)}>
                    {dims.map((l) => <option key={l} value={l}>{dimTabLabel(metric, l)}</option>)}
                </select>
            </div>
            <div className="obs-mv-filters">
                {selects.map((s) => (
                    <label key={s.label} className="obs-mv-filter">
                        <span className="obs-mv-filter-label" title={s.label}>{dimTabLabel(metric, s.label)}=</span>
                        <select value={s.value} onChange={(e) => set(s.label, e.target.value)}>
                            {s.values.map((v) => <option key={v} value={v}>{displayValue(v)}</option>)}
                        </select>
                    </label>
                ))}
            </div>
            <div className="obs-mv-bars-scroll">
                <GroupedBars
                    columns={rowKeys.map((rk) => ({
                        id: rk,
                        label: truncLabel(displayValue(rk)),
                        labelTitle: displayValue(rk),
                        title: `${displayValue(rk)} · ${rowTotals.get(rk) || 0}`,
                    }))}
                    series={[{ key: '', color: STATUS_BLUE, cells: rowTotals }]}
                    yUnit={unitLabel(metric.unit, t) || t('rs.mv.yUnit')}
                />
            </div>
        </div>
    );
}

/* ---------------- 第一类：workflow 根值 ---------------- */

const WF_TYPE_TAG = 'gen_ai.agent.a2at.workflow.type';
const WF_TYPE_LABEL = 'gen_ai_agent_a2at_workflow_type';
const WF_STATUS_LABEL = 'gen_ai_agent_a2at_workflow_status';
const WF_AUTO_LABEL = 'gen_ai_agent_a2at_workflow_automated';

/** workflow 状态胶囊：指标标签值是数据键（completed/failed/running/cancelled），
 *  用户词汇统一到列表页口径（同一条工作流执行，列表叫「成功」这里也叫「成功」）——
 *  completed→common.status.success，failed/cancelled 复用现有键，running 为标签生命周期值新增一键。 */
const WF_STATUS_PILLS = {
    completed: 'common.status.success',
    failed: 'common.status.failed',
    running: 'rs.mv.wfStatus.running',
    cancelled: 'common.status.cancelled',
};
const statusPillClass = (v) => (v === 'completed' ? 'obs-pill-ok' : v === 'failed' ? 'obs-pill-err' : v === 'running' ? 'obs-pill-warn' : 'obs-pill-neutral');
const statusPillText = (v) => (WF_STATUS_PILLS[v] ? t(WF_STATUS_PILLS[v]) : displayValue(v));

/** automated 胶囊：复用列表页「自动化」列的文案键与配色。 */
const autoPillKey = (v) => (v === 'true' ? 'common.auto.full' : v === 'false' ? 'common.auto.manual' : 'common.auto.unreported');
const autoPillClass = (v) => (v === 'true' ? 'obs-pill-ok' : v === 'false' ? 'obs-pill-warn' : 'obs-pill-neutral');

/** series 标签字典序键（根值匹配的确定性排序，服务端返回顺序不构成契约）。 */
const labelKey = (m) => Object.entries(m || {}).map(([k, v]) => `${k}=${v}`).sort().join('|');

function WorkflowViewsCard({ metric, task }) {
    const isDuration = metric.type === 'histogram';
    const state = useRunMetric(task, (client, runId) => (isDuration
        ? fetchMetricHistograms(client, runId, metric)
        : fetchMetricSeries(client, runId, metric)));
    const spans = task?.trace?.spans;
    return (
        <CardShell metric={metric} state={state}>
            {(rows) => <WorkflowBody rows={rows} metric={metric} spans={spans} />}
        </CardShell>
    );
}

function WorkflowBody({ rows, metric, spans }) {
    const roots = rootWorkflowSpans(spans);
    const isDuration = metric.type === 'histogram';
    if (!roots.length) return <div className="obs-sig-none">{t('rs.mv.noRoot')}</div>;
    // 维度白名单：只展示 catalog 定义的业务维度（type/status/automated），
    // 滤掉 __name__/job/service_name 及 Collector/SDK 注入的 instance、otel_* 等非业务标签。
    const allowedLabels = attrWhitelist(metric);
    const sortedRows = [...rows].sort((a, b) => {
        const ka = labelKey(a.m), kb = labelKey(b.m);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    // count 卡在根值面板之后追加 24h 热力图区块（卡级，跨全部根/类型）；duration 的 24h 区块在根面板内。
    // 根的 {type, status} 集合传给热力图做表头高亮（本工作流所在行列）。
    const rootHighlights = [];
    return (
        <>
            {roots.map((root) => {
        const rootType = String(root.tags[WF_TYPE_TAG] ?? '');
        // type 候选全部纳入聚合。span 的 workflow.status 是生命周期值（running），
        // 与序列的终态 status 标签不同源，不能作精确匹配键（run trace 实测验证）。
        const candidates = sortedRows.filter((r) => String((r.m || {})[WF_TYPE_LABEL] ?? '') === rootType);
        // duration：候选聚合 Σsum/Σcount（单 series 单观测时即本体值）；count：本体值求和。
        // 本体无对应 series 时用根 span 时长兜底（设计 §4.1 第 5 条）。
        const fromSpan = !candidates.length;
        let value;
        if (isDuration) {
            const count = candidates.reduce((a, r) => a + (r.count || 0), 0);
            const sum = candidates.reduce((a, r) => a + (r.sum || 0), 0);
            value = count ? sum / count : root.durationMs / 1000;
        } else {
            value = candidates.length ? candidates.reduce((a, r) => a + (r.value || 0), 0) : 1;
        }
        const dims = candidates[0]?.m || {};
        const dimEntries = Object.entries(dims).filter(([k]) => allowedLabels.includes(k));
        // count 卡保留三维度：status / automated 胶囊与根值同行（省纵向空间），type 保持 k/v 行。
        // duration 卡不展示维度：type 已由 24h 区块（「同类型」）表达，status/automated 与 count 卡信息重复。
        const showDims = !isDuration;
        const pick = (label) => dimEntries.find(([k]) => k === label)?.[1];
        const statusVal = pick(WF_STATUS_LABEL);
        const autoVal = pick(WF_AUTO_LABEL);
        const restEntries = dimEntries.filter(([k]) => k !== WF_STATUS_LABEL && k !== WF_AUTO_LABEL);
        const service = candidates[0]?.m?.service_name;
        rootHighlights.push({ type: rootType, status: statusVal != null ? String(statusVal) : null });
        return (
            <div key={root.spanID} className="obs-mv-panel">
                <div className="obs-mv-root-head">
                    <span className="obs-mv-root-value">
                        {isDuration ? (metric.unit === 's' ? `${value.toFixed(2)} s` : `${Math.round(value)} ms`) : `${value}`}
                        {fromSpan && <span className="obs-mv-root-src">{t('rs.mv.rootFromSpan')}</span>}
                    </span>
                    {showDims && statusVal != null && (
                        <span className={`obs-pill obs-pill-sm ${statusPillClass(String(statusVal))}`} title={WF_STATUS_LABEL}>{statusPillText(String(statusVal))}</span>
                    )}
                    {showDims && autoVal != null && (
                        <span className={`obs-pill obs-pill-sm ${autoPillClass(String(autoVal))}`} title={WF_AUTO_LABEL}>{t(autoPillKey(String(autoVal)))}</span>
                    )}
                </div>
                {showDims && (
                    <div className="obs-mv-attrs">
                        {restEntries.map(([k, v]) => (
                            <div key={k} className="obs-mv-attr"><span className="obs-mv-attr-k">{k}</span><span className="obs-mv-attr-v">{String(v)}</span></div>
                        ))}
                        {!dimEntries.length && <div className="obs-mv-attr"><span className="obs-mv-attr-k">{WF_TYPE_LABEL}</span><span className="obs-mv-attr-v">{rootType}</span></div>}
                    </div>
                )}
                {isDuration && service && <WorkflowWindow24h metric={metric} service={service} type={rootType} markValue={value} />}
            </div>
        );
            })}
            {!isDuration && <WorkflowWindowCounts highlights={rootHighlights} />}
        </>
    );
}

/** workflow.count 的周期窗口热力图（卡级，堆叠在根值面板之后）：类型 × 状态数量分布，
 *  automated / job 聚合掉；不传 service = 跨全部服务查询（后端已支持）。
 *  窗口 = 列表页选中周期（context 快照，见 WindowPeriodContext）：过去周期完整闭合、
 *  当前周期截到当下。highlights = 根的 {type, status} 集合：命中表头高亮（蓝，同 tab 激活色系）。
 *  表头词汇口径（刻意与根面板胶囊并存）：胶囊走用户词汇（「成功」，列表页口径，
 *  见 WF_STATUS_PILLS）；热力图行列头用 Prom label 原始值（completed / 类型串，
 *  与跨 run 聚合数据层对账口径一致），tooltip 放完整原始值。 */
function WorkflowWindowCounts({ highlights = [] }) {
    const { from, to, periodKey } = useWindowBounds();
    const hlTypes = new Set(highlights.map((h) => h.type));
    const hlStatuses = new Set(highlights.map((h) => h.status).filter(Boolean));
    const [state, setState] = useState({ status: 'loading' });
    useEffect(() => {
        let alive = true;
        setState({ status: 'loading' });
        fetchWorkflowWindowCounts(createObsClient(getObsConfig()), { typeLabel: WF_TYPE_LABEL, statusLabel: WF_STATUS_LABEL, from, to, periodKey })
            .then((r) => { if (alive) setState(r.cells.size ? { status: 'ok', ...r } : { status: 'empty' }); })
            .catch((e) => { if (alive) setState({ status: 'error', message: e?.message || String(e) }); });
        return () => { alive = false; };
    }, [from, to, periodKey]);
    const maxCell = state.status === 'ok' ? Math.max(1, ...[...state.cells.values()]) : 1;
    return (
        <div className="obs-mv-wf24h">
            <div className="obs-mv-wf24h-head">
                <span className="obs-mv-wf24h-title">{t('rs.mv.wfCntTitle')}</span>
                {state.status === 'ok' && (
                    <span className="obs-mv-wf24h-range" title={`${state.from} ~ ${state.to}`}>
                        {fmtTime(state.from).slice(0, -3)} ~ {fmtTime(state.to).slice(0, -3)}
                    </span>
                )}
            </div>
            {state.status === 'loading' && <div className="obs-mv-wf24h-stats">{t('rs.mv.wfCntLoading')}</div>}
            {state.status === 'empty' && <div className="obs-mv-wf24h-stats">{t('rs.mv.wfCntEmpty')}</div>}
            {state.status === 'error' && <div className="obs-mv-wf24h-stats obs-wfd-error" role="alert">{t('rs.fmc.error', { message: state.message })}</div>}
            {state.status === 'ok' && (
                <div className="obs-mv-table-scroll">
                    <table className="obs-mv-table">
                        <thead>
                            <tr>
                                <th className="obs-mv-rowhead">{t('rs.mv.wfCntRowHead')}</th>
                                {state.types.map((ty) => (
                                    <th key={ty} title={ty} className={hlTypes.has(ty) ? 'obs-mv-th-hl' : undefined}>{truncLabel(ty)}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {state.statuses.map((st) => (
                                <tr key={st}>
                                    <td className={hlStatuses.has(st) ? 'obs-mv-rowhead obs-mv-th-hl' : 'obs-mv-rowhead'} title={st}>{truncLabel(st)}</td>
                                    {state.types.map((ty) => {
                                        const v = state.cells.get(`${ty}|${st}`) || 0;
                                        const alpha = v ? 0.12 + 0.6 * (v / maxCell) : 0;
                                        return (
                                            <td key={ty} className="obs-mv-cell"
                                                title={`${st} · ${ty} · ${Math.round(v)}`}
                                                style={{ background: v ? `rgba(37, 99, 235, ${alpha})` : undefined }}>
                                                {v ? Math.round(v) : <span className="obs-mv-zero">—</span>}
                                            </td>
                                        );
                                    })}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}

/** workflow.duration 的 24h 窗口直方图（堆叠在根值面板下）：
 *  数据 = /metrics/window 的 workflowDuration（按根 type 过滤、跨组求和，60s TTL 缓存）；
 *  桶缺失时（接口尚未实现窗口差值）降级为「执行 N 次 · 平均 X s」统计行；时间窗展示给用户。 */

/** 统计行数值强调：i18n 占位符先替换为哨兵字符，再按哨兵切段渲染——
 *  数字段套 obs-mv-wf24h-num（14px/700），中英文语序（「执行 3 次」/ "3 executions"）均正确。 */
const STATS_NUM = '\u0001';
const STATS_AVG = '\u0002';
function statsLine(template, n, avg) {
    const parts = [];
    let rest = template;
    let key = 0;
    while (rest) {
        const m = rest.match(/[\u0001\u0002]/);
        if (!m) { parts.push(<span key={key++}>{rest}</span>); break; }
        if (m.index > 0) parts.push(<span key={key++}>{rest.slice(0, m.index)}</span>);
        parts.push(<span key={key++} className="obs-mv-wf24h-num">{m[0] === STATS_NUM ? n : avg}</span>);
        rest = rest.slice(m.index + 1);
    }
    return parts;
}

/** workflow.duration 的周期窗口直方图（堆叠在根值面板下）：
 *  窗口 = 列表页选中周期（context 快照，见 WindowPeriodContext），过去周期完整闭合、
 *  当前周期截到当下。数据 = /metrics/window 的 workflowDuration（按根 type 过滤、
 *  跨组求和，缓存键带周期键）；桶缺失时（接口未实现窗口差值 / 部分缺桶）降级为
 *  「执行 N 次 · 平均 X s」统计行；时间窗展示给用户。 */
function WorkflowWindow24h({ metric, service, type, markValue }) {
    const { from, to, periodKey } = useWindowBounds();
    const [state, setState] = useState({ status: 'loading' });
    useEffect(() => {
        let alive = true;
        setState({ status: 'loading' });
        fetchWorkflowWindowHistogram(createObsClient(getObsConfig()), { service, type, typeLabel: WF_TYPE_LABEL, from, to, periodKey })
            .then((r) => { if (alive) setState(r.count > 0 ? { status: 'ok', ...r } : { status: 'empty' }); })
            .catch((e) => { if (alive) setState({ status: 'error', message: e?.message || String(e) }); });
        return () => { alive = false; };
    }, [service, type, from, to, periodKey]);
    return (
        <div className="obs-mv-wf24h">
            <div className="obs-mv-wf24h-head">
                <span className="obs-mv-wf24h-title">{t('rs.mv.wfTitle')}</span>
                {state.status === 'ok' && (
                    <span className="obs-mv-wf24h-range" title={`${state.from} ~ ${state.to}`}>
                        {fmtTime(state.from).slice(0, -3)} ~ {fmtTime(state.to).slice(0, -3)}
                    </span>
                )}
            </div>
            {state.status === 'loading' && <div className="obs-mv-wf24h-stats">{t('rs.mv.wfLoading')}</div>}
            {state.status === 'empty' && <div className="obs-mv-wf24h-stats">{t('rs.mv.wfEmpty')}</div>}
            {state.status === 'error' && <div className="obs-mv-wf24h-stats obs-wfd-error" role="alert">{t('rs.fmc.error', { message: state.message })}</div>}
            {state.status === 'ok' && (state.buckets && state.buckets.length
                ? <WindowBars buckets={state.buckets} metric={metric} markValue={markValue} />
                : (
                    <div className="obs-mv-wf24h-stats">
                        {statsLine(t('rs.mv.wfStats', { n: STATS_NUM, avg: STATS_AVG }), Math.round(state.count), (state.sum / state.count).toFixed(2))}
                    </div>
                ))}
        </div>
    );
}

/** 24h 窗口桶 → 单系列直方图（复用 displayGrid 粗化与 GroupedBars，口径同维度 tab 直方图）。
 *  fetchWorkflowWindowHistogram 返回对象桶（{lower, upper, count}），与 displayGrid 契约一致；
 *  系列 cells 直接用 displayGrid 的归并结果，列 id 与数据 key 同源（同为网格 idx）。
 *  markValue = 本 run 的耗时 s：markColumnIndex（prom-query，桶下界映射，供单测锚定）
 *  定位列，命中列琥珀柱 + 迷你图例；不在图内不高亮。 */
function WindowBars({ buckets, metric, markValue }) {
    const { width, cells } = useMemo(() => displayGrid([buckets]), [buckets]);
    const colIdxs = useMemo(() => [...cells.keys()].sort((a, b) => a - b), [cells]);
    const markIdx = markColumnIndex(buckets, markValue, width);
    const highlightId = markIdx != null && cells.has(markIdx) ? markIdx : null;
    if (!colIdxs.length) return null;
    const columns = colIdxs.map((idx) => {
        const label = bucketHeader(gridLower(idx, width));
        return { id: idx, label, title: `[${label} ${unitLabel(metric.unit, t)} …]` };
    });
    return (
        <>
            <div className="obs-mv-bars-scroll">
                <GroupedBars columns={columns} series={[{ key: '', color: STATUS_BLUE, cells }]} yUnit={t('rs.mv.yUnit')} xUnit={unitLabel(metric.unit, t)} highlightId={highlightId} />
            </div>
            {highlightId != null && (
                <div className="obs-mv-wf24h-mark">
                    <span className="obs-mv-dot" style={{ background: STATUS_AMBER }} />
                    {t('rs.mv.wf24hMark')}
                </div>
            )}
        </>
    );
}

/* ---------------- 顶层路由 ---------------- */

export function MetricViewsCard({ metric, task }) {
    const views = metric.views;
    if (!views) return null;
    if (views.class === 'workflow') return <WorkflowViewsCard metric={metric} task={task} />;
    if (views.class === 'count') return <CountViewsCard metric={metric} task={task} />;
    return <HistogramViewsCard metric={metric} task={task} />;
}
