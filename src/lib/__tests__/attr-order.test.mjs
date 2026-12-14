// Unit tests for lib/attr-order.js：属性表排序（ATTR_ORDER 目录序 + 目录外落尾 + 字母序兜底）。
// Run: node src/lib/__tests__/attr-order.test.mjs
import assert from 'node:assert/strict';
import { attrKeyComparator } from '../attr-order.js';
import { ATTR_ORDER } from '../../metric-catalog.generated.js';

let failed = 0;
function check(name, fn) {
    try { fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 160)); }
}

const cmp = attrKeyComparator(ATTR_ORDER);

check('目录内属性按 ATTR_ORDER 相对序（与传入顺序无关）', () => {
    const picked = [ATTR_ORDER[60], ATTR_ORDER[0], ATTR_ORDER[35], ATTR_ORDER[20]];
    assert.deepEqual(picked.sort(cmp), [ATTR_ORDER[0], ATTR_ORDER[20], ATTR_ORDER[35], ATTR_ORDER[60]]);
});

check('目录外属性排在所有目录内属性之后', () => {
    assert.ok(cmp('zzz.custom', ATTR_ORDER[0]) > 0);
    assert.ok(cmp(ATTR_ORDER[ATTR_ORDER.length - 1], 'aaa.custom') < 0);
});

check('目录外属性之间按字母序兜底', () => {
    assert.deepEqual(
        ['zzz.custom', 'aaa.custom', 'mmm.custom'].sort(cmp),
        ['aaa.custom', 'mmm.custom', 'zzz.custom'],
    );
});

check('快照：a2at / a2a / gen_ai / 目录外混排输出稳定顺序', () => {
    const keys = [
        'gen_ai.usage.input_tokens',
        'gen_ai.agent.a2a.task_id',
        'custom.x',
        'gen_ai.agent.a2at.task.type',
        'custom.a',
    ];
    assert.deepEqual(keys.sort(cmp), [
        'gen_ai.agent.a2at.task.type',
        'gen_ai.agent.a2a.task_id',
        'gen_ai.usage.input_tokens',
        'custom.a',
        'custom.x',
    ]);
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
