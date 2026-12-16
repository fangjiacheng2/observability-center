// Unit tests for lib/period.js：观测中心列表页的周期 key、周期边界和请求窗口。
// 周期按浏览器本地时间划分，断言一律用本地时间分量构造日期再比较，任何时区下结果一致。
// Run: node src/lib/__tests__/period.test.mjs
import assert from 'node:assert/strict';

const p = await import('../period.js');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 200)); }
}

const TYPES = ['day', 'week', 'month', 'quarter', 'year'];
const local = (y, m, d) => new Date(y, m - 1, d);
const MS = 1;

await check('periodKeyOf → keyToDate → [periodStart, periodEnd) 往返一致：日期落在窗口内，窗口首尾同属一个周期', () => {
    for (const type of TYPES) {
        const step = type === 'week' ? 1 : 3;
        for (let i = 0; i < 1500; i += step) {
            const d = new Date(2024, 0, 1 + i, 13, 37);
            const key = p.periodKeyOf(type, d);
            const start = p.periodStart(type, p.keyToDate(key, type));
            const end = p.periodEnd(type, p.keyToDate(key, type));
            assert.ok(start <= d && d < end, `${type} ${key}: ${d} 不在 [${start}, ${end}) 内`);
            assert.equal(p.periodKeyOf(type, start), key, `${type}: 窗口起点不属于 ${key}`);
            assert.equal(p.periodKeyOf(type, new Date(end.getTime() - MS)), key, `${type}: 窗口终点前一毫秒不属于 ${key}`);
            assert.notEqual(p.periodKeyOf(type, new Date(start.getTime() - MS)), key, `${type}: 上一周期的最后一毫秒也被算作 ${key}`);
            assert.equal(p.prevPeriodKey(type, end), key, `${type}: 窗口终点所在周期的上一个周期不是 ${key}`);
        }
    }
});

await check('week: ISO 周，周一到周日是一个周期，跨年的周不会被拆开', () => {
    assert.equal(p.periodKeyOf('week', local(2026, 12, 28)), '2026-W53');
    assert.equal(p.periodKeyOf('week', local(2026, 12, 31)), '2026-W53');
    assert.equal(p.periodKeyOf('week', local(2027, 1, 1)), '2026-W53');
    assert.equal(p.periodKeyOf('week', local(2027, 1, 3)), '2026-W53');
    assert.equal(p.periodKeyOf('week', local(2027, 1, 4)), '2027-W01');
    assert.equal(p.periodKeyOf('week', local(2024, 1, 1)), '2024-W01');
    assert.equal(p.periodKeyOf('week', local(2024, 12, 30)), '2025-W01');
    const start = p.keyToDate('2026-W53', 'week');
    assert.deepEqual([start.getFullYear(), start.getMonth() + 1, start.getDate(), start.getDay()], [2026, 12, 28, 1]);
    const end = p.periodEnd('week', start);
    assert.deepEqual([end.getFullYear(), end.getMonth() + 1, end.getDate()], [2027, 1, 4]);
    // 同一周内的每一天得到同一个 key，且 key 各不相同
    const keys = new Set();
    for (let day = 1; day <= 7; day++) keys.add(p.periodKeyOf('week', local(2026, 12, 20 + day)));
    assert.deepEqual([...keys], ['2026-W52']);
});

await check('periodKeyOf: 日 / 月 / 季 / 年的 key 与显示文字一致', () => {
    assert.equal(p.periodKeyOf('day', local(2026, 12, 14)), '2026-12-14');
    assert.equal(p.periodKeyOf('month', local(2026, 12, 14)), '2026-12');
    assert.equal(p.periodKeyOf('quarter', local(2026, 12, 14)), '2026-Q4');
    assert.equal(p.periodKeyOf('quarter', local(2026, 1, 1)), '2026-Q1');
    assert.equal(p.periodKeyOf('year', local(2026, 12, 14)), '2026');
    assert.equal(p.periodKeyOf('nope', local(2026, 12, 14)), '');
});

await check('periodStart / periodEnd: 终点是下一个周期的起点，本身不属于本周期', () => {
    const day = p.periodStart('day', local(2026, 12, 14));
    assert.equal(day.getTime(), local(2026, 12, 14).getTime());
    assert.equal(p.periodEnd('day', day).getTime(), local(2026, 12, 15).getTime());
    assert.equal(p.periodStart('month', local(2026, 12, 14)).getTime(), local(2026, 12, 1).getTime());
    assert.equal(p.periodEnd('month', local(2026, 12, 14)).getTime(), local(2027, 1, 1).getTime());
    assert.equal(p.periodStart('quarter', local(2026, 12, 14)).getTime(), local(2026, 10, 1).getTime());
    assert.equal(p.periodEnd('quarter', local(2026, 12, 14)).getTime(), local(2027, 1, 1).getTime());
    assert.equal(p.periodStart('year', local(2026, 12, 14)).getTime(), local(2026, 1, 1).getTime());
    assert.equal(p.periodEnd('year', local(2026, 12, 14)).getTime(), local(2027, 1, 1).getTime());
});

await check('prevPeriodKey: 上一个周期的 key', () => {
    assert.equal(p.prevPeriodKey('day', local(2026, 1, 1)), '2025-12-31');
    assert.equal(p.prevPeriodKey('week', local(2027, 1, 4)), '2026-W53');
    assert.equal(p.prevPeriodKey('month', local(2026, 1, 15)), '2025-12');
    assert.equal(p.prevPeriodKey('quarter', local(2026, 1, 15)), '2025-Q4');
    assert.equal(p.prevPeriodKey('year', local(2026, 6, 1)), '2025');
});

await check('periodWindow: 只传日期并带时区偏移，从上一周期的起点到所选周期的终点', () => {
    const zone = (d) => {
        const minutes = Math.abs(d.getTimezoneOffset());
        return `${d.getTimezoneOffset() > 0 ? '-' : '+'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    };
    const offset = zone(local(2026, 12, 14));
    assert.deepEqual(p.periodWindow('day', '2026-12-14'), { from: '2026-12-13', to: '2026-12-15', timeZoneOffset: offset });
    assert.deepEqual(p.periodWindow('week', '2026-W53'), { from: '2026-12-21', to: '2027-01-04', timeZoneOffset: offset });
    assert.deepEqual(p.periodWindow('month', '2026-12'), { from: '2026-11-01', to: '2027-01-01', timeZoneOffset: offset });
    assert.deepEqual(p.periodWindow('quarter', '2026-Q4'), { from: '2026-07-01', to: '2027-01-01', timeZoneOffset: offset });
    assert.deepEqual(p.periodWindow('year', '2026'), { from: '2025-01-01', to: '2027-01-01', timeZoneOffset: offset });
    // 把日期和偏移还原成时刻，正好是按本地时间算出的上期起点和本期终点；两个边界偏移不同时（夏令时切换）改传带时区的时间
    for (const type of TYPES) {
        const key = p.periodKeyOf(type, local(2026, 6, 17));
        const window = p.periodWindow(type, key);
        const start = p.periodStart(type, p.keyToDate(key, type));
        const end = p.periodEnd(type, start);
        const prevStart = p.periodStart(type, p.keyToDate(p.prevPeriodKey(type, start), type));
        const moment = (bound) => (window.timeZoneOffset ? Date.parse(`${bound}T00:00:00${window.timeZoneOffset}`) : Date.parse(bound));
        assert.equal(moment(window.from), prevStart.getTime(), `${type}: 窗口起点不是上一周期的起点`);
        assert.equal(moment(window.to), end.getTime(), `${type}: 窗口终点不是本期终点`);
        assert.ok(prevStart < start && start < end, type);
    }
});

await check('calendarPeriodKeys: 最近 count 个周期，当前周期排第一，逐个往前且不重复', () => {
    for (const type of TYPES) {
        const keys = p.calendarPeriodKeys(type, 12);
        assert.equal(keys.length, 12, type);
        assert.equal(new Set(keys).size, 12, type);
        assert.equal(keys[0], p.periodKeyOf(type, new Date()), type);
        for (let i = 1; i < keys.length; i++) {
            const start = p.periodStart(type, p.keyToDate(keys[i], type));
            assert.equal(p.periodEnd(type, start).getTime(), p.periodStart(type, p.keyToDate(keys[i - 1], type)).getTime(), `${type}: ${keys[i]} 与 ${keys[i - 1]} 不相邻`);
        }
    }
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
