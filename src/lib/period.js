/** 日历周期工具：周期键、起止边界、键转日期与详情页窗口边界。
 *
 * 列表页周期看板与详情页指标窗口共用这一份实现（周一锚点、闰年/跨年取值由
 * 这里唯一维护）；此前实现在 views/task-list.jsx，抽出避免两处日历口径漂移。
 */

const pad = (n) => String(n).padStart(2, '0');

/** ISO 周的 key（如 2026-W53）：周一开始，年份取本周四所在的年份；第 1 周是包含 1 月 4 日的那一周。
 *  周期的边界按周一开始，key 也必须按同一个规则算，否则跨年的周会被拆成两个周期。 */
function weekKeyOf(date) {
    const monday = periodStart('week', date);
    const year = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3).getFullYear();
    const first = periodStart('week', new Date(year, 0, 4));
    return `${year}-W${pad(1 + Math.round((monday - first) / 604800000))}`;
}

/** 周期键：day `YYYY-MM-DD`、week `YYYY-Wnn`（ISO 周）、month `YYYY-MM`、quarter `YYYY-Qn`、year `YYYY`。 */
export function periodKeyOf(type, date) {
    const d = new Date(date);
    if (type === 'day') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (type === 'week') return weekKeyOf(d);
    if (type === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    if (type === 'quarter') return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`;
    if (type === 'year') return `${d.getFullYear()}`;
    return '';
}

/** 周期起点（本地时区 00:00）；周以周一为锚（getDay() 周日=0 的坑在此统一处理）。 */
export function periodStart(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    if (type === 'week') { const day = d.getDay() || 7; const start = new Date(d); start.setDate(d.getDate() - day + 1); start.setHours(0, 0, 0, 0); return start; }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth(), 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1);
    if (type === 'year') return new Date(d.getFullYear(), 0, 1);
    return d;
}

/** 周期终点（下周期起点，排他端）。 */
export function periodEnd(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    if (type === 'week') { const day = d.getDay() || 7; const start = new Date(d); start.setDate(d.getDate() - day + 1); start.setHours(0, 0, 0, 0); return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7); }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth() + 1, 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 + 3, 1);
    if (type === 'year') return new Date(d.getFullYear() + 1, 0, 1);
    return d;
}

/** 周期键 → 该周期内任一时刻（用于反查起止边界）。非法键回退当前时刻。 */
export function keyToDate(key, type) {
    if (type === 'day') return new Date(key + 'T00:00:00');
    if (type === 'month') return new Date(key + '-01T00:00:00');
    if (type === 'year') return new Date(key + '-01-01T00:00:00');
    if (type === 'week') { const m = key.match(/^(\d{4})-W(\d{2})$/); if (m) { const first = periodStart('week', new Date(Number(m[1]), 0, 4)); return new Date(first.getFullYear(), first.getMonth(), first.getDate() + (Number(m[2]) - 1) * 7); } return new Date(); }
    if (type === 'quarter') { const m = key.match(/^(\d{4})-Q(\d)$/); if (m) return new Date(Number(m[1]), (Number(m[2]) - 1) * 3, 1); return new Date(); }
    return new Date();
}

/** 详情页指标窗口边界：周期起点 ~ min(周期终点, now)。
 * 过去周期完整闭合（如上周 = 上周一 00:00 ~ 周日 24:00）；当前周期截到当下。 */
export function periodBounds(type, key) {
    const date = keyToDate(key, type);
    const start = periodStart(type, date);
    const end = periodEnd(type, date);
    return { start, end: end <= new Date() ? end : new Date() };
}

/** 期内趋势图每个点对应的时间段起点，按日历对齐，某一天的运行只会落在这一天所在的点上：
 *  日维度每小时一个点，周、月、季度维度每天一个点，年维度每月一个点。 */
export function trendBucketStarts(type, period) {
    const { start, end } = period;
    const starts = [];
    if (type === 'day') {
        for (let hour = 0; hour < 24; hour++) starts.push(new Date(start.getFullYear(), start.getMonth(), start.getDate(), hour));
    } else if (type === 'year') {
        for (let d = new Date(start.getFullYear(), start.getMonth(), 1); d < end; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) starts.push(d);
    } else {
        for (let d = new Date(start); d < end; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) starts.push(d);
    }
    return starts;
}

/** 一个时刻所在的点的序号：起点不晚于这个时刻的最后一个点。 */
export function trendBucketIndex(starts, time) {
    let index = starts.length - 1;
    while (index > 0 && starts[index].getTime() > time) index--;
    return index;
}

/** 趋势图悬停提示里的时间文字：不足一天的时间段显示到分钟，一天显示日期，按月的显示年月，其余显示起止日期。 */
export function trendBucketLabel(from, to) {
    const day = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const last = new Date(to.getTime() - 1);
    if (to.getTime() - from.getTime() < 23 * 3600000) return `${day(from)} ${pad(from.getHours())}:${pad(from.getMinutes())}`;
    const sameDay = from.getFullYear() === last.getFullYear() && from.getMonth() === last.getMonth() && from.getDate() === last.getDate();
    if (sameDay) return day(from);
    if (to.getTime() - from.getTime() >= 28 * 24 * 3600000) return `${from.getFullYear()}-${pad(from.getMonth() + 1)}`;
    return `${day(from)} ~ ${day(last)}`;
}
