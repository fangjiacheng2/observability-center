import React, { useEffect, useMemo, useState } from 'react';
import { getObsConfig } from '../lib/config';
import { createObsClient } from '../services/obs-api';
import {
    METRIC_RETENTION_MS,
    fetchMetricHistograms,
    fetchMetricSeries,
    bucketGridCells,
    gridLower,
    MISSING,
    dimValue,
    cascadePool,
    countGrid,
} from '../services/prom-query';
import { rootWorkflowSpans } from '../lib/span';
import { niceMax, unitLabel } from '../lib/format';
import { metricDesc, t } from '../i18n';

/**
 * 三分类指标视图（docs/指标展示设计.md §4，metric-catalog 的 views spec 驱动）：
 *   workflow  → trace 判根 + 本体筛根 series → 单值 + 维度列表
 *   histogram → 三 tab：热力图（min-scale 网格聚合）/ 状态直方图（无状态缺省）/ 维度筛选
 *   count     → 维度角色分配器（行 / 列 / 筛选），格值 = counter 本体值
 * 数据源：run 快照（prom-query loadRunSnapshot，run 窗口直读，12-08 起 native 单序列）。
 */

const STATUS_BLUE = '#2563eb';
const STATUS_RED = '#dc2626';
const STATUS_AMBER = '#d97706';

/** 维度取值（label 缺失 → MISSING，展示为「（无值）」占位，设计 §7）。 */
const displayValue = (v) => (v === MISSING ? t('rs.mv.noValue') : v);

/** 类目标签截断（同 finalized-metric-cards 口径：len ≤ 9 原样，否则头 2 … 尾 6）。 */
const truncLabel = (s) => {
    const v = String(s ?? '');
    return v.length <= 9 ? v : `${v.slice(0, 2)}…${v.slice(-6)}`;
};

/** 桶列头：下边界显示层取整（数据不动，设计 §4.2）。 */
function bucketHeader(lower) {
    const num = lower >= 10000 ? `${Math.round(lower / 1000)}k` : lower >= 100 ? Math.round(lower) : Math.round(lower * 10) / 10;
    return `≥${num}`;
}

/**
 * 显示网格：bucketGridCells（min-scale 归并）之上按列数上限逐级粗化。
 * 粗化 = 格宽 ×2（native 网格族降一档，2^(k/32) 与 2^(k/16) 边界嵌套），
 * 归并即相邻格计数相加——无损、确定性、跨 run 稳定（上限固定 MAX_COLS）。
 */
const MAX_COLS = 10;

function displayGrid(bucketsList) {
    let { width, cells } = bucketGridCells(bucketsList);
    if (width > 0) {
        let guard = 0;
        while (cells.size > MAX_COLS && width < 8 && guard++ < 8) {
            width *= 2;
            cells = bucketGridCells(bucketsList, width).cells;
        }
    }
    return { width, cells };
}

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
                <button key={tb.key} type="button" role="tab" aria-selected={active === tb.key}
                    className={`obs-mv-tab${active === tb.key ? ' obs-mv-tab-on' : ''}`}
                    onClick={() => onChange(tb.key)}>{tb.label}</button>
            ))}
        </div>
    );
}

/**
 * 级联下拉（Tab3 / count 筛选角色共用）：按 dims 顺序取值域，前面选择过滤后面选项，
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

/** 分组柱图（直方图 Tab2 / Tab3、count 柱状形态共用）。
 *  columns: [{ id, label, labelTitle?, title? }]，series: [{ key, color, cells: Map<id, value> }]，
 *  列的标签 / tooltip 由调用方生成（直方图传桶下界，count 传类目）；
 *  yUnit 顶部 y 轴单位，xUnit 尾部 x 轴单位 chip；series key 为空串时不进 tooltip。 */
function GroupedBars({ columns, series, yUnit, xUnit }) {
    const maxCount = Math.max(1, ...series.flatMap((s) => columns.map((c) => s.cells.get(c.id) || 0)));
    const scaleMax = niceMax(maxCount);
    return (
        <div className="obs-mv-chart">
            <GridLines scaleMax={scaleMax} yUnit={yUnit} />
            <div className="obs-mv-bars">
                {columns.map((col) => {
                    const tip = series.filter((s) => s.key).map((s) => `${displayValue(s.key)}: ${s.cells.get(col.id) || 0}`).join(' / ');
                    return (
                        <div key={col.id} className="obs-mv-barcol" title={[col.title, tip].filter(Boolean).join(' ')}>
                            <div className="obs-mv-bargroup">
                                {series.map((s) => {
                                    const c = s.cells.get(col.id) || 0;
                                    return (
                                        <div key={s.key} className="obs-mv-barwrap">
                                            {c > 0 && <span className="obs-mv-bar-num">{Math.round(c)}</span>}
                                            <div className="obs-mv-bar" style={{ height: `${barHeight(c, scaleMax)}px`, background: s.color, opacity: c ? 1 : 0.15 }} />
                                        </div>
                                    );
                                })}
                            </div>
                            <div className="obs-mv-barlabel" title={col.labelTitle}>{col.label}</div>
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

/* ---------------- 第二类：histogram 三 tab ---------------- */

function HistogramViewsCard({ metric, task }) {
    const views = metric.views;
    const state = useRunMetric(task, (client, runId) => fetchMetricHistograms(client, runId, metric));
    const hasStatus = !!views.status;
    const [tab, setTab] = useState('heat');
    const tabs = [
        { key: 'heat', label: t('rs.mv.tabHeat') },
        ...(hasStatus ? [{ key: 'status', label: t('rs.mv.tabStatus') }] : []),
        { key: 'filter', label: t('rs.mv.tabFilter') },
    ];
    return (
        <CardShell metric={metric} state={state}>
            {(rows) => (
                <>
                    <div className="obs-mv-note">{t('rs.mv.gridNote')}</div>
                    <TabBar tabs={tabs} active={tab} onChange={setTab} />
                    <div className="obs-mv-tabbody">
                        {tab === 'heat' && <HeatTab rows={rows} metric={metric} />}
                        {tab === 'status' && <StatusTab rows={rows} metric={metric} />}
                        {tab === 'filter' && <FilterTab rows={rows} metric={metric} />}
                    </div>
                </>
            )}
        </CardShell>
    );
}

/** Tab1 热力图：行 = 第一个非状态维度，列 = 时间桶（显示网格，列数上限粗化），格 = 计数。 */
function HeatTab({ rows, metric }) {
    const { width, cells } = useMemo(() => displayGrid(rows.map((r) => r.buckets)), [rows]);
    const colIdxs = useMemo(() => [...cells.keys()].sort((a, b) => a - b), [cells]);
    const groups = useMemo(() => {
        const g = new Map();
        for (const r of rows) {
            const key = dimValue(r.m, metric.views.row);
            const cell = g.get(key) || { count: 0, cells: new Map() };
            cell.count += r.count;
            for (const b of r.buckets) {
                const idx = Math.floor(Math.log2(b.lower) / (width || 1));
                cell.cells.set(idx, (cell.cells.get(idx) || 0) + b.count);
            }
            g.set(key, cell);
        }
        return g;
    }, [rows, width]);
    const maxCell = Math.max(1, ...[...groups.values()].flatMap((c) => [...c.cells.values()]));
    if (!colIdxs.length) return <div className="obs-sig-none">{t('rs.mv.noBuckets')}</div>;
    return (
        <div className="obs-mv-panel">
            <table className="obs-mv-table">
                    <thead>
                        <tr>
                            <th className="obs-mv-rowhead">{t('rs.mv.rowHead')}{unitLabel(metric.unit, t)}</th>
                            {colIdxs.map((i) => <th key={i}>{bucketHeader(gridLower(i, width))}</th>)}
                            <th>{t('rs.mv.total')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {[...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([key, cell]) => (
                            <tr key={key}>
                                <td className="obs-mv-rowhead" title={displayValue(key)}>{truncLabel(displayValue(key))}</td>
                                {colIdxs.map((i) => {
                                    const c = cell.cells.get(i) || 0;
                                    const alpha = c ? 0.12 + 0.6 * (c / maxCell) : 0;
                                    return (
                                        <td key={i} className="obs-mv-cell" title={`${displayValue(key)} · ${bucketHeader(gridLower(i, width))} · ${c}`}
                                            style={{ background: c ? `rgba(37, 99, 235, ${alpha})` : undefined }}>
                                            {c || <span className="obs-mv-zero">—</span>}
                                        </td>
                                    );
                                })}
                                <td className="obs-mv-cell">{cell.count}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
        </div>
    );
}

/** Tab2 状态直方图：柱系列 = 状态取值（语义色），其余维度 sum 掉。 */
function StatusTab({ rows, metric }) {
    const { width, cells } = useMemo(() => displayGrid(rows.map((r) => r.buckets)), [rows]);
    const colIdxs = [...cells.keys()].sort((a, b) => a - b);
    const statusLabel = metric.views.status;
    const series = useMemo(() => {
        const g = new Map();
        for (const r of rows) {
            const key = dimValue(r.m, statusLabel);
            const s = g.get(key) || { key, cells: new Map() };
            for (const b of r.buckets) {
                const idx = Math.floor(Math.log2(b.lower) / (width || 1));
                s.cells.set(idx, (s.cells.get(idx) || 0) + b.count);
            }
            g.set(key, s);
        }
        return [...g.values()].sort((a, b) => (a.key < b.key ? -1 : 1))
            .map((s) => ({ ...s, color: statusColor(s.key, metric, statusLabel) }));
    }, [rows, width]);
    if (!colIdxs.length) return <div className="obs-sig-none">{t('rs.mv.noBuckets')}</div>;
    const columns = colIdxs.map((idx) => {
        const label = bucketHeader(gridLower(idx, width));
        return { id: idx, label, title: `[${label} ${unitLabel(metric.unit, t)} …]` };
    });
    return (
        <div className="obs-mv-panel">
            <GroupedBars columns={columns} series={series} yUnit={t('rs.mv.yUnit')} xUnit={unitLabel(metric.unit, t)} />
            <Legend items={series.map((s) => ({ key: s.key, color: s.color }))} />
        </div>
    );
}

/** Tab3 维度筛选：全维度级联下拉 + 筛后切片分组柱（不聚合，下钻）。 */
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
                        <span className="obs-mv-filter-label" title={s.label}>{truncLabel(s.label)}</span>
                        <select value={s.value} onChange={(e) => set(s.label, e.target.value)}>
                            {s.values.map((v) => <option key={v} value={v}>{displayValue(v)}</option>)}
                        </select>
                    </label>
                ))}
            </div>
            {colIdxs.length ? (
                <>
                    <GroupedBars columns={columns} series={series} yUnit={t('rs.mv.yUnit')} xUnit={unitLabel(metric.unit, t)} />
                    <Legend items={series.map((s) => ({ key: s.key, color: s.color }))} />
                </>
            ) : <div className="obs-sig-none">{t('rs.mv.emptySlice')}</div>}
        </div>
    );
}

/* ---------------- 第三类：count 角色分配 ---------------- */

const ROLE_LABELS = { row: 'rs.mv.roleRow', col: 'rs.mv.roleCol', filter: 'rs.mv.roleFilter' };

function defaultRoles(metric) {
    const roles = {};
    for (const l of metric.views.dropdowns) roles[l] = 'filter';
    const row = metric.views.row || metric.views.status; // 无非状态维度（negotiation.count）→ 状态当行，柱状图
    if (row) roles[row] = 'row';
    const col = metric.views.row ? metric.views.status : null;
    if (col) roles[col] = 'col';
    return roles;
}

/** 维度角色分配器：行 / 列 / 筛选（用户自由换，设计 §4.3）。 */
function CountViewsCard({ metric, task }) {
    const views = metric.views;
    const state = useRunMetric(task, (client, runId) => fetchMetricSeries(client, runId, metric));
    const [roles, setRoles] = useState(() => defaultRoles(metric));
    const setRole = (label, role) => setRoles((prev) => {
        const next = { ...prev };
        if (role !== 'filter') {
            for (const [l, r] of Object.entries(next)) if (r === role && l !== label) next[l] = 'filter';
        }
        next[label] = role;
        return next;
    });
    const rowLabel = Object.keys(roles).find((l) => roles[l] === 'row') || null;
    const colLabel = Object.keys(roles).find((l) => roles[l] === 'col') || null;
    const filterLabels = Object.keys(roles).filter((l) => roles[l] === 'filter');
    return (
        <CardShell metric={metric} state={state}>
            {(rows) => (
                <CountBody
                    rows={rows} metric={metric} rowLabel={rowLabel} colLabel={colLabel}
                    filterLabels={filterLabels} roles={roles} setRole={setRole}
                />
            )}
        </CardShell>
    );
}

function CountBody({ rows, metric, rowLabel, colLabel, filterLabels, roles, setRole }) {
    // 级联只收敛筛选维度——行/列维度取值域完整保留（热力图/柱状形态切换的前提，设计 §4.3）
    const { selects, set, filtered } = useCascade(rows, filterLabels);
    // 有效切片：筛选角色收敛后，按行 / 列聚合本体值
    const { rowKeys, colKeys, cellMap, rowTotals } = useMemo(() => countGrid(filtered, rowLabel, colLabel), [filtered, rowLabel, colLabel]);
    const maxCell = Math.max(1, ...[...cellMap.values()]);
    return (
        <div className="obs-mv-panel">
            <div className="obs-mv-note">{t('rs.mv.countNote')}</div>
            <div className="obs-mv-filters">
                {Object.entries(roles).map(([label, role]) => (
                    <label key={label} className="obs-mv-filter">
                        <span className="obs-mv-filter-label" title={label}>{truncLabel(label)}</span>
                        <select value={role} onChange={(e) => setRole(label, e.target.value)}>
                            {Object.keys(ROLE_LABELS).map((r) => (
                                <option key={r} value={r}>{t(ROLE_LABELS[r])}</option>
                            ))}
                        </select>
                    </label>
                ))}
                {selects.map((s) => (
                    <label key={s.label} className="obs-mv-filter">
                        <span className="obs-mv-filter-label" title={s.label}>{truncLabel(s.label)}=</span>
                        <select value={s.value} onChange={(e) => set(s.label, e.target.value)}>
                            {s.values.map((v) => <option key={v} value={v}>{displayValue(v)}</option>)}
                        </select>
                    </label>
                ))}
            </div>
            {colKeys.length > 1 ? (
                <table className="obs-mv-table">
                    <thead>
                        <tr>
                            <th className="obs-mv-rowhead">{rowLabel ? truncLabel(rowLabel) : ''}</th>
                            {colKeys.map((c) => <th key={c} title={displayValue(c)}>{truncLabel(displayValue(c))}</th>)}
                            <th>{t('rs.mv.total')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rowKeys.map((rk) => (
                            <tr key={rk}>
                                <td className="obs-mv-rowhead" title={displayValue(rk)}>{truncLabel(displayValue(rk))}</td>
                                {colKeys.map((ck) => {
                                    const v = cellMap.get(`${rk}|${ck}`) || 0;
                                    const alpha = v ? 0.12 + 0.6 * (v / maxCell) : 0;
                                    return (
                                        <td key={ck} className="obs-mv-cell" title={`${displayValue(rk)} · ${displayValue(ck)} · ${v}`}
                                            style={{ background: v ? `rgba(37, 99, 235, ${alpha})` : undefined }}>
                                            {v ? Math.round(v) : <span className="obs-mv-zero">—</span>}
                                        </td>
                                    );
                                })}
                                <td className="obs-mv-cell">{Math.round(rowTotals.get(rk) || 0)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : (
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
            )}
        </div>
    );
}

/* ---------------- 第一类：workflow 根值 ---------------- */

const WF_TYPE_TAG = 'gen_ai.agent.a2at.workflow.type';
const WF_TYPE_LABEL = 'gen_ai_agent_a2at_workflow_type';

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
    const sortedRows = [...rows].sort((a, b) => {
        const ka = labelKey(a.m), kb = labelKey(b.m);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return roots.map((root) => {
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
            value = count ? sum / count : root.durationMs;
        } else {
            value = candidates.length ? candidates.reduce((a, r) => a + (r.value || 0), 0) : 1;
        }
        const dims = candidates[0]?.m || {};
        return (
            <div key={root.spanID} className="obs-mv-panel">
                <div className="obs-mv-root-head">
                    <span className="obs-mv-root-value">
                        {isDuration ? (metric.unit === 's' ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`) : `${value}`}
                        {fromSpan && <span className="obs-mv-root-src">{t('rs.mv.rootFromSpan')}</span>}
                    </span>
                </div>
                <div className="obs-mv-attrs">
                    {Object.entries(dims)
                        .filter(([k]) => k !== '__name__' && k !== 'job' && k !== 'service_name')
                        .map(([k, v]) => (
                            <div key={k} className="obs-mv-attr"><span className="obs-mv-attr-k">{k}</span><span className="obs-mv-attr-v">{String(v)}</span></div>
                        ))}
                    {!Object.keys(dims).length && <div className="obs-mv-attr"><span className="obs-mv-attr-k">{WF_TYPE_LABEL}</span><span className="obs-mv-attr-v">{rootType}</span></div>}
                </div>
            </div>
        );
    });
}

/* ---------------- 顶层路由 ---------------- */

export function MetricViewsCard({ metric, task }) {
    const views = metric.views;
    if (!views) return null;
    if (views.class === 'workflow') return <WorkflowViewsCard metric={metric} task={task} />;
    if (views.class === 'count') return <CountViewsCard metric={metric} task={task} />;
    return <HistogramViewsCard metric={metric} task={task} />;
}
