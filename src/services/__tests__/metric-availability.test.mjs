import assert from 'node:assert/strict';
import { buildCharts } from '../obs-adapter.js';
import { resolveMetricCharts, toHistogram, toLineChart, isHistogramMetric } from '../metric-map.js';

const signals = [
    { metric: 'gen_ai_agent_a2at_task_count_total', series: [{ metric: {}, values: [[1, '2']] }] },
    { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [] },
    { metric: 'gen_ai_agent_a2a_streaming_duration_seconds_bucket', series: [] },
];
const charts = buildCharts(signals);
assert.equal(resolveMetricCharts('gen_ai.agent.a2at.task.count', charts).status, 'ok');
assert.equal(resolveMetricCharts('gen_ai.client.inference.usage.input_tokens', charts).status, 'empty');
assert.equal(resolveMetricCharts('gen_ai.agent.a2a.streaming.duration', charts).status, 'empty');
assert.equal(resolveMetricCharts('gen_ai.agent.a2at.authorization.execute.count', charts).status, 'unsupported');
assert.equal(resolveMetricCharts('gen_ai.agent.a2at.authorization.count', buildCharts([
    { metric: 'gen_ai_agent_a2at_authorization_count_total', series: [{ metric: { gen_ai_agent_a2at_authorization_stage: 'preauthorize' }, values: [[1, '1']] }] },
])).status, 'ok');
assert.equal(isHistogramMetric('gen_ai.agent.a2at.authorization.duration'), true);
assert.equal(resolveMetricCharts('gen_ai.agent.a2at.task.count', buildCharts(null)).status, 'unavailable');

/* ---------- toHistogram / toLineChart / isHistogramMetric（图表形状转换） ---------- */

// toHistogram：多条序列同 le 聚合求和（按 task.type 拆分时同一 le 会有多条），再相邻相减得区间计数
{
    const { label, unit, buckets } = toHistogram('task_duration', [
        { le: '0.1', points: [{ value: 2 }] },
        { le: '0.1', points: [{ value: 3 }] },
        { le: '+Inf', points: [{ value: 10 }] },
    ], 'ms');
    assert.equal(label, 'task_duration');
    assert.equal(unit, 'ms');
    assert.deepEqual(buckets, [
        { le: '0.1', count: 5, inf: false },
        { le: '+Inf', count: 5, inf: true },
    ]);
}

// toHistogram：le 按数值序而非字符串序（字符串序会排成 '10' < '9'）
{
    const { buckets } = toHistogram('b', [
        { le: '10', points: [{ value: 1 }] },
        { le: '9', points: [{ value: 1 }] },
        { le: '+Inf', points: [{ value: 3 }] },
    ]);
    assert.deepEqual(buckets.map((x) => x.le), ['9', '10', '+Inf']);
    assert.deepEqual(buckets.map((x) => x.count), [1, 0, 2]);
}

// toHistogram：累计值回退（多序列求和后后桶小于前桶）clamp 到 0；le 缺省按 +Inf；空 points 按 0；入参空 → 空桶
{
    const { buckets } = toHistogram('b', [
        { le: '0.5', points: [] },                // 空 points → 0
        { le: '1', points: [{ value: 5 }] },
        { le: '2', points: [{ value: 3 }] },     // 3 - 5 < 0 → 0
        { points: [{ value: 9 }] },              // le 未给 → '+Inf'
    ]);
    assert.deepEqual(buckets, [
        { le: '0.5', count: 0, inf: false },
        { le: '1', count: 5, inf: false },
        { le: '2', count: 0, inf: false },
        { le: '+Inf', count: 6, inf: true },
    ]);
    assert.equal(toHistogram('x', null, 's').buckets.length, 0);
}

// toLineChart：points {ts,value} → {t(ms),v}；空序列被过滤；空/null label 不进序列名
{
    const chart = toLineChart('base', [
        { labels: { a: 'x', b: '', c: null }, points: [{ ts: 1, value: 5 }] },
        { labels: {}, points: [] },
    ], 'ms');
    assert.equal(chart.label, 'base');
    assert.equal(chart.unit, 'ms');
    assert.equal(chart.series.length, 1);
    assert.equal(chart.series[0].name, 'base{a="x"}');
    assert.deepEqual(chart.series[0].points, [{ t: 1000, v: 5 }]);
}

// toLineChart：无 label 序列名 = 指标名；颜色 8 色循环（第 9 条回到第 1 条的颜色）
{
    const series = Array.from({ length: 9 }, (_, i) => ({ labels: { i: String(i) }, points: [{ ts: 1, value: i }] }));
    const { series: out } = toLineChart('m', series);
    assert.equal(out.length, 9);
    assert.equal(out[0].name, 'm{i="0"}');
    assert.equal(out[8].color, out[0].color);
}

// isHistogramMetric：*_duration_* 为直方图型，count/token/目录外不是
assert.equal(isHistogramMetric('gen_ai.agent.a2at.task.duration'), true);
assert.equal(isHistogramMetric('gen_ai.agent.a2a.streaming.duration'), true);
assert.equal(isHistogramMetric('gen_ai.agent.a2at.task.count'), false);
assert.equal(isHistogramMetric('gen_ai.client.inference.usage.input_tokens'), false);
assert.equal(isHistogramMetric('not.in.catalog'), false);

console.log('Metric availability checks passed');
