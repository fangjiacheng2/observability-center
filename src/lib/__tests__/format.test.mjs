// Unit tests for lib/format.js：时间/数值格式化的分档边界最容易错（fmtMs 的小数位、fmtAgo 的分档、agentStats 的聚合）。
// Run: node src/lib/__tests__/format.test.mjs
import assert from 'node:assert/strict';

const fmt = await import('../format.js');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 160)); }
}

// fmtTime/fmtClockMs 输出走本地时区，用「本地分量构造 → toISOString 往返」保证任何时区下断言一致
const local = new Date(2026, 11, 8, 9, 5, 3, 7); // 2026-12-08 09:05:03.007 本地时间

await check('fmtTime: ISO 字符串 → MM-DD HH:mm:ss', () => {
    assert.equal(fmt.fmtTime(local.toISOString()), '12-08 09:05:03');
});

await check('fmtTime: 非法输入原样返回', () => {
    assert.equal(fmt.fmtTime('not-a-date'), 'not-a-date');
});

await check('fmtClockMs: 默认 HH:mm:ss.mmm；full=true 带日期', () => {
    assert.equal(fmt.fmtClockMs(local.getTime()), '09:05:03.007');
    assert.equal(fmt.fmtClockMs(local.getTime(), true), '2026-12-08 09:05:03.007');
});

await check('fmtClockMs: NaN → 占位符', () => {
    assert.equal(fmt.fmtClockMs(NaN), '—');
});

await check('fmtMs: 值缺失 → 占位符；毫秒取整直读', () => {
    assert.equal(fmt.fmtMs(null), '—');
    assert.equal(fmt.fmtMs(123.4), '123 ms');
    assert.equal(fmt.fmtMs(999), '999 ms');
});

await check('fmtMs: [1s,10s) 一位小数；>=10s 两位小数', () => {
    assert.equal(fmt.fmtMs(1000), '1.0 s');
    assert.equal(fmt.fmtMs(1500), '1.5 s');
    assert.equal(fmt.fmtMs(9999), '10.0 s');
    assert.equal(fmt.fmtMs(10000), '10.00 s');
});

await check('fmtValue: 按 unit 分派', () => {
    assert.equal(fmt.fmtValue('ms', 1500), '1.5 s');
    assert.equal(fmt.fmtValue('s', 1.256), '1.256 s');
    assert.equal(fmt.fmtValue('token', 3200), '3200 token');
    assert.equal(fmt.fmtValue('{round}', 7), '7 轮');
    assert.equal(fmt.fmtValue(null, 42), '42');
});

await check('fmtValue: 值缺失 → 占位符', () => {
    assert.equal(fmt.fmtValue('ms', null), '—');
});

await check('fmtChartNum: 缺值 → 空串（坐标轴不留 "—"）', () => {
    assert.equal(fmt.fmtChartNum(null, 'ms'), '');
    assert.equal(fmt.fmtChartNum(null, null), '');
});

await check('fmtChartNum: token 千位缩写；普通数按量级取整/缩写', () => {
    assert.equal(fmt.fmtChartNum(1500, 'token'), '1.5k');
    assert.equal(fmt.fmtChartNum(999, 'token'), '999');
    assert.equal(fmt.fmtChartNum(1500, 'ms'), '1.5 s');
    assert.equal(fmt.fmtChartNum(1.5, 's'), '1.50s');
    assert.equal(fmt.fmtChartNum(15000, null), '15.0k');
    assert.equal(fmt.fmtChartNum(42.6, null), '43');
});

await check('niceMax: 1/2/5×10^n 档位，下限 2', () => {
    assert.equal(fmt.niceMax(0), 2);
    assert.equal(fmt.niceMax(2), 2);
    assert.equal(fmt.niceMax(3), 5);
    assert.equal(fmt.niceMax(5), 5);
    assert.equal(fmt.niceMax(7), 10);
    assert.equal(fmt.niceMax(50), 50);
    assert.equal(fmt.niceMax(51), 100);
    assert.equal(fmt.niceMax(120), 200);
});

await check('unitLabel: {round}/{token} 占位符映射，其余原样，空串留空', () => {
    assert.equal(fmt.unitLabel('{round}'), '轮');
    assert.equal(fmt.unitLabel('{round}', (k) => `<${k}>`), '<rs.mv.unitRound>');
    assert.equal(fmt.unitLabel('{token}'), 'token');
    assert.equal(fmt.unitLabel('ms'), 'ms');
    assert.equal(fmt.unitLabel(''), '');
    assert.equal(fmt.unitLabel(undefined), '');
});

await check('fmtAgo: 分档边界（冻结 Date.now）', () => {
    const realNow = Date.now;
    Date.now = () => 1_000_000_000_000;
    try {
        const ago = (ms) => fmt.fmtAgo(new Date(1_000_000_000_000 - ms).toISOString());
        assert.equal(ago(59_999), '刚刚');
        assert.equal(ago(60_000), '1 分钟前');
        assert.equal(ago(5 * 60_000), '5 分钟前');
        assert.equal(ago(3_600_000), '1 小时前');
        assert.equal(ago(23 * 3_600_000), '23 小时前');
        assert.equal(ago(86_400_000), '1 天前');
        assert.equal(ago(3 * 86_400_000), '3 天前');
    } finally { Date.now = realNow; }
});

await check('fmtAgo: 非法输入 → 空串', () => {
    assert.equal(fmt.fmtAgo('garbage'), '');
});

await check('shortAttrKey: a2at 前缀剥掉，a2a 前缀保留缩写', () => {
    assert.equal(fmt.shortAttrKey('gen_ai.agent.a2at.workflow.duration'), 'workflow.duration');
    assert.equal(fmt.shortAttrKey('gen_ai.agent.a2a.protocol'), 'a2a.protocol');
    assert.equal(fmt.shortAttrKey('other.key'), 'other.key');
});

await check('agentStats: 按 service 聚合 spans/messages/errors/时间窗，totalMs 降序', () => {
    const task = { trace: { spans: [
        { service: 'A', kind: 'SERVER', status: 'ok', startOffsetMs: 0, durationMs: 100 },
        { service: 'A', kind: 'INTERNAL', status: 'error', startOffsetMs: 50, durationMs: 50 },
        { service: 'B', kind: 'SERVER', status: 'ok', startOffsetMs: 10, durationMs: 700 },
    ] } };
    const rows = fmt.agentStats(task);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.service), ['B', 'A']);
    const [b, a] = rows;
    assert.equal(b.spans, 1);
    assert.equal(b.messages, 1); // SERVER 计入 messages
    assert.equal(b.totalMs, 700);
    assert.equal(b.first, 10);
    assert.equal(b.last, 710); // startOffsetMs + durationMs
    assert.equal(b.avgMs, 700);
    const a2 = a;
    assert.equal(a2.spans, 2);
    assert.equal(a2.messages, 1); // INTERNAL 不计
    assert.equal(a2.errors, 1);
    assert.equal(a2.first, 0);
    assert.equal(a2.last, 100); // max(0+100, 50+50)
    assert.equal(a2.avgMs, 75); // round(150/2)
    assert.equal(a2.share + b.share, 100); // 18% + 82%
});

await check('agentStats: 无 trace / 空 spans → 空数组', () => {
    assert.deepEqual(fmt.agentStats({}), []);
    assert.deepEqual(fmt.agentStats({ trace: { spans: [] } }), []);
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
