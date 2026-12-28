// i18n checks: zh/en dictionaries stay in sync and every key referenced in source is defined.
// Run: node src/i18n/__tests__/i18n.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { zh } from '../zh.js';
import { en } from '../en.js';
import { t, taskTypeLabel, agentLabel, workflowTitle, signalTabs, listSeparator, detectLocale } from '../index.js';
import { fmtValue } from '../../lib/format.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '..', '..');

let failed = 0;
function check(name, cond, detail = '') {
    if (cond) console.log('PASS  ' + name);
    else { failed += 1; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

const zhKeys = Object.keys(zh);
const enKeys = Object.keys(en);
const onlyZh = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(en, k));
const onlyEn = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(zh, k));
check('dictionaries have the same number of keys', zhKeys.length === enKeys.length, `${zhKeys.length} vs ${enKeys.length}`);
check('no key only in zh', onlyZh.length === 0, onlyZh.join(', '));
check('no key only in en', onlyEn.length === 0, onlyEn.join(', '));
check('no empty message', zhKeys.every((k) => String(zh[k]).trim() && String(en[k]).trim()));

// a key written twice in one dictionary keeps only its last value, and the parity check above cannot see it
const duplicateKeys = ['zh.js', 'en.js'].flatMap((name) => {
    const keys = [...readFileSync(path.join(here, '..', name), 'utf-8').matchAll(/^\s*'([^']+)'\s*:/gm)].map((m) => m[1]);
    return [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
});
check('no key defined twice in a dictionary', duplicateKeys.length === 0, duplicateKeys.join(', '));

// placeholders such as {n} or {type} must be identical in both languages
const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const mismatched = zhKeys.filter((k) => placeholders(zh[k]) !== placeholders(en[k]));
check('placeholders match between zh and en', mismatched.length === 0, mismatched.join(', '));

// every message key written as a string literal in the internationalized files must exist
const files = [
    'views/task-list.jsx', 'views/business-view.jsx', 'views/task-detail.jsx', 'index.jsx',
    'ui/common.jsx', 'ui/dict.jsx', 'ui/metric.jsx', 'ui/inspector.jsx', 'ui/log-tab.jsx', 'ui/logs.jsx',
    'ui/span-tree.jsx', 'ui/trace.jsx', 'ui/topology.jsx', 'ui/charts.jsx', 'ui/finalized-metric-cards.jsx',
    'ui/metric-views.jsx', 'ui/anomaly-bar.jsx',
    'lib/format.js', 'lib/net-error.js', 'services/prom-query.js', 'services/obs-api.js', 'services/obs-adapter.js',
    'i18n/index.js',
];
const keyPattern = /['"]((?:common|ov|bv|toolbar|taskType|agent|workflowType|rs|dim|logDim|signal|metricGroup|metricDesc)\.[A-Za-z0-9_.\- ]+)['"]/g;
// agent.lcm is a log event name, not a message key
const notKeys = new Set(['agent.lcm']);
const used = new Set();
for (const file of files) {
    const text = readFileSync(path.join(srcRoot, file), 'utf-8');
    for (const m of text.matchAll(keyPattern)) if (!notKeys.has(m[1])) used.add(m[1]);
}
const undefinedKeys = [...used].filter((k) => !Object.prototype.hasOwnProperty.call(zh, k) || !Object.prototype.hasOwnProperty.call(en, k));
check('every key referenced in source is defined in both dictionaries', undefinedKeys.length === 0, undefinedKeys.join(', '));

// no message key stays unused (catches keys left behind after a rename).
// taskType.*, agent.*, metricGroup.* and metricDesc.* are looked up with keys built at runtime, so they are not scanned as literals.
// rs.anomaly.reason.* is built from the CheckResult reason code in anomaly-bar.jsx.
const dynamicPrefixes = ['taskType.', 'agent.', 'metricGroup.', 'metricDesc.', 'rs.anomaly.reason.'];
const unused = zhKeys.filter((k) => !used.has(k) && !dynamicPrefixes.some((p) => k.startsWith(p)));
check('no unused message keys', unused.length === 0, unused.join(', '));

// behaviour. The locale comes from the environment (portal / html lang / browser language),
// so the expectations are taken from the dictionary of the detected locale.
const dict = detectLocale() === 'zh' ? zh : en;
check('t: message of the detected locale', t('common.status.success') === dict['common.status.success']);
check('t: interpolation', t('ov.prevValue', { value: 3 }) === dict['ov.prevValue'].replace('{value}', '3'));
check('t: missing key returns the key itself', t('no.such.key') === 'no.such.key');
check('taskTypeLabel: known type translated, unknown type returned as is', taskTypeLabel('fault-diagnosis') === dict['taskType.fault-diagnosis'] && taskTypeLabel('something-else') === 'something-else');
check('agentLabel: known agent translated, unknown agent returned as is', agentLabel('coordinator-agent') === dict['agent.coordinator-agent'] && agentLabel('Other Agent') === 'Other Agent');
check('workflowTitle: query-service type translated', workflowTitle({ taskType: 'IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_WAIMO_Package', title: 'x' }) === dict['workflowType.Enterprise_Private_Line_Complaint_Handling_WAIMO_Package']);
check('workflowTitle: longest rule wins for the Transport package', workflowTitle({ taskType: 'IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_Transport_Package' }) === dict['workflowType.Enterprise_Private_Line_Complaint_Handling_Transport_Package']);
check('workflowTitle: unregistered type keeps the record title', workflowTitle({ taskType: 'fault-diagnosis', title: '传输网故障诊断协作' }) === '传输网故障诊断协作');
check('workflowTitle: empty type -> untitled', workflowTitle({ taskType: '', title: '' }) === dict['common.untitledWorkflow']);
check('signalTabs: tab order is fixed and labels follow the detected locale',
    JSON.stringify(signalTabs().map((tab) => tab.key)) === JSON.stringify(['metric', 'trace', 'log', 'dict'])
    && signalTabs().every((tab) => tab.label === dict[`signal.tab.${tab.key}`]));
check('listSeparator follows the detected locale', listSeparator() === (detectLocale() === 'zh' ? '、' : ', '));
check('fmtValue: round unit follows the language passed in, other units stay as they are',
    fmtValue('{round}', 3, t) === dict['common.unit.rounds'].replace('{n}', '3')
    && fmtValue('{round}', 1, t) === dict['common.unit.round'].replace('{n}', '1')
    && fmtValue('ms', 1500, t) === '1.5 s');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
