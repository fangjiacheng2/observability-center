/**
 * 观测中心列表页的周期：日 / 周 / 月 / 季 / 年。
 *
 * 周期按浏览器本地时间划分：起点是周期开始的本地时间，终点是下一个周期的起点，终点本身不属于本周期。
 * 周期 key 既是下拉框的选项值，也是显示的文字，例如 2026-12-14、2026-W53、2026-12、2026-Q4、2026。
 * 周采用 ISO 周：周一开始，年份取本周四所在的年份，所以 2026-12-31 属于 2026-W53，2027-01-04 属于 2027-W01。
 */

export const pad = (n) => String(n).padStart(2, '0');
const WEEK_MS = 7 * 86400000;

export function periodStart(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    if (type === 'week') { const day = d.getDay() || 7; const start = new Date(d); start.setDate(d.getDate() - day + 1); start.setHours(0, 0, 0, 0); return start; }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth(), 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1);
    if (type === 'year') return new Date(d.getFullYear(), 0, 1);
    return d;
}

export function periodEnd(type, date) {
    const d = new Date(date);
    if (type === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    if (type === 'week') { const start = periodStart('week', d); return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7); }
    if (type === 'month') return new Date(d.getFullYear(), d.getMonth() + 1, 1);
    if (type === 'quarter') return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 + 3, 1);
    if (type === 'year') return new Date(d.getFullYear() + 1, 0, 1);
    return d;
}

/** ISO 周的 key：第 1 周是包含 1 月 4 日的那一周。 */
function weekKeyOf(date) {
    const monday = periodStart('week', date);
    const year = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3).getFullYear();
    const first = periodStart('week', new Date(year, 0, 4));
    return `${year}-W${pad(1 + Math.round((monday - first) / WEEK_MS))}`;
}

export function periodKeyOf(type, date) {
    const d = new Date(date);
    if (type === 'day') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (type === 'week') return weekKeyOf(d);
    if (type === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    if (type === 'quarter') return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`;
    if (type === 'year') return `${d.getFullYear()}`;
    return '';
}

/** 周期 key 对应周期内的一个时刻（起点）；key 不合法时返回当前时间。 */
export function keyToDate(key, type) {
    if (type === 'day') return new Date(key + 'T00:00:00');
    if (type === 'month') return new Date(key + '-01T00:00:00');
    if (type === 'year') return new Date(key + '-01-01T00:00:00');
    if (type === 'week') {
        const m = /^(\d{4})-W(\d{2})$/.exec(key);
        if (m) {
            const first = periodStart('week', new Date(Number(m[1]), 0, 4));
            return new Date(first.getFullYear(), first.getMonth(), first.getDate() + (Number(m[2]) - 1) * 7);
        }
    }
    if (type === 'quarter') {
        const m = /^(\d{4})-Q(\d)$/.exec(key);
        if (m) return new Date(Number(m[1]), (Number(m[2]) - 1) * 3, 1);
    }
    return new Date();
}

export function prevPeriodKey(type, date) {
    const d = new Date(date);
    if (type === 'day') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1));
    if (type === 'week') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7));
    if (type === 'month') return periodKeyOf(type, new Date(d.getFullYear(), d.getMonth() - 1, 1));
    if (type === 'quarter') return periodKeyOf(type, new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3 - 3, 1));
    if (type === 'year') return periodKeyOf(type, new Date(d.getFullYear() - 1, 0, 1));
    return '';
}

/** 最近 count 个周期的 key，当前周期排在第一个。 */
export function calendarPeriodKeys(type, count) {
    const keys = [periodKeyOf(type, new Date())];
    while (keys.length < count) {
        const prev = prevPeriodKey(type, keyToDate(keys[keys.length - 1], type));
        if (!prev || prev === keys[keys.length - 1]) break;
        keys.push(prev);
    }
    return keys;
}

/** 本地时间的日期（YYYY-MM-DD）。 */
function localDate(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地时间与 UTC 的偏移（±HH:MM），例如东八区是 +08:00。 */
function zoneOffset(d) {
    const minutes = Math.abs(d.getTimezoneOffset());
    return `${d.getTimezoneOffset() > 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * 列表的时间窗口：从上一周期的起点到所选周期的终点，起点包含、终点不包含，
 * 所以相邻的周期不会共用同一次运行；多取上一周期是为了页面的环比。
 *
 * 周期的起点都是本地时间的零点，所以窗口只传日期（YYYY-MM-DD），并用 timeZoneOffset 说明按哪个时区划分一天。
 * 夏令时切换当天的偏移与平日不同，两个边界的偏移不一致时改传带时区的本地时间。
 */
export function periodWindow(type, key) {
    const start = periodStart(type, keyToDate(key, type));
    const end = periodEnd(type, start);
    const prevStart = periodStart(type, keyToDate(prevPeriodKey(type, start), type));
    if (zoneOffset(prevStart) === zoneOffset(end)) {
        return { from: localDate(prevStart), to: localDate(end), timeZoneOffset: zoneOffset(end) };
    }
    const stamp = (d) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${zoneOffset(d)}`;
    return { from: stamp(prevStart), to: stamp(end) };
}

/** 详情页指标窗口边界：周期起点 ~ min(周期终点, now)。
 * 过去周期完整闭合（如上周 = 上周一 00:00 ~ 周日 24:00）；当前周期截到当下。 */
export function periodBounds(type, key) {
    const date = keyToDate(key, type);
    const start = periodStart(type, date);
    const end = periodEnd(type, date);
    return { start, end: end <= new Date() ? end : new Date() };
}
