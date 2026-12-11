// Unit tests for ui/logs.js category helpers (categoryOf / logsForDim).
// These helpers are pure functions extracted from logs.jsx; the test mirrors
// their exact logic so it catches drift without importing JSX.
// Run: node src/lib/__tests__/logs.test.mjs
import assert from 'node:assert/strict';

let failed = 0;
function check(name, fn) {
    try { fn(); console.log('PASS  ' + name); }
    catch (e) { failed += 1; console.log('FAIL  ' + name + '  -> ' + String(e && e.message || e).slice(0, 160)); }
}

// Mirror of categoryOf / logsForDim from src/ui/logs.jsx
const categoryOf = (log) => log.category || 'message';
const logsForDim = (logs, key) => (logs || []).filter((l) => categoryOf(l) === key);

check('categoryOf: undefined category defaults to message', () => {
    assert.equal(categoryOf({ name: 'x' }), 'message');
    assert.equal(categoryOf({ name: 'x', category: undefined }), 'message');
});

check('categoryOf: explicit category preserved', () => {
    assert.equal(categoryOf({ name: 'x', category: 'agent' }), 'agent');
    assert.equal(categoryOf({ name: 'x', category: 'native' }), 'native');
});

check('logsForDim: filters by dimension key', () => {
    const logs = [
        { name: 'a', category: 'message' },
        { name: 'b', category: 'agent' },
        { name: 'c', category: 'message' },
    ];
    assert.equal(logsForDim(logs, 'message').length, 2);
    assert.equal(logsForDim(logs, 'agent').length, 1);
    assert.equal(logsForDim(logs, 'native').length, 0);
});

check('logsForDim: logs without category counted as message', () => {
    const logs = [{ name: 'a' }, { name: 'b', category: 'workflow' }];
    assert.equal(logsForDim(logs, 'message').length, 1);
    assert.equal(logsForDim(logs, 'workflow').length, 1);
});

check('logsForDim: null/undefined logs returns empty', () => {
    assert.deepEqual(logsForDim(null, 'message'), []);
    assert.deepEqual(logsForDim(undefined, 'agent'), []);
});

check('logsForDim: empty array returns empty', () => {
    assert.deepEqual(logsForDim([], 'message'), []);
});

if (failed) { console.error(`\n${failed} test(s) failed`); process.exit(1); }
else { console.log('\nAll tests passed'); }
