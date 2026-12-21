// Unit tests for the trend buckets of lib/period.js：趋势图的每个点对应一个按日历对齐的时间段，某一天的运行落在这一天所在的点上。
// Run: node src/lib/__tests__/period-trend.test.mjs
import assert from 'node:assert/strict';

const p = await import('../period.js');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 200)); }
}

const local = (y, m, d, hour = 0) => new Date(y, m - 1, d, hour);
const md = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

await check('month: one point per calendar day, so a run on the 17th lands on the point of the 17th', () => {
    const period = { start: local(2026, 12, 1), end: local(2027, 1, 1) };
    const starts = p.trendBucketStarts('month', period);
    assert.equal(starts.length, 31);
    assert.deepEqual([md(starts[0]), md(starts[16]), md(starts[30])], ['12-01', '12-17', '12-31']);
    const index = p.trendBucketIndex(starts, local(2026, 12, 17, 2).getTime());
    assert.equal(md(starts[index]), '12-17');
    assert.equal(p.trendBucketLabel(starts[index], starts[index + 1]), '12-17');
});

await check('quarter: one point per calendar day, as in the month view', () => {
    const period = { start: local(2026, 10, 1), end: local(2027, 1, 1) };
    const starts = p.trendBucketStarts('quarter', period);
    assert.equal(starts.length, 92);
    assert.deepEqual([md(starts[0]), md(starts[30]), md(starts[61]), md(starts[91])], ['10-01', '10-31', '12-01', '12-31']);
    const index = p.trendBucketIndex(starts, local(2026, 12, 17, 2).getTime());
    assert.equal(md(starts[index]), '12-17', 'a run on the 17th is shown on the point of the 17th');
    assert.equal(p.trendBucketLabel(starts[index], starts[index + 1]), '12-17');
    assert.equal(p.trendBucketLabel(starts[91], period.end), '12-31');
});

await check('a label shows a range only when a point covers several days', () => {
    assert.equal(p.trendBucketLabel(local(2026, 12, 17), local(2026, 12, 24)), '12-17 ~ 12-23');
});

await check('day: one point per hour, labelled to the minute; week: one point per day; year: one point per month', () => {    const day = p.trendBucketStarts('day', { start: local(2026, 12, 16), end: local(2026, 12, 17) });
    assert.equal(day.length, 24);
    assert.equal(p.trendBucketLabel(day[14], day[15]), '12-16 14:00');
    assert.equal(p.trendBucketLabel(day[23], local(2026, 12, 17)), '12-16 23:00');
    const week = p.trendBucketStarts('week', { start: local(2026, 12, 14), end: local(2026, 12, 21) });
    assert.equal(week.length, 7);
    assert.equal(p.trendBucketLabel(week[3], week[4]), '12-17');
    const year = p.trendBucketStarts('year', { start: local(2026, 1, 1), end: local(2027, 1, 1) });
    assert.equal(year.length, 12);
    assert.equal(p.trendBucketLabel(year[11], local(2027, 1, 1)), '2026-12');
});

await check('a time before the first point or after the last one stays on the nearest point', () => {
    const starts = p.trendBucketStarts('month', { start: local(2026, 12, 1), end: local(2027, 1, 1) });
    assert.equal(p.trendBucketIndex(starts, local(2026, 11, 30).getTime()), 0);
    assert.equal(p.trendBucketIndex(starts, local(2026, 12, 31, 23).getTime()), 30);
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
