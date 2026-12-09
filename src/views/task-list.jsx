import React, { useEffect, useMemo, useState } from 'react';
import { taskTypeLabel, t, useLocale, workflowTitle } from '../i18n';
import { fmtAgo, fmtMs, fmtTime } from '../lib/format';
import { explainNetworkError, summarizeNetworkError } from '../lib/net-error';
import { BizKpi, StatusPill } from '../ui/common';
import { IconRefresh } from '../ui/icons';
import { useResizableColumns } from '../hooks/useResizableColumns';

/** 执行列表的列：表头与数据行共用，顺序即渲染顺序。文案键见 i18n/zh.js、i18n/en.js。 */
const COLUMNS = [
    // 每列的宽度是表格宽度的百分比，合计 100；名称列放不下的文字换行，操作列的按钮靠右
    { key: 'task', labelKey: 'ov.col.workflow', percent: 18 },
    { key: 'type', labelKey: 'ov.col.type', percent: 12 },
    { key: 'status', labelKey: 'ov.col.status', percent: 7 },
    { key: 'time', labelKey: 'ov.col.startedAt', percent: 10 },
    { key: 'duration', labelKey: 'ov.col.duration', percent: 7 },
    { key: 'steps', labelKey: 'ov.col.steps', percent: 6 },
    { key: 'automated', labelKey: 'ov.col.automation', percent: 11 },
    { key: 'token', labelKey: 'ov.col.token', percent: 7 },
    { key: 'actions', labelKey: 'ov.col.actions', percent: 22 },
];
const COLUMN_PERCENTS = Object.fromEntries(COLUMNS.map((column) => [column.key, column.percent]));
const COLUMN_STORAGE_KEY = 'openan.observation-center.task-list.columnPercents';
// 与 index.css 中 .obs-task-list 的 column-gap 保持一致
const COLUMN_GAP = '8px';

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
/** 周期下拉框至少展示的周期数（含当前周期）。 */
const MIN_PERIODS = 4;
/** 列表一次加载的周期数（含当前周期）：按这个窗口向查询服务取数，更早的周期不在页面展示。 */
const LIST_PERIODS = 12;

const pad = (n) => String(n).padStart(2, '0');

function periodKeyOf(type, date) {
    const d = new Date(date);
    if (type === 'day') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (type === 'week') { const onejan = new Date(d.getFullYear(), 0, 1); const week = Math.ceil(((d - onejan) / 86400000 + onejan.getDay() + 1) / 7); return `${d.getFullYear()}-W${pad(week)}`; }
    if (type === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    if (type === 'quarter') return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`;
    if (type === 'year') return `${d.getFullYear()}`;
    return '';
}

function periodStart(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    if (type === 'week') { const day = d.getDay() || 7; const start = new Date(d); start.setDate(d.getDate() - day + 1); start.setHours(0, 0, 0, 0); return start; }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth(), 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1);
    if (type === 'year') return new Date(d.getFullYear(), 0, 1);
    return d;
}

function periodEnd(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    if (type === 'week') { const day = d.getDay() || 7; const start = new Date(d); start.setDate(d.getDate() - day + 1); start.setHours(0, 0, 0, 0); return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7); }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth() + 1, 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 + 3, 1);
    if (type === 'year') return new Date(d.getFullYear() + 1, 0, 1);
    return d;
}

function fmtDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

/** 列表时间窗口的起点（ISO 时间）：当前周期往前共 LIST_PERIODS 个周期，按浏览器本地时间划分。 */
function listRangeFrom(type) {
    const now = new Date();
    const back = LIST_PERIODS - 1;
    let d;
    if (type === 'week') d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7 * back);
    else if (type === 'month') d = new Date(now.getFullYear(), now.getMonth() - back, 1);
    else if (type === 'quarter') d = new Date(now.getFullYear(), now.getMonth() - 3 * back, 1);
    else if (type === 'year') d = new Date(now.getFullYear() - back, 0, 1);
    else d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    return periodStart(type, d).toISOString();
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

function keyToDate(key, type) {
    if (type === 'day') return new Date(key + 'T00:00:00');
    if (type === 'month') return new Date(key + '-01T00:00:00');
    if (type === 'year') return new Date(key + '-01-01T00:00:00');
    if (type === 'week') { const m = key.match(/^(\d{4})-W(\d{2})$/); if (m) { const onejan = new Date(Number(m[1]), 0, 1); return new Date(Number(m[1]), 0, 1 + (Number(m[2]) - 1) * 7 + (1 - (onejan.getDay() || 7))); } return new Date(); }
    if (type === 'quarter') { const m = key.match(/^(\d{4})-Q(\d)$/); if (m) return new Date(Number(m[1]), (Number(m[2]) - 1) * 3, 1); return new Date(); }
    return new Date();
}

/** 周期下拉框的选项。其中包含文案（range / progress），所以语言变化时需要重新计算。 */
function buildPeriods(allTasks, type, tFn) {
    const set = new Set();
    const nowKey = periodKeyOf(type, new Date());
    set.add(nowKey);
    for (const t of allTasks) {
        if (!t.startedAt) continue;
        set.add(periodKeyOf(type, t.startedAt));
    }
    // 下拉框至少保留 MIN_PERIODS 个周期：当前周期和从它往前连续推的 3 个周期始终在列，即使这些周期没有数据
    let cursor = nowKey;
    for (let i = 1; i < MIN_PERIODS; i++) {
        const prevKey = prevPeriodKey(type, keyToDate(cursor, type));
        if (!prevKey || prevKey === cursor) break;
        set.add(prevKey);
        cursor = prevKey;
    }
    const keys = [...set].sort().reverse();
    const nowMeta = periodMeta(type, new Date(), tFn);
    return keys.map((key) => {
        const isCurrent = key === nowKey;
        const s = isCurrent ? nowMeta.start : periodStart(type, keyToDate(key, type));
        const e = isCurrent ? nowMeta.end : periodEnd(type, keyToDate(key, type));
        let range, progress;
        if (isCurrent) {
            range = nowMeta.range;
            progress = nowMeta.progress;
        } else {
            range = `${fmtDate(s)} ~ ${fmtDate(new Date(e - 86400000))}`;
            progress = '';
        }
        return { key, label: key, done: isCurrent ? nowMeta.done : true, range, progress, start: s, end: e };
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
    // 自动化率：只有明确标记为全自动（automated === true）的执行才算自动化；
    // 「未上报」的执行按未自动化计（与《业务指标视图.md》一致：未传该标记的执行按未自动化计）
    const automated = tasks.filter((t) => t.automated === true).length;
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
    if (key === 'automated') return row.automated === true ? 0 : row.automated === false ? 1 : null;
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

/** 趋势折线图：本期实线 + 上期虚线，可选 SLO 阈值线（与参考 HTML 的 lineChart 一致）。 */
function LineChart({ cur, prev, fmtY, threshold }) {
    const w = 320, h = 92;
    const all = [...cur, ...prev].filter((v) => v != null);
    // 无数据时仍按同一画幅渲染：期内趋势卡片是对左侧「按工作流类型」卡片限高的基准，高度不能随数据有无而变
    const empty = all.length === 0;
    let min = empty ? 0 : Math.min(...all), max = empty ? 1 : Math.max(...all);
    if (threshold != null) { min = Math.min(min, threshold); max = Math.max(max, threshold); }
    const p = (max - min) * 0.15 || 1;
    min -= p; max += p;
    const n = cur.length;
    const x = (i) => 8 + (i / Math.max(1, n - 1)) * (w - 16);
    const y = (v) => h - 18 - ((v - min) / (max - min)) * (h - 30);
    const path = (arr) => { let d = ''; arr.forEach((v, i) => { if (v != null) d += `${d ? ' L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; }); return d; };
    return (
        <svg className="obs-chart-svg" viewBox={`0 0 ${w} ${h}`}>
            {[0, 0.5, 1].map((t) => {
                const v = min + (max - min) * t;
                return (
                    <g key={t}>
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
        </svg>
    );
}

/** 把周期内的任务按时间等分成 points 个桶，逐桶算指标，形成趋势序列。 */
function buildTrend(taskList, type, period, metric, points) {
    const start = period.start.getTime(), end = period.end.getTime();
    const buckets = Array.from({ length: points }, () => []);
    for (const t of taskList) {
        const ts = new Date(t.startedAt).getTime();
        if (!Number.isFinite(ts)) continue;
        const idx = Math.min(points - 1, Math.max(0, Math.floor(((ts - start) / (end - start)) * points)));
        buckets[idx].push(t);
    }
    const now = Date.now();
    return buckets.map((b, i) => {
        const bucketEnd = start + ((i + 1) / points) * (end - start);
        if (bucketEnd > now && b.length === 0) return null;
        return computeMetrics(b)[metric];
    });
}

const TREND_POINTS = { day: 24, week: 7, month: 30, quarter: 13, year: 12 };
const SLO = 99;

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
    // 执行列表的排序：{ key: 列, dir: asc | desc }；null 表示按接口返回的顺序
    const [sort, setSort] = useState(null);
    const { widths, onHandlePointerDown, onHandlePointerMove, onHandlePointerUp, resetColumn, resetAll } =
        useResizableColumns(COLUMN_STORAGE_KEY, COLUMN_PERCENTS);
    const gridTemplate = useMemo(() => buildGridTemplate(widths), [widths]);
    const hasCustomWidths = Object.keys(widths).length > 0;
    const allTasks = (dataset?.tasks || []).slice();
    // 订阅语言变化：门户切换语言时整页重新渲染
    const locale = useLocale();

    // 周期类型决定列表的时间窗口：切换日 / 周 / 月时按新的窗口重新取数
    const listFrom = useMemo(() => listRangeFrom(periodType), [periodType]);
    useEffect(() => { onRangeChange?.({ from: listFrom }); }, [listFrom, onRangeChange]);

    const periods = useMemo(() => buildPeriods(allTasks, periodType, t), [allTasks, periodType, locale]);
    const currentPeriod = periods.find((p) => p.key === periodKey) || periods[0] || { key: '', label: '' };

    const tasks = useMemo(() => allTasks.filter((t) => inPeriod(t, periodType, currentPeriod.key)), [allTasks, periodType, currentPeriod]);

    const prevKey = useMemo(() => prevPeriodKey(periodType, keyToDate(currentPeriod.key, periodType)), [periodType, currentPeriod]);
    const prevTasks = useMemo(() => allTasks.filter((t) => inPeriod(t, periodType, prevKey)), [allTasks, periodType, prevKey]);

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

    const total = cur.total;

    // 状态筛选的三类互斥：成功 / 失败 / 已取消（未上报自动化的执行只归在「全部」里）
    const filtered = tasks.filter((t) => {
        if (statusFilter === 'ok' && (t.status === 'error' || t.status === 'cancelled')) return false;
        if (statusFilter === 'error' && t.status !== 'error') return false;
        if (statusFilter === 'cancelled' && t.status !== 'cancelled') return false;
        if (autoFilter === 'auto' && t.automated !== true) return false;
        if (autoFilter === 'manual' && t.automated !== false) return false;
        if (typeFilter !== 'all' && t.taskType !== typeFilter) return false;
        return true;
    });
    const rows = sort ? [...filtered].sort((a, b) => compareRows(a, b, sort.key, sort.dir)) : filtered;
    const toggleSort = (key) => setSort((s) => (s && s.key === key
        ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: FIRST_SORT_DIR[key] || 'asc' }));

    return (
        <div className="obs-body">
            {loading && !dataset && (
                <div className="obs-list-empty"><div className="obs-spinner" /><p>{t('ov.loading')}</p></div>
            )}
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
            {dataset && (
                <>
                <div className="obs-list-tools">
                    <div className="obs-filter">
                        {PERIOD_TYPES.map((pt) => (
                            <button key={pt.key} type="button" className={`obs-filter-btn ${periodType === pt.key ? 'obs-filter-btn-active' : ''}`} onClick={() => onPeriodTypeChange(pt.key, buildPeriods(allTasks, pt.key, t)[0]?.key || '')}>{t(pt.labelKey)}</button>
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
                    <BizKpi label={t('ov.kpi.executions')} value={fmtInt(cur.total)} sub={<DeltaPill cur={cur.total} prev={prev.total} good="neutral" />} />
                    <BizKpi label={t('ov.kpi.successRate')} value={`${cur.successRate.toFixed(1)}%`} sub={<DeltaPill cur={cur.successRate} prev={prev.successRate} unit="pp" good="up" prevFmt={(v) => `${v.toFixed(1)}%`} />} />
                    <BizKpi label={t('ov.kpi.automationRate')} value={`${cur.automationRate.toFixed(1)}%`} sub={<DeltaPill cur={cur.automationRate} prev={prev.automationRate} unit="pp" good="up" prevFmt={(v) => `${v.toFixed(1)}%`} />} />
                    <BizKpi label={t('ov.kpi.e2eP95')} value={fmtMs(cur.p95)} sub={<DeltaPill cur={cur.p95} prev={prev.p95} unit="pct" good="down" prevFmt={(v) => fmtMs(Math.round(v))} />} />
                    <BizKpi label={t('ov.kpi.tokenCost')} value={fmtInt(cur.perWfToken)} sub={<DeltaPill cur={cur.perWfToken} prev={prev.perWfToken} unit="pct" good="down" />} />
                </div>

                <div className="obs-type-trend-wrap">
                <div className="obs-biz-grid obs-type-trend">
                    <div className="obs-type-col">
                    <div className="obs-panel obs-type-panel">
                        <div className="obs-panel-title"><h3>{t('ov.typeTable.title')}</h3><span className="obs-panel-note" style={{ margin: 0 }}>{t('ov.typeTable.note')}</span></div>
                        <div className="obs-type-scroll">
                        <table className="obs-biz-table obs-type-table">
                            <thead><tr>
                                <th>{t('ov.typeTable.type')}</th>
                                <th className="num">{t('ov.typeTable.executions')}</th>
                                <th className="num">{t('ov.typeTable.successRate')}</th>
                                <th className="num">{t('ov.typeTable.automationRate')}</th>
                                <th className="num">{t('ov.typeTable.e2e')}</th>
                                <th className="num">{t('ov.typeTable.tokenCost')}</th>
                            </tr></thead>
                            <tbody>
                                <tr className={`selectable ${typeFilter === 'all' ? 'selected' : ''}`} onClick={() => setTypeFilter('all')}>
                                    <td><div className="obs-cell-main">{t('common.allTypes')}</div></td>
                                    <td className="num"><div className="obs-cell-main">{fmtInt(cur.total)}</div><DeltaPill cur={cur.total} prev={prev.total} good="neutral" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main" style={{ color: cur.successRate === 100 ? '#16a34a' : (cur.total && cur.successRate < 100 ? '#dc2626' : '') }}>{cur.successRate.toFixed(1)}%</div><DeltaPill cur={cur.successRate} prev={prev.successRate} unit="pp" good="up" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{cur.automationRate.toFixed(1)}%</div><DeltaPill cur={cur.automationRate} prev={prev.automationRate} unit="pp" good="up" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{fmtMs(cur.p95)}</div><DeltaPill cur={cur.p95} prev={prev.p95} unit="pct" good="down" showPrev={false} /></td>
                                    <td className="num"><div className="obs-cell-main">{fmtInt(cur.perWfToken)}</div><DeltaPill cur={cur.perWfToken} prev={prev.perWfToken} unit="pct" good="down" showPrev={false} /></td>
                                </tr>
                                {taskTypes.map((tt) => {
                                    const p = tt.prev;
                                    return (
                                        <tr key={tt.key} className={`selectable ${typeFilter === tt.key ? 'selected' : ''}`} onClick={() => setTypeFilter(tt.key)}>
                                            <td><div className="obs-cell-main">{tt.name}</div></td>
                                            <td className="num"><div className="obs-cell-main">{fmtInt(tt.total)}</div><DeltaPill cur={tt.total} prev={p.total} good="neutral" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main" style={{ color: tt.successRate === 100 ? '#16a34a' : (tt.total && tt.successRate < 100 ? '#dc2626' : '') }}>{tt.successRate.toFixed(1)}%</div><DeltaPill cur={tt.successRate} prev={p.successRate} unit="pp" good="up" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{tt.automationRate.toFixed(1)}%</div><DeltaPill cur={tt.automationRate} prev={p.automationRate} unit="pp" good="up" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{fmtMs(tt.p95)}</div><DeltaPill cur={tt.p95} prev={p.p95} unit="pct" good="down" showPrev={false} /></td>
                                            <td className="num"><div className="obs-cell-main">{fmtInt(tt.perWfToken)}</div><DeltaPill cur={tt.perWfToken} prev={p.perWfToken} unit="pct" good="down" showPrev={false} /></td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                        </div>
                        <div className="obs-panel-note">{t('ov.typeTable.hint')}</div>
                    </div>
                    </div>

                    <div className="obs-panel">
                        <div className="obs-panel-title"><h3>{t('ov.trend.title', { type: selectedTypeName })}</h3></div>
                        <div className="obs-chart-grid obs-chart-grid-2">
                            {[
                                ['successRate', 'ov.trend.successRate', (v) => `${v.toFixed(1)}`, SLO],
                                ['automationRate', 'ov.trend.automationRate', (v) => `${v.toFixed(1)}`, null],
                                ['p95', 'ov.trend.e2eP95', (v) => `${Math.round(v)}`, null],
                                ['total', 'ov.trend.executions', (v) => `${Math.round(v)}`, null],
                            ].map(([metric, titleKey, fmtY, th]) => {
                                const points = TREND_POINTS[periodType] || 12;
                                const curTrend = buildTrend(trendTasks, periodType, currentPeriod, metric, points);
                                const prevTrend = buildTrend(prevTrendTasks, periodType, currentPeriod, metric, points);
                                const curVal = computeMetrics(trendTasks)[metric];
                                const fmtVal = metric === 'p95' ? fmtMs(curVal) : metric === 'total' ? fmtInt(curVal) : `${curVal.toFixed(1)}%`;
                                return (
                                    <div className="obs-chart-cell" key={metric}>
                                        <div className="obs-chart-cell-title"><span>{t(titleKey)}</span><b>{fmtVal}</b></div>
                                        <LineChart cur={curTrend} prev={prevTrend} fmtY={fmtY} threshold={th} />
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
                        <div className="obs-list-tools" style={{ margin: 0, gap: '8px' }}>
                            <span className="obs-filter-label">{t('ov.exec.filterStatus')}</span>
                            <div className="obs-filter">
                                {[['all', 'common.all'], ['ok', 'common.status.success'], ['error', 'common.status.failed'], ['cancelled', 'common.status.cancelled']].map(([k, key]) => (
                                    <button key={k} type="button" className={`obs-filter-btn ${statusFilter === k ? 'obs-filter-btn-active' : ''}`} onClick={() => setStatusFilter(k)}>{t(key)}</button>
                                ))}
                            </div>
                            <span className="obs-filter-sep"></span>
                            <span className="obs-filter-label">{t('ov.exec.filterAutomation')}</span>
                            <div className="obs-filter">
                                {[['all', 'common.all'], ['auto', 'common.auto.full'], ['manual', 'common.auto.manual']].map(([k, key]) => (
                                    <button key={k} type="button" className={`obs-filter-btn ${autoFilter === k ? 'obs-filter-btn-active' : ''}`} onClick={() => setAutoFilter(k)}>{t(key)}</button>
                                ))}
                            </div>
                            {hasCustomWidths && (
                                <button type="button" className="obs-btn obs-col-reset" onClick={resetAll} title={t('ov.exec.resetColumnsTitle')}>{t('ov.exec.resetColumns')}</button>
                            )}
                        </div>
                    </div>
                    <div className="obs-task-scroll">
                        <div className={`obs-task-list${hasCustomWidths ? ' obs-task-list-resized' : ''}`} style={{ gridTemplateColumns: gridTemplate }}>
                            <div className="obs-task-row obs-task-head">
                                {COLUMNS.map((column) => {
                                    const label = t(column.labelKey);
                                    const sortable = column.key !== 'actions';
                                    const active = sortable && sort?.key === column.key;
                                    return (
                                        <span key={column.key} className="obs-task-head-cell" title={t('ov.col.resizeHint')} onDoubleClick={() => resetColumn(column.key)}>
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
                            {rows.map((row) => {
                                // 自动化取列表接口的 automated；接口没有返回时显示「未上报」或 —，不拿其它字段顶替
                                const steps = rowSteps(row);
                                const tTokens = rowTokens(row);
                                const autoCls = row.automated === true ? 'obs-pill-ok' : row.automated === false ? 'obs-pill-warn' : 'obs-pill-neutral';
                                const autoKey = row.automated === true ? 'common.auto.full' : row.automated === false ? 'common.auto.manual' : 'common.auto.unreported';
                                return (
                                    <div key={row.taskId} className={`obs-task-row ${row.status === 'error' ? 'obs-task-row-err' : ''}`} onClick={() => onOpen(row)} role="button" tabIndex={0}
                                        onKeyDown={(e) => { if (e.key === 'Enter') onOpen(row); }}>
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
                                            <button type="button" className="obs-btn obs-task-action obs-task-action-biz" onClick={(e) => { e.stopPropagation(); onOpenBusiness(row); }} title={t('ov.exec.businessTitle')}>{t('ov.exec.business')}</button>
                                        </span>
                                    </div>
                                );
                            })}
                            {filtered.length === 0 && <div className="obs-list-empty"><p>{t('ov.exec.noMatch')}</p></div>}
                        </div>
                    </div>
                    <div className="obs-panel-note">{t('ov.exec.note', { shown: filtered.length, total, button: t('ov.exec.business') })}</div>
                </div>
                </>
            )}
        </div>
    );
}
