import React, { useEffect, useMemo, useRef, useState } from 'react';
import { taskTypeLabel, t, useLocale, workflowTitle } from '../i18n';
import { fmtAgo, fmtMs, fmtTime } from '../lib/format';
import { keyToDate, periodKeyOf, periodStart, periodEnd, trendBucketIndex, trendBucketLabel, trendBucketStarts } from '../lib/period';
import { explainNetworkError, summarizeNetworkError } from '../lib/net-error';
import { BizKpi, StatusPill } from '../ui/common';
import { IconFilter, IconRefresh, IconSearch } from '../ui/icons';
import { useResizableColumns } from '../hooks/useResizableColumns';

/** 执行列表的列：表头与数据行共用，顺序即渲染顺序。文案键见 i18n/zh.js、i18n/en.js。 */
const COLUMNS = [
    // 每列的宽度都是表格宽度的百分比，合计 100；名称列放不下的文字换行，操作列的按钮靠右
    { key: 'index', labelKey: 'ov.col.index', percent: 4 },
    { key: 'task', labelKey: 'ov.col.workflow', percent: 18 },
    { key: 'type', labelKey: 'ov.col.type', percent: 12 },
    { key: 'status', labelKey: 'ov.col.status', percent: 7 },
    { key: 'time', labelKey: 'ov.col.startedAt', percent: 10 },
    { key: 'duration', labelKey: 'ov.col.duration', percent: 7 },
    { key: 'steps', labelKey: 'ov.col.steps', percent: 6 },
    { key: 'automated', labelKey: 'ov.col.automation', percent: 11 },
    { key: 'token', labelKey: 'ov.col.token', percent: 7 },
    { key: 'actions', labelKey: 'ov.col.actions', percent: 18 },
];
const COLUMN_PERCENTS = Object.fromEntries(COLUMNS.map((column) => [column.key, column.percent]));
const COLUMN_STORAGE_KEY = 'openan.observation-center.task-list.columnPercents';
// 与 index.css 中 .obs-task-list 的 column-gap 保持一致
const COLUMN_GAP = '8px';
/** 执行列表操作列里的「业务观测」入口暂时隐藏；恢复入口时改为 true。 */
const BUSINESS_ENTRY_SHOWN = false;
/** 执行列表每页可以显示的条数；第二项是默认值。 */
const PAGE_SIZES = [10, 20, 50, 100];

/** 除最后一列外，每列的宽度里都留出一个列间距，所以各列百分比加上列间距正好占满表格宽度。 */
function buildGridTemplate(widths) {
    return COLUMNS.map((column, index) => {
        const track = `${widths[column.key]}%`;
        return index < COLUMNS.length - 1 ? `calc(${track} - ${COLUMN_GAP})` : track;
    }).join(' ');
}

function fmtInt(n) { return Math.round(n).toLocaleString('zh-CN'); }

const PERIOD_TYPES = [
    { key: 'day', labelKey: 'ov.period.day' },
    { key: 'week', labelKey: 'ov.period.week' },
    { key: 'month', labelKey: 'ov.period.month' },
    { key: 'quarter', labelKey: 'ov.period.quarter' },
    { key: 'year', labelKey: 'ov.period.year' },
];
/** 每种维度下周期下拉框展示的周期数（含当前周期）：日、周 30 个，月 12 个，季、年 4 个。 */
const PERIOD_OPTIONS = { day: 30, week: 30, month: 12, quarter: 4, year: 4 };

const pad = (n) => String(n).padStart(2, '0');

function fmtDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

/** 本地时间的日期（YYYY-MM-DD）和本地时间与 UTC 的偏移（±HH:MM，东八区是 +08:00）。 */
function localDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

function zoneOffset(d) {
    const minutes = Math.abs(d.getTimezoneOffset());
    return `${d.getTimezoneOffset() > 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * 列表的时间窗口：从上一周期的起点到所选周期的终点，起点包含、终点不包含。
 * 多取上一个周期是为了页面的环比；两个相邻的周期不会共用同一次运行。
 * 周期的起点都是本地时间的零点，所以只传日期，并用 timeZoneOffset 说明按哪个时区划分一天；
 * 夏令时切换当天两个边界的偏移不同，这时改传带时区的本地时间。
 */
function listWindow(type, key) {
    const start = periodStart(type, keyToDate(key, type));
    const end = periodEnd(type, start);
    const from = periodStart(type, keyToDate(prevPeriodKey(type, start), type));
    const to = end;
    if (zoneOffset(from) === zoneOffset(to)) {
        return { from: localDate(from), to: localDate(to), timeZoneOffset: zoneOffset(to) };
    }
    const stamp = (x) => `${localDate(x)}T${pad(x.getHours())}:${pad(x.getMinutes())}:${pad(x.getSeconds())}${zoneOffset(x)}`;
    return { from: stamp(from), to: stamp(to) };
}

/** 趋势图 X 轴的刻度文字：两端各一个，中间按周期等分再放几个；随周期类型变化。 */
function xAxisLabels(type, period, tFn) {
    const md = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const first = period.start;
    const last = new Date(period.end.getTime() - 1);
    // 周期内等分点对应的时间，fraction 取 0 到 1
    const at = (fraction) => new Date(first.getTime() + (last.getTime() - first.getTime()) * fraction);
    if (type === 'day') return ['00:00', '06:00', '12:00', '18:00', '23:00'];
    if (type === 'week') return [tFn('ov.axis.weekStart'), tFn('ov.axis.weekWed'), tFn('ov.axis.weekFri'), tFn('ov.axis.weekEnd')];
    if (type === 'month' || type === 'quarter') return [0, 0.25, 0.5, 0.75, 1].map((fraction) => md(at(fraction)));
    if (type === 'year') return [tFn('ov.axis.yearStart'), tFn('ov.axis.april'), tFn('ov.axis.july'), tFn('ov.axis.october'), tFn('ov.axis.yearEnd')];
    return ['', ''];
}

/** 周期的时间范围与进度文案；tFn 为翻译函数，文案随当前语言变化。 */
function periodMeta(type, date, tFn) {
    const now = new Date();
    const start = periodStart(type, date);
    const end = periodEnd(type, date);
    const done = now >= end;
    const range = done ? `${fmtDate(start)} ~ ${fmtDate(new Date(end - 86400000))}` : `${fmtDate(start)} ~ ${tFn('ov.rangeSoFar')}`;
    let progress = '';
    if (!done) {
        const total = end - start;
        const elapsed = now - start;
        const pct = Math.max(0, Math.min(1, elapsed / total));
        const plans = {
            day: [Math.floor(pct * 24), 24, 'ov.unit.hours'],
            week: [Math.floor(pct * 7), 7, 'ov.unit.days'],
            month: [Math.floor(pct * 30), 30, 'ov.unit.days'],
            quarter: [Math.floor(pct * 3), 3, 'ov.unit.months'],
            year: [Math.floor(pct * 12), 12, 'ov.unit.months'],
        };
        const plan = plans[type];
        if (plan) progress = tFn('ov.progress', { elapsed: plan[0], total: plan[1], unit: tFn(plan[2]) });
    }
    return { start, end, done, range, progress };
}

/** 周期下拉框的选项：最近 PERIOD_OPTIONS[type] 个周期，按日历生成，当前周期排第一，与是否有数据无关。
 *  其中包含文案（range / progress），所以语言变化时需要重新计算。 */
function buildPeriods(type, tFn) {
    const nowKey = periodKeyOf(type, new Date());
    const nowMeta = periodMeta(type, new Date(), tFn);
    const keys = [nowKey];
    while (keys.length < PERIOD_OPTIONS[type]) {
        const prevKey = prevPeriodKey(type, keyToDate(keys[keys.length - 1], type));
        if (!prevKey || prevKey === keys[keys.length - 1]) break;
        keys.push(prevKey);
    }
    return keys.map((key) => {
        const isCurrent = key === nowKey;
        const s = isCurrent ? nowMeta.start : periodStart(type, keyToDate(key, type));
        const e = isCurrent ? nowMeta.end : periodEnd(type, keyToDate(key, type));
        return {
            key, label: key, done: isCurrent ? nowMeta.done : true,
            range: isCurrent ? nowMeta.range : `${fmtDate(s)} ~ ${fmtDate(new Date(e - 86400000))}`,
            progress: isCurrent ? nowMeta.progress : '', start: s, end: e,
        };
    });
}

function inPeriod(task, type, periodKey) {
    return periodKeyOf(type, task.startedAt) === periodKey;
}

function prevPeriodKey(type, date) {
    const d = new Date(date);
    if (type === 'day') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1));
    if (type === 'week') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7));
    if (type === 'month') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth() - 1, 1));
    if (type === 'quarter') return periodKeyOf(type, new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 - 3, 1));
    if (type === 'year') return periodKeyOf(type, new Date(d.getFullYear() - 1, 0, 1));
    return '';
}

function computeMetrics(tasks) {
    const total = tasks.length;
    const okCount = tasks.filter((t) => t.status !== 'error').length;
    const errCount = total - okCount;
    const successRate = total ? (okCount / total) * 100 : 0;
    // 自动化率：没有标记为含人工（automated === false）的执行都算自动化；
    // 「未上报」的执行按全自动计，与执行列表的自动化列一致
    const automated = tasks.filter((t) => t.automated !== false).length;
    const automationRate = total ? (automated / total) * 100 : 0;
    const durs = tasks.map((t) => t.durationMs || 0).sort((a, b) => a - b);
    const p95 = durs.length ? durs[Math.min(durs.length - 1, Math.floor(durs.length * 0.95))] : 0;
    // 每工作流 token 成本 = 当前周期内所有工作流的 token 总和 ÷ 工作流数（与文档口径一致：分子为全部 token，分母为执行次数）。
    // 单次执行的 token：查询服务返回的 tokenTotal（tokens 字段求和）；模拟数据用自带的 tokens 数组求和；没有数据的按 0 计
    const tokenTotal = tasks.reduce((a, t) => a + (typeof t.tokenTotal === 'number' ? t.tokenTotal : (t.tokens || []).reduce((s, x) => s + x.tokens, 0)), 0);
    const perWfToken = total ? tokenTotal / total : 0;
    return { total, successRate, automationRate, p95, perWfToken };
}

/** 执行列表每一列首次点击时的排序方向：时间列默认已是倒序，所以先正序；其余数值列先降序，文字列先升序。 */
const FIRST_SORT_DIR = { task: 'asc', type: 'asc', status: 'asc', time: 'asc', duration: 'desc', steps: 'desc', automated: 'asc', token: 'desc' };

/** 步骤数：优先用查询服务返回的 stepCount（本次执行实际执行的步骤数）；模拟数据用自带的 steps 数组长度 */
function rowSteps(row) {
    return typeof row.stepCount === 'number' ? row.stepCount : (Array.isArray(row.steps) ? row.steps.length : null);
}

/** token 用量：优先用查询服务返回的 tokenTotal（tokens 字段求和）；模拟数据用自带的 tokens 数组求和 */
function rowTokens(row) {
    return typeof row.tokenTotal === 'number' ? row.tokenTotal : (Array.isArray(row.tokens) ? row.tokens.reduce((a, x) => a + x.tokens, 0) : null);
}

/** 排序用的值：文字列返回显示的文字，其余返回数值；没有数据的返回 null，排序时始终排在最后。 */
function sortValue(row, key) {
    if (key === 'task') return workflowTitle(row);
    if (key === 'type') return taskTypeLabel(row.taskType);
    if (key === 'status') return t(row.status === 'error' ? 'common.status.failed' : row.status === 'cancelled' ? 'common.status.cancelled' : 'common.status.success');
    if (key === 'time') {
        const ts = new Date(row.startedAt).getTime();
        return Number.isFinite(ts) ? ts : null;
    }
    if (key === 'duration') return typeof row.durationMs === 'number' ? row.durationMs : null;
    if (key === 'steps') return rowSteps(row);
    if (key === 'automated') return row.automated === false ? 1 : 0;
    if (key === 'token') return rowTokens(row);
    return null;
}

function compareRows(a, b, key, dir) {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    const result = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return dir === 'asc' ? result : -result;
}

/** Y 轴的上限：不小于数据的最大值，取 1、2、2.5、5 乘以 10 的整数次幂，刻度落在整洁的数上。 */
function niceMax(value) {
    const pow = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
    return [1, 2, 2.5, 5, 10].map((m) => m * pow).find((candidate) => candidate >= value) || 10 * pow;
}

/** 毫秒换成秒的刻度文字：100 秒以上取整，其余保留一位小数。 */
function fmtSeconds(ms) {
    const s = ms / 1000;
    return `${s >= 100 ? Math.round(s) : Number(s.toFixed(1))}s`;
}

/** 趋势折线图：本期实线 + 上期虚线，可选 SLO 阈值线。Y 轴从 0 开始，上限取 yMax 或数据的最小整洁上限；
 *  鼠标悬停时标出最接近的数据点，并显示该点在本期和上期各自的时间（X 轴）和数值（Y 轴）。 */
function LineChart({ cur, prev, fmtY, fmtTip, threshold, yMax, xLabel, prevXLabel }) {
    const w = 320, h = 92;
    const [hover, setHover] = useState(null);
    const all = [...cur, ...prev].filter((v) => v != null);
    // 无数据时仍按同一画幅渲染：期内趋势卡片是对左侧「按工作流类型」卡片限高的基准，高度不能随数据有无而变
    const empty = all.length === 0;
    const top = yMax ?? niceMax(Math.max(...all));
    const n = cur.length;
    const x = (i) => 8 + (i / Math.max(1, n - 1)) * (w - 16);
    const y = (v) => h - 18 - (v / top) * (h - 30);
    const path = (arr) => { let d = ''; arr.forEach((v, i) => { if (v != null) d += `${d ? ' L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; }); return d; };
    // 鼠标在图中的位置换算成最接近的数据点
    const onMove = (event) => {
        const box = event.currentTarget.getBoundingClientRect();
        const px = ((event.clientX - box.left) / box.width) * w;
        setHover(Math.max(0, Math.min(n - 1, Math.round(((px - 8) / (w - 16)) * Math.max(1, n - 1)))));
    };
    const at = hover == null || hover >= n ? null : { x: x(hover), cur: cur[hover], prev: prev[hover] };
    // 点的个数随周期维度变化后，原来记住的悬停位置可能已超出范围
    useEffect(() => { setHover(null); }, [n]);
    return (
        <div className="obs-chart-plot">
            <svg className="obs-chart-svg" viewBox={`0 0 ${w} ${h}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
                {[0, 0.5, 1].map((f) => {
                    const v = top * f;
                    return (
                        <g key={f}>
                            <line x1="8" x2={w - 8} y1={y(v)} y2={y(v)} stroke="currentColor" strokeOpacity="0.15" />
                            <text x={w - 8} y={y(v) - 3} textAnchor="end" fontSize="10" fillOpacity="0.5">{empty ? '' : fmtY(v)}</text>
                        </g>
                    );
                })}
                {empty && <text x={w / 2} y={h / 2} textAnchor="middle" fontSize="12" fillOpacity="0.5">{t('ov.noData')}</text>}
                {!empty && threshold != null && (
                    <>
                        <line x1="8" x2={w - 8} y1={y(threshold)} y2={y(threshold)} stroke="#d97706" strokeDasharray="4 3" />
                        <text x="12" y={y(threshold) - 3} fontSize="10" fill="#d97706">SLO {threshold}%</text>
                    </>
                )}
                {!empty && <path d={path(prev)} fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5" strokeDasharray="3 3" />}
                {!empty && <path d={path(cur)} fill="none" stroke="#2563eb" strokeWidth="2" strokeLinejoin="round" />}
                {at && !empty && (
                    <g>
                        <line x1={at.x} x2={at.x} y1={8} y2={h - 18} stroke="currentColor" strokeOpacity="0.35" strokeDasharray="2 3" />
                        {at.prev != null && <circle cx={at.x} cy={y(at.prev)} r={3} fill="currentColor" fillOpacity="0.5" />}
                        {at.cur != null && <circle cx={at.x} cy={y(at.cur)} r={3.5} fill="#2563eb" />}
                    </g>
                )}
            </svg>
            {at && !empty && (
                // 提示框跟着数据点左右移动，两端收进来一些，避免伸出卡片。两期各有自己的时间：上期同一点的时间与本期相差一个周期
                <div className="obs-chart-tip" style={{ left: `${Math.max(24, Math.min(76, (at.x / w) * 100))}%` }}>
                    <div className="obs-chart-tip-row"><span><i className="obs-chart-tip-dot obs-chart-tip-dot-cur" />{t('ov.trend.current')}<em className="obs-chart-tip-time">{xLabel(hover)}</em></span><b>{at.cur != null ? fmtTip(at.cur) : '—'}</b></div>
                    <div className="obs-chart-tip-row"><span><i className="obs-chart-tip-dot" />{t('ov.trend.previous')}<em className="obs-chart-tip-time">{prevXLabel(hover)}</em></span><b>{at.prev != null ? fmtTip(at.prev) : '—'}</b></div>
                </div>
            )}
        </div>
    );
}

/** 把一段时间内的任务按趋势图的时间段（trendBucketStarts）分桶，逐桶算指标，形成趋势序列。
 *  base 是这段时间自己的起点：上期的任务按同样的时间段宽度从上期起点开始分桶，才能和本期逐点对比。 */
function buildTrend(taskList, starts, period, metric, base) {
    const buckets = starts.map(() => []);
    const shift = period.start.getTime() - base.getTime();
    for (const t of taskList) {
        const ts = new Date(t.startedAt).getTime();
        if (!Number.isFinite(ts)) continue;
        buckets[trendBucketIndex(starts, ts + shift)].push(t);
    }
    const now = Date.now();
    return buckets.map((b, i) => {
        const bucketEnd = i + 1 < starts.length ? starts[i + 1].getTime() : period.end.getTime();
        if (bucketEnd > now && b.length === 0) return null;
        return computeMetrics(b)[metric];
    });
}

const SLO = 99;

/** 加载占位块：数据到达前显示在卡片里数据的位置上，带轻微的流动效果。 */
function Skeleton({ width = '100%', height = 12, className = '' }) {
    return <span aria-hidden="true" className={`obs-skeleton ${className}`} style={{ width, height }} />;
}

const KPI_LABELS = ['ov.kpi.executions', 'ov.kpi.successRate', 'ov.kpi.automationRate', 'ov.kpi.e2eP95', 'ov.kpi.tokenCost'];

/** 首次加载的提示：和原来一样是居中的转圈加文字，盖在占位的卡片上面；数据到达后消失。 */
function LoadingOverlay() {
    return (
        <div className="obs-loading-overlay" role="status">
            <div className="obs-list-empty obs-loading-box">
                <div className="obs-spinner" />
                <p>{t('ov.loading')}</p>
            </div>
        </div>
    );
}

/** 首次加载时的指标卡片：标题是真实的，数值和环比用占位块代替。 */
function KpiSkeleton() {
    return KPI_LABELS.map((labelKey) => (
        <BizKpi key={labelKey} label={t(labelKey)} value={<Skeleton width={72} height={24} />} sub={<Skeleton width={80} height={24} />} />
    ));
}

/** 首次加载时按工作流类型表格的行：表头是真实的，单元格用占位块代替。 */
function TypeTableSkeleton() {
    return Array.from({ length: 6 }, (_, row) => (
        <tr key={row} className="obs-skeleton-row">
            <td><Skeleton width={16} /></td>
            <td><Skeleton width={`${76 - (row % 3) * 12}%`} /></td>
            {[0, 1, 2, 3, 4].map((cell) => <td key={cell} className="num"><Skeleton width={44} /></td>)}
        </tr>
    ));
}

/** 首次加载时的趋势图卡片：标题和横轴刻度是真实的，图形区域用占位块代替。 */
function ChartSkeleton({ titleKey, xLabels }) {
    return (
        <div className="obs-chart-cell obs-skeleton-block">
            <div className="obs-chart-cell-title"><span>{t(titleKey)}</span><Skeleton width={44} height={14} /></div>
            {/* 图形区域按真实图表的宽高比撑开，数据到达后卡片高度不变 */}
            <span aria-hidden="true" className="obs-skeleton obs-skeleton-chart" />
            <div className="obs-xaxis">{xLabels.map((label, i) => <span key={i}>{label}</span>)}</div>
        </div>
    );
}

/** 首次加载时执行列表的行：表头是真实的，各行用占位块代替。 */
function ExecRowsSkeleton() {
    return Array.from({ length: 8 }, (_, row) => (
        <div key={row} className="obs-task-row obs-skeleton-row">
            <span><Skeleton width={16} /></span>
            <span><Skeleton width={`${88 - (row % 3) * 14}%`} /></span>
            <span><Skeleton width={`${72 - (row % 2) * 16}%`} height={18} /></span>
            <span><Skeleton width={40} height={18} /></span>
            <span><Skeleton width="82%" /></span>
            <span><Skeleton width={36} /></span>
            <span><Skeleton width={20} /></span>
            <span><Skeleton width={48} height={18} /></span>
            <span><Skeleton width={36} /></span>
            <span className="obs-task-actions"><Skeleton width={64} height={22} /></span>
        </div>
    ));
}

/** 按工作流类型表格的列，以及首次点击表头时的排序方向：序号是行号，不参与排序；类型是文字列，先升序；其余是数值列，先降序。 */
const TYPE_COLUMNS = [
    { key: 'index', labelKey: 'ov.col.index' },
    { key: 'name', labelKey: 'ov.typeTable.type', first: 'asc' },
    { key: 'total', labelKey: 'ov.typeTable.executions', first: 'desc' },
    { key: 'successRate', labelKey: 'ov.typeTable.successRate', first: 'desc' },
    { key: 'automationRate', labelKey: 'ov.typeTable.automationRate', first: 'desc' },
    { key: 'p95', labelKey: 'ov.typeTable.e2e', first: 'desc' },
    { key: 'perWfToken', labelKey: 'ov.typeTable.tokenCost', first: 'desc' },
];

function compareTypes(a, b, { key, dir }) {
    const result = key === 'name' ? a.name.localeCompare(b.name) : (a[key] || 0) - (b[key] || 0);
    return dir === 'asc' ? result : -result;
}

function DeltaPill({ cur, prev, unit, good, showPrev = true, prevFmt = (v) => fmtInt(Math.round(v)) }) {    if (!prev) {
        return (
            <>
                <span className="obs-pill obs-pill-neutral">— —</span>
                {showPrev && <span className="obs-list-hint">{t('ov.prevValue', { value: prevFmt(0) })}</span>}
            </>
        );
    }
    const dir = cur > prev ? 'up' : cur < prev ? 'down' : 'flat';
    let text;
    if (dir === 'flat') {
        text = '— 0';
    } else if (unit === 'pp') {
        text = `${dir === 'up' ? '+' : '−'}${Math.abs(cur - prev).toFixed(1)} pp`;
    } else if (unit === 'pct') {
        text = `${dir === 'up' ? '+' : '−'}${Math.abs((cur - prev) / prev * 100).toFixed(1)}%`;
    } else {
        text = `${dir === 'up' ? '+' : '−'}${fmtInt(Math.abs(cur - prev))}`;
    }
    const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '—';
    const quality = good === 'neutral' || dir === 'flat' ? 'neutral' : (dir === good ? 'ok' : 'err');
    return (
        <>
            <span className={`obs-pill obs-pill-${quality}`}>{arrow} {text}</span>
            {showPrev && <span className="obs-list-hint">{t('ov.prevValue', { value: prevFmt(prev) })}</span>}
        </>
    );
}

export function TaskListView({ loading, error, dataset, onOpen, onOpenBusiness, onReload, onRangeChange, periodType, periodKey, onPeriodTypeChange, onPeriodKeyChange }) {
    const [statusFilter, setStatusFilter] = useState('all');
    const [typeFilter, setTypeFilter] = useState('all');
    const [autoFilter, setAutoFilter] = useState('all');
    // 工作流名称列的搜索词：对工作流名称做模糊匹配
    const [nameQuery, setNameQuery] = useState('');
    // 表头里打开的筛选：'task' 是搜索框，其余是下拉选项；null 表示都收起
    const [openFilter, setOpenFilter] = useState(null);
    // 执行列表的表格：类型下拉框的高度以它为上限
    const listRef = useRef(null);
    // 执行列表的排序：{ key: 列, dir: asc | desc }；null 表示按接口返回的顺序
    const [sort, setSort] = useState(null);
    // 按工作流类型表格的排序：null 表示按执行次数从多到少
    const [typeSort, setTypeSort] = useState(null);
    // 执行列表在前端分页：每页条数和当前页码（从 1 开始）
    const [pageSize, setPageSize] = useState(PAGE_SIZES[1]);
    const [pageNumber, setPageNumber] = useState(1);
    const [jump, setJump] = useState('');
    const { widths, onHandlePointerDown, onHandlePointerMove, onHandlePointerUp, resetColumn, resetAll } =
        useResizableColumns(COLUMN_STORAGE_KEY, COLUMN_PERCENTS);
    const gridTemplate = useMemo(() => buildGridTemplate(widths), [widths]);
    const hasCustomWidths = Object.keys(widths).length > 0;
    const allTasks = (dataset?.tasks || []).slice();
    // 首次加载：还没有数据时先把各张卡片按布局画出来（占位块），请求逻辑不变，数据到达后再填入
    const firstLoad = loading && !dataset;
    // 订阅语言变化：门户切换语言时整页重新渲染
    const locale = useLocale();

    const periods = useMemo(() => buildPeriods(periodType, t), [periodType, locale]);
    const currentPeriod = periods.find((p) => p.key === periodKey) || periods[0] || { key: '', label: '' };

    // 选中的周期决定列表的时间窗口：切换日 / 周 / 月 / 季 / 年，或在下拉框重新选择周期，都按新的窗口重新取数
    const listRange = useMemo(() => (currentPeriod.key ? listWindow(periodType, currentPeriod.key) : null), [periodType, currentPeriod.key]);
    useEffect(() => { if (listRange) onRangeChange?.(listRange); }, [listRange, onRangeChange]);

    const tasks = useMemo(() => allTasks.filter((t) => inPeriod(t, periodType, currentPeriod.key)), [allTasks, periodType, currentPeriod]);

    const prevKey = useMemo(() => prevPeriodKey(periodType, keyToDate(currentPeriod.key, periodType)), [periodType, currentPeriod]);
    const prevTasks = useMemo(() => allTasks.filter((t) => inPeriod(t, periodType, prevKey)), [allTasks, periodType, prevKey]);
    // 上期的起点和终点：上期的趋势按同样的时间段宽度从上期起点开始分桶，才能和本期逐点对比
    const prevStart = useMemo(() => periodStart(periodType, keyToDate(prevKey, periodType)), [periodType, prevKey]);
    const prevEnd = useMemo(() => periodEnd(periodType, keyToDate(prevKey, periodType)), [periodType, prevKey]);
    // 趋势图的每个点对应一个按日历对齐的时间段（某一天的运行落在这一天所在的点上）
    const trendStarts = useMemo(() => trendBucketStarts(periodType, currentPeriod), [periodType, currentPeriod]);

    const cur = computeMetrics(tasks);
    const prev = computeMetrics(prevTasks);

    const trendTasks = useMemo(() => typeFilter === 'all' ? tasks : tasks.filter((t) => t.taskType === typeFilter), [tasks, typeFilter]);
    const prevTrendTasks = useMemo(() => typeFilter === 'all' ? prevTasks : prevTasks.filter((t) => t.taskType === typeFilter), [prevTasks, typeFilter]);
    const xLabels = xAxisLabels(periodType, currentPeriod, t);
    const selectedTypeName = typeFilter === 'all' ? t('common.allTypes') : taskTypeLabel(typeFilter);

    // 类型名称是翻译后的文案，所以语言（locale）变化时要重新计算
    const taskTypes = useMemo(() => {
        const curMap = {};
        const prevMap = {};
        for (const t of tasks) {
            const tt = t.taskType || 'unknown';
            if (!curMap[tt]) curMap[tt] = [];
            curMap[tt].push(t);
        }
        for (const t of prevTasks) {
            const tt = t.taskType || 'unknown';
            if (!prevMap[tt]) prevMap[tt] = [];
            prevMap[tt].push(t);
        }
        return Object.entries(curMap).map(([tt, list]) => ({
            key: tt,
            name: taskTypeLabel(tt),
            ...computeMetrics(list),
            prev: computeMetrics(prevMap[tt] || []),
        })).sort((a, b) => b.total - a.total);
    }, [tasks, prevTasks, locale]);
    // 表头没有点击排序时按执行次数从多到少
    const typeRows = useMemo(() => (typeSort ? [...taskTypes].sort((a, b) => compareTypes(a, b, typeSort)) : taskTypes), [taskTypes, typeSort]);
    const toggleTypeSort = (key) => setTypeSort((s) => (s && s.key === key
        ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: TYPE_COLUMNS.find((column) => column.key === key).first }));

    const total = cur.total;

    // 类型下拉框的选项：当前周期里出现过的类型；选中的类型此刻没有执行时也保留，下拉框不会跳回「全部」
    const typeOptions = useMemo(() => {
        const keys = [...new Set(tasks.map((task) => task.taskType).filter(Boolean))].sort((a, b) => taskTypeLabel(a).localeCompare(taskTypeLabel(b)));
        if (typeFilter !== 'all' && !keys.includes(typeFilter)) keys.push(typeFilter);
        return keys;
    }, [tasks, typeFilter, locale]);

    // 工作流名称列的搜索：对显示的工作流名称做不区分大小写的模糊匹配。
    // 状态筛选的三类互斥：成功 / 失败 / 已取消；自动化筛选分为全自动 / 含人工，未上报的执行按全自动计
    const needle = nameQuery.trim().toLowerCase();
    const filtered = tasks.filter((t) => {
        if (needle && !workflowTitle(t).toLowerCase().includes(needle)) return false;
        if (statusFilter === 'ok' && (t.status === 'error' || t.status === 'cancelled')) return false;
        if (statusFilter === 'error' && t.status !== 'error') return false;
        if (statusFilter === 'cancelled' && t.status !== 'cancelled') return false;
        if (autoFilter === 'auto' && t.automated === false) return false;
        if (autoFilter === 'manual' && t.automated !== false) return false;
        if (typeFilter !== 'all' && t.taskType !== typeFilter) return false;
        return true;
    });
    const rows = sort ? [...filtered].sort((a, b) => compareRows(a, b, sort.key, sort.dir)) : filtered;

    // 当前页的数据：页码超出范围时停在最后一页（例如筛选后行数变少）
    const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    const currentPage = Math.min(pageNumber, pageCount);
    const pageRows = rows.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const goToPage = (page) => {
        const target = Math.max(1, Math.min(pageCount, page));
        setPageNumber(target);
        setJump('');
    };
    // 周期、筛选、排序或每页条数变化后回到第一页，避免停留在已经不存在的页上
    useEffect(() => { setPageNumber(1); }, [periodType, currentPeriod.key, needle, statusFilter, typeFilter, autoFilter, sort, pageSize]);
    const toggleSort = (key) => setSort((s) => (s && s.key === key
        ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: FIRST_SORT_DIR[key] || 'asc' }));

    // 类型下拉框打开时，从表头下方到表格底部的距离就是它的最大高度，更多的类型在框内滚动
    const typeMenuMaxHeight = (() => {
        const list = openFilter === 'type' ? listRef.current : null;
        const head = list ? list.querySelector('.obs-task-head') : null;
        return list && head ? Math.max(0, list.clientHeight - head.offsetHeight - 18) : undefined;
    })();

    // 表头的筛选入口：名称列是搜索，类型、状态、自动化列是下拉选项；empty 是「没有筛选」时对应的值
    const headFilters = {
        task: { icon: 'search', title: t('ov.exec.searchWorkflow'), value: nameQuery.trim(), empty: '' },
        type: {
            icon: 'filter', title: t('ov.col.type'), value: typeFilter, empty: 'all', onChange: setTypeFilter, nowrap: true,
            options: [['all', t('common.all')], ...typeOptions.map((key) => [key, taskTypeLabel(key)])],
        },
        status: {
            icon: 'filter', title: t('ov.exec.filterStatus'), value: statusFilter, empty: 'all', onChange: setStatusFilter,
            options: [['all', 'common.all'], ['ok', 'common.status.success'], ['error', 'common.status.failed'], ['cancelled', 'common.status.cancelled']]
                .map(([value, key]) => [value, t(key)]),
        },
        automated: {
            icon: 'filter', title: t('ov.exec.filterAutomation'), value: autoFilter, empty: 'all', onChange: setAutoFilter,
            options: [['all', 'common.all'], ['auto', 'common.auto.full'], ['manual', 'common.auto.manual']].map(([value, key]) => [value, t(key)]),
        },
    };
    // 点击筛选图标和弹出层以外的位置时收起弹出层
    useEffect(() => {
        if (!openFilter) return undefined;
        const close = (event) => { if (!event.target.closest?.('.obs-head-filter-wrap')) setOpenFilter(null); };
        document.addEventListener('pointerdown', close);
        return () => document.removeEventListener('pointerdown', close);
    }, [openFilter]);

    return (
        <div className="obs-body">
            {error && !dataset && (
                <div className="obs-list-empty">
                    <p className="obs-error-title">{t('ov.loadFailed')}</p>
                    <p className="obs-panel-note">{summarizeNetworkError(error)}</p>
                    {explainNetworkError(error).length > 0 && (
                        <ul className="obs-detail-hint">
                            {explainNetworkError(error).map((h, i) => <li key={i}>{h}</li>)}
                        </ul>
                    )}
                    <button type="button" className="obs-btn obs-btn-primary" onClick={onReload}><IconRefresh /><span>{t('ov.retry')}</span></button>
                </div>
            )}
            {(dataset || firstLoad) && (
                <>
                <div className="obs-list-tools">
                    <div className="obs-filter">
                        {PERIOD_TYPES.map((pt) => (
                            <button key={pt.key} type="button" className={`obs-filter-btn ${periodType === pt.key ? 'obs-filter-btn-active' : ''}`} onClick={() => onPeriodTypeChange(pt.key, periodKeyOf(pt.key, new Date()))}>{t(pt.labelKey)}</button>
                        ))}
                    </div>
                    <select className="obs-select" value={currentPeriod.key} onChange={(e) => onPeriodKeyChange(e.target.value)}>
                        {periods.map((p) => <option key={p.key} value={p.key}>{p.label}{p.done ? '' : t('ov.periodInProgress')}</option>)}
                    </select>
                    <div className="obs-list-tools" style={{ margin: 0, gap: '8px' }}>
                        <span className="obs-task-meta">{currentPeriod.range || ''}</span>
                        {currentPeriod.done
                            ? <span className="obs-status-text obs-status-ready">{t('ov.periodDone')}</span>
                            : <>
                                <span className="obs-status-text obs-status-loading">{currentPeriod.progress}</span>
                                 <span className="obs-list-hint">{t('ov.compareHint')}</span>
                               </>}
                    </div>
                </div>
                <div className="obs-biz-kpis">
                    {firstLoad ? <KpiSkeleton /> : (
                        <>
                            <BizKpi label={t('ov.kpi.executions')} value={fmtInt(cur.total)} sub={<DeltaPill cur={cur.total} prev={prev.total} good="neutral" />} />
                            <BizKpi label={t('ov.kpi.successRate')} value={`${cur.successRate.toFixed(1)}%`} sub={<DeltaPill cur={cur.successRate} prev={prev.successRate} unit="pp" good="up" prevFmt={(v) => `${v.toFixed(1)}%`} />} />
                            <BizKpi label={t('ov.kpi.automationRate')} value={`${cur.automationRate.toFixed(1)}%`} sub={<DeltaPill cur={cur.automationRate} prev={prev.automationRate} unit="pp" good="up" prevFmt={(v) => `${v.toFixed(1)}%`} />} />
                            <BizKpi label={t('ov.kpi.e2eP95')} value={fmtMs(cur.p95)} sub={<DeltaPill cur={cur.p95} prev={prev.p95} unit="pct" good="down" prevFmt={(v) => fmtMs(Math.round(v))} />} />
                            <BizKpi label={t('ov.kpi.tokenCost')} value={fmtInt(cur.perWfToken)} sub={<DeltaPill cur={cur.perWfToken} prev={prev.perWfToken} unit="pct" good="down" />} />
                        </>
                    )}
                </div>

                <div className="obs-type-trend-wrap">
                <div className="obs-biz-grid obs-type-trend">
                    <div className="obs-type-col">
                    <div className="obs-panel obs-type-panel">
                        <div className="obs-panel-title"><h3>{t('ov.typeTable.title')}</h3><span className="obs-panel-note" style={{ margin: 0 }}>{t('ov.typeTable.note')}</span></div>
                        <div className="obs-type-scroll">
                        <table className="obs-biz-table obs-type-table">
                            <thead><tr>
                                {TYPE_COLUMNS.map((column) => {
                                    const label = t(column.labelKey);
                                    const active = typeSort?.key === column.key;
                                    const sortable = 'first' in column;
                                    return sortable ? (
                                        <th key={column.key} className={`sortable${column.key === 'name' ? '' : ' num'}${active ? ' active' : ''}`}
                                            onClick={() => toggleTypeSort(column.key)}
                                            title={active
                                                ? t('ov.exec.sortedTitle', { column: label, dir: t(typeSort.dir === 'asc' ? 'ov.exec.sortAsc' : 'ov.exec.sortDesc') })
                                                : t('ov.exec.sortTitle', { column: label })}>
                                            {label}<span className="sort-hint">{active ? (typeSort.dir === 'asc' ? '▲' : '▼') : '⇅'}</span>
                                        </th>
                                    ) : (
                                        <th key={column.key} className={column.key === 'index' ? 'obs-type-index' : ''}>{label}</th>
                                    );
                                })}
                            </tr></thead>
                            <tbody>
                                {firstLoad ? <TypeTableSkeleton /> : (
                                    <>
                                {/* 首行是全部类型的汇总，不占行号 */}
                                <tr className={`selectable ${typeFilter === 'all' ? 'selected' : ''}`} onClick={() => setTypeFilter('all')}>
                                    <td />
                                    <td><div className="obs-cell-main">{t('common.allTypes')}</div></td>
                                    <td className="num"><div className="obs-cell-main">{fmtInt(cur.total)}</div><DeltaPill cur={cur.total} prev={prev.total} good="neutral" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main" style={{ color: cur.successRate === 100 ? '#16a34a' : (cur.total && cur.successRate < 100 ? '#dc2626' : '') }}>{cur.successRate.toFixed(1)}%</div><DeltaPill cur={cur.successRate} prev={prev.successRate} unit="pp" good="up" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{cur.automationRate.toFixed(1)}%</div><DeltaPill cur={cur.automationRate} prev={prev.automationRate} unit="pp" good="up" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{fmtMs(cur.p95)}</div><DeltaPill cur={cur.p95} prev={prev.p95} unit="pct" good="down" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{fmtInt(cur.perWfToken)}</div><DeltaPill cur={cur.perWfToken} prev={prev.perWfToken} unit="pct" good="down" showPrev={false} /></td>
                                </tr>
                                {typeRows.map((tt, index) => {
                                    const p = tt.prev;
                                    return (
                                        <tr key={tt.key} className={`selectable ${typeFilter === tt.key ? 'selected' : ''}`} onClick={() => setTypeFilter(tt.key)}>
                                            <td className="obs-type-index">{index + 1}</td>
                                            <td><div className="obs-cell-main">{tt.name}</div></td>
                                            <td className="num"><div className="obs-cell-main">{fmtInt(tt.total)}</div><DeltaPill cur={tt.total} prev={p.total} good="neutral" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main" style={{ color: tt.successRate === 100 ? '#16a34a' : (tt.total && tt.successRate < 100 ? '#dc2626' : '') }}>{tt.successRate.toFixed(1)}%</div><DeltaPill cur={tt.successRate} prev={p.successRate} unit="pp" good="up" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{tt.automationRate.toFixed(1)}%</div><DeltaPill cur={tt.automationRate} prev={p.automationRate} unit="pp" good="up" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{fmtMs(tt.p95)}</div><DeltaPill cur={tt.p95} prev={p.p95} unit="pct" good="down" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{fmtInt(tt.perWfToken)}</div><DeltaPill cur={tt.perWfToken} prev={p.perWfToken} unit="pct" good="down" showPrev={false} /></td>
                                        </tr>
                                    );
                                })}
                                    </>
                                )}
                            </tbody>
                        </table>
                        </div>
                        <div className="obs-panel-note obs-type-footer">
                            <span>{firstLoad ? <Skeleton width={64} /> : t('ov.typeTable.total', { count: typeRows.length })}</span>
                            <span>{t('ov.typeTable.hint')}</span>
                        </div>
                    </div>
                    </div>

                    <div className="obs-panel">
                        <div className="obs-panel-title"><h3>{t('ov.trend.title', { type: selectedTypeName })}</h3></div>
                        <div className="obs-chart-grid obs-chart-grid-2">
                            {[
                                // [指标, 标题, Y 轴刻度, 悬停数值, 阈值线, Y 轴上限]：两个比率固定为 0–100，E2E 时长的刻度按秒
                                ['successRate', 'ov.trend.successRate', (v) => `${Math.round(v)}`, (v) => `${v.toFixed(1)}%`, SLO, 100],
                                ['automationRate', 'ov.trend.automationRate', (v) => `${Math.round(v)}`, (v) => `${v.toFixed(1)}%`, null, 100],
                                ['p95', 'ov.trend.e2eP95', fmtSeconds, fmtMs, null, null],
                                ['total', 'ov.trend.executions', (v) => `${Math.round(v)}`, fmtInt, null, null],
                            ].map(([metric, titleKey, fmtY, fmtTip, th, yMax]) => {
                                if (firstLoad) return <ChartSkeleton key={metric} titleKey={titleKey} xLabels={xLabels} />;
                                const curTrend = buildTrend(trendTasks, trendStarts, currentPeriod, metric, currentPeriod.start);
                                const prevTrend = buildTrend(prevTrendTasks, trendStarts, currentPeriod, metric, prevStart);
                                const curVal = computeMetrics(trendTasks)[metric];
                                const fmtVal = metric === 'p95' ? fmtMs(curVal) : metric === 'total' ? fmtInt(curVal) : `${curVal.toFixed(1)}%`;
                                // 悬停提示里的 X 轴时间：第 i 个点对应的时间段，从它的起点到下一个点的起点（最后一个点到周期终点）
                                const bucketEnd = (i) => (i + 1 < trendStarts.length ? trendStarts[i + 1] : currentPeriod.end);
                                const xLabel = (i) => trendBucketLabel(trendStarts[i], bucketEnd(i));
                                // 上期同一点的时间段：把本期的时间段整体往前移一个周期；上期比本期短时，多出来的点在上期没有对应的时间
                                const shift = prevStart.getTime() - currentPeriod.start.getTime();
                                const prevXLabel = (i) => (trendStarts[i].getTime() + shift < prevEnd.getTime()
                                    ? trendBucketLabel(new Date(trendStarts[i].getTime() + shift), new Date(Math.min(bucketEnd(i).getTime() + shift, prevEnd.getTime())))
                                    : '—');
                                return (
                                    <div className="obs-chart-cell" key={metric}>
                                        <div className="obs-chart-cell-title"><span>{t(titleKey)}</span><b>{fmtVal}</b></div>
                                        <LineChart cur={curTrend} prev={prevTrend} fmtY={fmtY} fmtTip={fmtTip} threshold={th} yMax={yMax} xLabel={xLabel} prevXLabel={prevXLabel} />
                                        <div className="obs-xaxis">{xLabels.map((label, i) => <span key={i}>{label}</span>)}</div>
                                    </div>
                                );
                            })}
                            <div className="obs-chart-legend" style={{ gridColumn: '1/-1' }}>
                                <span><i className="obs-chart-swatch" style={{ background: '#2563eb' }} />{t('ov.trend.current')}</span>
                                <span><i className="obs-chart-swatch" style={{ background: 'currentColor', opacity: 0.35 }} />{t('ov.trend.previous')}</span>
                            </div>
                        </div>
                    </div>
                </div>
                </div>

                <div className="obs-panel">
                        <div className="obs-panel-title">
                            <h3>{t('ov.exec.title', { type: selectedTypeName })}</h3>
                            {hasCustomWidths && (
                                <div className="obs-list-tools" style={{ margin: 0, gap: '8px' }}>
                                    <button type="button" className="obs-btn obs-col-reset" onClick={resetAll} title={t('ov.exec.resetColumnsTitle')}>{t('ov.exec.resetColumns')}</button>
                                </div>
                            )}
                        </div>
                    <div className="obs-task-scroll">
                        <div ref={listRef} className={`obs-task-list${hasCustomWidths ? ' obs-task-list-resized' : ''}`} style={{ gridTemplateColumns: gridTemplate }}>
                            <div className="obs-task-row obs-task-head">
                                {COLUMNS.map((column) => {
                                    const label = t(column.labelKey);
                                    const sortable = column.key !== 'actions' && column.key !== 'index';
                                    const active = sortable && sort?.key === column.key;
                                    return (
                                        <span key={column.key} className="obs-task-head-cell" title={t('ov.col.resizeHint')} onDoubleClick={() => resetColumn(column.key)}>
                                            <span className="obs-head-line">
                                                {sortable ? (
                                                    <span
                                                        className={`obs-task-head-label obs-task-sortable${active ? ' active' : ''}`}
                                                        role="button"
                                                        tabIndex={0}
                                                        title={active
                                                            ? t('ov.exec.sortedTitle', { column: label, dir: t(sort.dir === 'asc' ? 'ov.exec.sortAsc' : 'ov.exec.sortDesc') })
                                                            : t('ov.exec.sortTitle', { column: label })}
                                                        onClick={() => toggleSort(column.key)}
                                                        onDoubleClick={(event) => event.stopPropagation()}
                                                        onKeyDown={(event) => {
                                                            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleSort(column.key); }
                                                        }}
                                                    >
                                                        {label}
                                                        <span className="sort-hint">{active ? (sort.dir === 'asc' ? '▲' : '▼') : '⇅'}</span>
                                                    </span>
                                                ) : (
                                                    <span className="obs-task-head-label">{label}</span>
                                                )}
                                                {/* 表头的筛选入口：名称列是放大镜，类型、状态、自动化列是漏斗；点击后在下方弹出搜索框或选项 */}
                                                {headFilters[column.key] && (
                                                    <span className="obs-head-filter-wrap">
                                                        <button type="button" className={`obs-icon-btn${headFilters[column.key].value !== headFilters[column.key].empty ? ' active' : ''}`}
                                                            title={headFilters[column.key].title} aria-label={headFilters[column.key].title} aria-expanded={openFilter === column.key}
                                                            onClick={(event) => { event.stopPropagation(); setOpenFilter(openFilter === column.key ? null : column.key); }}
                                                            onDoubleClick={(event) => event.stopPropagation()}>
                                                            {headFilters[column.key].icon === 'search' ? <IconSearch /> : <IconFilter />}
                                                        </button>
                                                        {openFilter === column.key && headFilters[column.key].options && (
                            <div className={`obs-head-popover obs-head-menu${headFilters[column.key].nowrap ? ' obs-head-menu-nowrap' : ''}`} role="listbox"
                                                                style={headFilters[column.key].nowrap ? { maxHeight: typeMenuMaxHeight } : undefined}>
                                                                {headFilters[column.key].options.map(([value, text]) => (
                                                                    <button type="button" key={value} role="option" aria-selected={headFilters[column.key].value === value}
                                                                        className={`obs-head-option${headFilters[column.key].value === value ? ' active' : ''}`}
                                                                        onClick={(event) => { event.stopPropagation(); headFilters[column.key].onChange(value); setOpenFilter(null); }}>
                                                                        {text}
                                                                    </button>
                                                                ))}
                                                            </div>
                                                        )}
                                                        {openFilter === column.key && !headFilters[column.key].options && (
                                                            <div className="obs-head-popover">
                                                                <input className="obs-head-filter" type="search" autoFocus value={nameQuery} placeholder={t('ov.exec.searchWorkflow')} title={t('ov.exec.searchWorkflow')}
                                                                    onChange={(e) => setNameQuery(e.target.value)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
                                                                    onKeyDown={(e) => { if (e.key === 'Escape') setOpenFilter(null); }} />
                                                            </div>
                                                        )}
                                                    </span>
                                                )}
                                            </span>
                                            {sortable && (
                                                <span className="obs-col-resizer" role="separator" aria-orientation="vertical" aria-label={t('ov.col.resizeAria', { column: label })}
                                                    onPointerDown={(event) => onHandlePointerDown(event, column.key)} onPointerMove={onHandlePointerMove} onPointerUp={onHandlePointerUp} onPointerCancel={onHandlePointerUp}
                                                    onDoubleClick={(event) => { event.stopPropagation(); resetColumn(column.key); }}
                                                />
                                            )}
                                        </span>
                                    );
                                })}
                            </div>
                            {firstLoad ? <ExecRowsSkeleton /> : pageRows.map((row, index) => {
                                // 自动化取列表接口的 automated；接口没有返回时按全自动显示
                                // 行以执行 ID 标识（列表接口的 runId 为必填项）：同一工作流的多次执行工作流 ID 相同，不能用它标识行
                                // 序号在所有页里连续
                                const steps = rowSteps(row);
                                const tTokens = rowTokens(row);
                                const autoCls = row.automated === false ? 'obs-pill-warn' : 'obs-pill-ok';
                                const autoKey = row.automated === false ? 'common.auto.manual' : 'common.auto.full';
                                return (
                                    <div key={row.runId} className={`obs-task-row ${row.status === 'error' ? 'obs-task-row-err' : ''}`} onClick={() => onOpen(row)} role="button" tabIndex={0}
                                        onKeyDown={(e) => { if (e.key === 'Enter') onOpen(row); }}>
                                        <span className="obs-task-index">{(currentPage - 1) * pageSize + index + 1}</span>
                                        <div className="obs-task-title">
                                            <span className="obs-task-name">{workflowTitle(row)}</span>
                                            <span className="obs-task-run" title={row.traceId ? `traceId: ${row.traceId}` : undefined}>{row.traceId || '—'}</span>
                                        </div>
                                        <span className="obs-pill obs-type-tag" title={row.taskType}>{taskTypeLabel(row.taskType)}</span>
                                        <StatusPill status={row.status} />
                                        <span className="obs-task-time">{fmtTime(row.startedAt)}<em>{fmtAgo(row.startedAt, t)}</em></span>
                                        <span className="obs-task-dur">{fmtMs(row.durationMs)}</span>
                                        <span className="obs-task-spans">{steps != null ? steps : '—'}</span>
                                        <span className="obs-task-auto"><span className={`obs-pill ${autoCls}`}>{t(autoKey)}</span></span>
                                        <span className="obs-task-dur">{tTokens != null ? fmtInt(tTokens) : '—'}</span>
                                        <span className="obs-task-actions">
                                            <button type="button" className="obs-btn obs-task-action" onClick={(e) => { e.stopPropagation(); onOpen(row); }} title={t('ov.exec.rawSignalsTitle')}>{t('ov.exec.rawSignals')}</button>
                                            {BUSINESS_ENTRY_SHOWN && (
                                                <button type="button" className="obs-btn obs-task-action obs-task-action-biz" onClick={(e) => { e.stopPropagation(); onOpenBusiness(row); }} title={t('ov.exec.businessTitle')}>{t('ov.exec.business')}</button>
                                            )}
                                        </span>
                                    </div>
                                );
                            })}
                            {!firstLoad && filtered.length === 0 && <div className="obs-list-empty"><p>{t('ov.exec.noMatch')}</p></div>}
                        </div>
                    </div>
                    {rows.length > 0 && (
                        // 分页栏：总条数、每页条数、上一页 / 页码 / 下一页、跳转到指定页
                        <div className="obs-pager">
                            <span className="obs-list-hint">{t('ov.exec.pageTotal', { total: rows.length })}</span>
                            <label className="obs-pager-size">
                                {t('ov.exec.pageSize')}
                                <select className="obs-select" value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                                    {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
                                </select>
                                {t('ov.exec.pageSizeUnit')}
                            </label>
                            <button type="button" className="obs-btn" disabled={currentPage <= 1} onClick={() => goToPage(currentPage - 1)}>{t('ov.exec.prevPage')}</button>
                            <span className="obs-pager-info">{t('ov.exec.pageInfo', { page: currentPage, pages: pageCount })}</span>
                            <button type="button" className="obs-btn" disabled={currentPage >= pageCount} onClick={() => goToPage(currentPage + 1)}>{t('ov.exec.nextPage')}</button>
                            <label className="obs-pager-jump">
                                {t('ov.exec.jumpTo')}
                                <input className="obs-pager-input" type="text" inputMode="numeric" value={jump} aria-label={t('ov.exec.jumpTo')}
                                    onChange={(e) => setJump(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') goToPage(parseInt(jump, 10)); }} />
                                {t('ov.exec.pageUnit', { pages: pageCount })}
                                <button type="button" className="obs-btn" onClick={() => goToPage(parseInt(jump, 10))} disabled={!Number.isInteger(parseInt(jump, 10))}>{t('ov.exec.jump')}</button>
                            </label>
                        </div>
                    )}
                    {!firstLoad && <div className="obs-panel-note">{BUSINESS_ENTRY_SHOWN
                        ? t('ov.exec.note', { shown: pageRows.length, total, button: t('ov.exec.business') })
                        : t('ov.exec.noteRaw', { shown: pageRows.length, total })}</div>}
                </div>
                </>
            )}
            {/* 首次加载时卡片先按布局画出来（占位块），加载提示像原来一样居中显示，盖在卡片上面 */}
            {firstLoad && <LoadingOverlay />}
        </div>
    );
}
