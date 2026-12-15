// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Huawei Technologies Co., Ltd. All Rights Reserved.

// Unit tests for sumMetricTokens (src/services/obs-adapter.js).
// Run: node src/services/__tests__/sum-metric-tokens.test.mjs
import assert from 'node:assert/strict';

const { sumMetricTokens } = await import('../obs-adapter.js');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 160)); }
}

await check('sumMetricTokens: sums last value of each _tokens_total series', () => {
    const signals = [
        { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [
            { values: [[0, '100'], [1, '200']] },
            { values: [[0, '50'], [1, '75']] },
        ]},
        { metric: 'gen_ai_client_inference_usage_output_tokens_total', series: [
            { values: [[0, '10'], [1, '30']] },
        ]},
        { metric: 'gen_ai_agent_a2at_workflow_count_total', series: [
            { values: [[0, '999']] },
        ]},
    ];
    assert.equal(sumMetricTokens(signals), 200 + 75 + 30);
});

await check('sumMetricTokens: handles {value} format (non-array points)', () => {
    const signals = [
        { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [
            { values: [{ value: 500 }] },
        ]},
    ];
    assert.equal(sumMetricTokens(signals), 500);
});

await check('sumMetricTokens: empty/undefined signals returns 0', () => {
    assert.equal(sumMetricTokens([]), 0);
    assert.equal(sumMetricTokens(undefined), 0);
    assert.equal(sumMetricTokens(null), 0);
});

await check('sumMetricTokens: series with empty values skipped', () => {
    const signals = [
        { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [
            { values: [] },
            { values: [[0, '100']] },
        ]},
    ];
    assert.equal(sumMetricTokens(signals), 100);
});

await check('sumMetricTokens: non-token metrics ignored', () => {
    const signals = [
        { metric: 'gen_ai_agent_a2at_workflow_duration_milliseconds', series: [
            { values: [[0, '9999']] },
        ]},
        { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [
            { values: [[0, '42']] },
        ]},
    ];
    assert.equal(sumMetricTokens(signals), 42);
});

await check('sumMetricTokens: non-finite values ignored', () => {
    const signals = [
        { metric: 'gen_ai_client_inference_usage_input_tokens_total', series: [
            { values: [[0, 'NaN'], [1, '100']] },
        ]},
    ];
    assert.equal(sumMetricTokens(signals), 100);
});

if (failed) { console.error(`\n${failed} test(s) failed`); process.exit(1); }
else { console.log('\nAll tests passed'); }
