// Adapter unit tests against a REAL captured API snapshot. Run: node src/services/__tests__/obs-adapter.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
    buildTask, buildListTask, buildSignals, buildCharts, buildListMeta, flattenSpans, buildSpanTreeFromFlat,
    categorizeLog, inferMetricType, parsePoints, humanizeWorkflowType, workflowAutomated, sumListTokens,
} from '../obs-adapter.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(path.join(here, '..', '__fixtures__', 'obs-api-sample.json'), 'utf-8'));

let failed = 0;
function check(name, cond, detail = '') {
    if (cond) console.log('PASS  ' + name);
    else { failed += 1; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- primitives ---------- */
check('parsePoints: [ts,"1.5"] -> {ts,value}, drops junk', eq(parsePoints([[1, '1.5'], [2, 'NaN'], [3], 'x']), [{ ts: 1, value: 1.5 }, { ts: 2, value: NaN }].filter((p) => Number.isFinite(p.value))));
check('inferMetricType: _bucket -> histogram', inferMetricType('x_duration_bucket') === 'histogram');
check('inferMetricType: _sum -> histogram', inferMetricType('x_duration_sum') === 'histogram');
check('inferMetricType: _count -> counter', inferMetricType('x_rounds_count') === 'counter');
check('inferMetricType: _total -> counter', inferMetricType('x_count_total') === 'counter');
check('inferMetricType: plain -> gauge', inferMetricType('x_temperature') === 'gauge');
check('categorizeLog: event message -> message', categorizeLog('message') === 'message');
check('categorizeLog: event workflow/step -> workflow', categorizeLog('workflow') === 'workflow' && categorizeLog('step') === 'workflow');
check('categorizeLog: event agent.lcm/substep -> agent', categorizeLog('agent.lcm') === 'agent' && categorizeLog('substep') === 'agent');
check('categorizeLog: 模拟器事件 agent.task/demo.task -> native', categorizeLog('agent.task') === 'native' && categorizeLog('demo.task') === 'native');
check('categorizeLog: 无事件名 -> native', categorizeLog('') === 'native' && categorizeLog(null) === 'native' && categorizeLog(undefined) === 'native');
check('categorizeLog: 未知名（如 http.request）-> native', categorizeLog('http.request') === 'native');
check('humanizeWorkflowType: WAIMO package -> zh (WAIMO)', humanizeWorkflowType('IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_WAIMO_Package') === '企业专线投诉处理（WAIMO）');
check('humanizeWorkflowType: Transport package -> zh (Transport), longest key wins', humanizeWorkflowType('IG1504D_AN_L4_Enterprise_Private_Line_Complaint_Handling_Transport_Package') === '企业专线投诉处理（传输）');

/* ---------- workflow.automated: taken from workflow spans, list/detail APIs do not return it ---------- */
const AUTO_KEY = 'gen_ai.agent.a2at.workflow.automated';
const autoSpan = (name, v) => ({ operationName: name, tags: { [AUTO_KEY]: v } });
const linkedFixture = flattenSpans([{resource:{attributes:[]},scopeSpans:[{spans:[
    {spanId:'server',traceId:'root',name:'SendStreamingMessage',kind:2,startTimeUnixNano:'1',endTimeUnixNano:'2'},
    {spanId:'event',traceId:'other',name:'SendStreamingMessage-event',kind:2,startTimeUnixNano:'3',endTimeUnixNano:'4',relatedTo:{type:'span_link',traceId:'root',spanId:'server'}}
]}]}]);
const linkedRoot = buildSpanTreeFromFlat(linkedFixture, 1);
check('linked stream retains trace and link identity without inventing a parent', linkedFixture[1].traceID === 'other' && linkedFixture[1].relatedTo.spanId === 'server' && linkedFixture[1].parentSpanID === '__root__' && linkedRoot.children.includes(linkedFixture[1]));
check('workflowAutomated: all true -> true', workflowAutomated([autoSpan('workflow', true), autoSpan('a2at.workflow', true)]) === true);
check('workflowAutomated: any false -> false', workflowAutomated([autoSpan('workflow', true), autoSpan('workflow', false)]) === false);
check('workflowAutomated: only workflow-level flag counts, step-level flag ignored -> undefined', workflowAutomated([{ operationName: 'workflow', tags: {} }, { operationName: 'step.x', tags: { 'gen_ai.agent.a2at.workflow.step.automated': false } }]) === undefined);

const autoTrace = { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc-a' } }] }, scopeSpans: [{ scope: { name: 'x' }, spans: [
    { spanId: 'a1', name: 'workflow', kind: 1, startTimeUnixNano: '1000000000', endTimeUnixNano: '5000000000', attributes: [{ key: 'gen_ai.agent.a2at.workflow.automated', value: { boolValue: true } }] },
    { spanId: 'a2', parentSpanId: 'a1', name: 'step.受理', kind: 1, startTimeUnixNano: '1000000000', endTimeUnixNano: '2000000000', attributes: [{ key: 'gen_ai.agent.a2at.workflow.step.automated', value: { boolValue: false } }] },
] }] }] };
const autoTask = buildTask({ runId: 'r1', workflowId: 'w1', workflowType: 'T', status: 'success', startedAt: new Date(0).toISOString(), psop: { steps: [{ name: '受理', subtasks: [{ agent: 'A' }] }, { name: '无Span步骤', subtasks: [{ agent: 'A' }] }] } }, autoTrace, {}, {});
check('buildTask: task.automated read from the workflow span', autoTask.automated === true, String(autoTask.automated));
check('buildTask: step.automated read from the step span matching the PSOP step', autoTask.steps[0].automated === false, String(autoTask.steps[0].automated));
check('buildTask: step without a matching span -> automated undefined', autoTask.steps[1].automated === undefined, String(autoTask.steps[1].automated));

/* ---------- list item: stepCount / steps come from the list API ---------- */
const listedWithSteps = buildListTask({ runId: 'r9', workflowId: 'w9', workflowType: 'T', status: 'success', stepCount: 6, steps: [{ name: 'a' }, { name: 'b' }] });
check('buildListTask: stepCount and steps passed through from the list API', listedWithSteps.stepCount === 6 && listedWithSteps.steps.length === 2);
const listedWithoutSteps = buildListTask({ runId: 'r8', workflowId: 'w8', workflowType: 'T', status: 'success' });
check('buildListTask: no step data -> stepCount undefined', listedWithoutSteps.stepCount === undefined);

/* ---------- list item: automated and tokenTotal from the list API ---------- */
const listTokens = { client: { input: 30471, output: 448 }, server: { input: 39490, output: 488 }, scope: 'observed_trace_spans', partial: true };
const listedFull = buildListTask({ runId: 'r7', workflowId: 'w7', workflowType: 'T', status: 'success', automated: true, tokens: listTokens });
check('buildListTask: automated passed through from the list API', listedFull.automated === true);
check('buildListTask: tokenTotal sums both sides of the A2A calls, the sending and the receiving side', listedFull.tokenTotal === 70897, String(listedFull.tokenTotal));
check('sumListTokens: non-numeric members are ignored, both sides are summed', sumListTokens({ client: { input: 10 }, server: { output: 2.5 }, partial: true }) === 12.5);
check('sumListTokens: no numeric data on either side -> undefined', sumListTokens({ client: {}, server: {}, scope: 'x' }) === undefined && sumListTokens({ client: { input: 'many' }, server: {} }) === undefined && sumListTokens(undefined) === undefined);
check('sumListTokens: the sending side alone is enough', sumListTokens({ client: { input: 10 }, server: {} }) === 10);
check('buildListTask: automated null in API -> undefined (shown as not reported)', buildListTask({ runId: 'r6', automated: null }).automated === undefined);
check('buildListTask: runId is kept and tells the runs of one workflow apart, so it can key the rows of the execution list',
    buildListTask({ runId: 'r10', workflowId: 'w' }).runId === 'r10' && buildListTask({ runId: 'r11', workflowId: 'w' }).taskId === 'w');

/* ---------- trace: hierarchy derived WITHOUT parentSpanId (two-level nesting) ---------- */
const spans = flattenSpans(fx.trace.resourceSpans);
const linkedSpan = flattenSpans([{ scopeSpans: [{ spans: [{ spanId: 'event', traceId: 'trace', parentSpanId: 'stream', links: [{ traceId: 'trace', spanId: 'substep' }], startTimeUnixNano: '1', endTimeUnixNano: '2' }] }] }])[0];
check('flattenSpans: preserves links and parent independently', linkedSpan.parentSpanId === 'stream' && linkedSpan.links[0].spanId === 'substep');
check('flattenSpans: all spans flattened', spans.length === fx.detail.spanCount, `${spans.length} vs ${fx.detail.spanCount}`);
check('flattenSpans: no parentSpanId in source, derived later', spans.every((s) => s.parentSpanID === undefined));
check('flattenSpans: sorted by start time', spans.every((s, i) => i === 0 || s.startNs >= spans[i - 1].startNs));
const KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];
check('flattenSpans: numeric kind -> name', spans.every((s) => KINDS.includes(s.kind)), JSON.stringify([...new Set(spans.map((s) => s.kind))]));
check('flattenSpans: attributes decoded to plain object', spans.every((s) => typeof s.tags === 'object' && !Array.isArray(s.tags)));

// 路径一：真实 parentSpanId（fixture 自带 32/33）——权威父子关系
const root = buildSpanTreeFromFlat(spans, spans[0].startNs);
check('tree(real): root holds a single workflow root', root.children.length === 1 && root.children[0].operationName === 'a2at.workflow', JSON.stringify(root.children.map((c) => c.operationName)));
const wfRootsReal = spans.filter((s) => s.operationName === 'a2at.workflow');
check('tree(real): 3 workflow spans all parented', wfRootsReal.every((s) => s.parentSpanID), JSON.stringify(wfRootsReal.map((s) => s.parentSpanID)));
const childLinksReal = spans.map((s) => (s.children || []).length).reduce((a, b) => a + b, 0);
check('tree(real): child links consistent (each span parented exactly once)', childLinksReal === spans.length - 1, `${childLinksReal} vs ${spans.length - 1}`);

// 路径二：启发式兜底（剥离 parentSpanId，由名称/时间推断；mock 时代语义回归）
const spansHeur = spans.map((s) => {
    const c = { ...s };
    delete c.parentSpanId;
    delete c.parentSpanID;
    delete c.children;
    delete c._isWorkflowRoot;
    delete c._step;
    return c;
});
buildSpanTreeFromFlat(spansHeur, spansHeur[0].startNs);
const wfRoots = spansHeur.filter((s) => s._isWorkflowRoot);
check('tree(heuristic): 3 workflow spans = outer orchestration + inner PSOP (same service) + delegated transport', wfRoots.length === 3, `${wfRoots.length}`);
const byService = {};
for (const w of wfRoots) (byService[w.service] = byService[w.service] || []).push(w);
check('tree(heuristic): complaint-waimo has 2 nested workflows, transport has 1', (byService['complaint-waimo'] || []).length === 2 && (byService['complaint-transport'] || []).length === 1, JSON.stringify(Object.fromEntries(Object.entries(byService).map(([k, v]) => [k, v.length]))));
const outer = byService['complaint-waimo'].sort((a, b) => (b.endNs - b.startNs) - (a.endNs - a.startNs))[0];
const inner = byService['complaint-waimo'].find((w) => w !== outer);
const delegated = byService['complaint-transport'][0];
check('tree(heuristic): outer orchestration is the trace root child', outer.parentSpanID === '__root__');
check('tree(heuristic): outer status=running, inner status=completed (distinct workflow.id)', outer.tags['gen_ai.agent.a2at.workflow.status'] === 'running' && inner.tags['gen_ai.agent.a2at.workflow.status'] === 'completed' && outer._workflowId !== inner._workflowId);
check('tree(heuristic): inner PSOP workflow nested INSIDE outer (time-contained)', inner.parentSpanID === outer.spanID);
const mainSteps = inner.children.filter((c) => /^a2at\.step\./.test(c.operationName));
check('tree(heuristic): inner PSOP workflow directly holds exactly the PSOP steps', mainSteps.length === fx.detail.psop.steps.length, `${mainSteps.length} vs ${fx.detail.psop.steps.length}`);
const delegating = spansHeur.find((s) => s.spanID === delegated.parentSpanID);
check('tree(heuristic): delegated transport workflow is nested under a MAIN step', !!delegating && delegating.service === 'complaint-waimo' && /^a2at\.step\./.test(delegating.operationName), 'parent=' + JSON.stringify(delegating && delegating.operationName));
check('tree(heuristic): delegation happens at step5 (PSOP step owned by Transport agent)', delegating?._step === 'step5' && fx.detail.psop.steps[4].subtasks[0].agent === 'Transport Complaint Agent', `${delegating?._step} / ${fx.detail.psop.steps[4].subtasks[0].agent}`);
check('tree(heuristic): step5 time range fully contains the delegated workflow', delegating.startNs <= delegated.startNs && delegating.endNs >= delegated.endNs);
const delegatedSteps = delegated.children.filter((c) => /^a2at\.step\./.test(c.operationName));
check('tree(heuristic): delegated workflow holds its own steps (separate numbering)', delegatedSteps.length > 0 && delegatedSteps.every((s) => s.service === 'complaint-transport'), `${delegatedSteps.length}`);
check('tree(heuristic): every span has a parent (no orphans)', spansHeur.every((s) => s.parentSpanID));
check('tree(heuristic): every SendMessage is under a step', spansHeur.filter((s) => s.operationName === 'SendMessage').every((s) => /^a2at\.step\./.test(spansHeur.find((p) => p.spanID === s.parentSpanID)?.operationName || '')));
const childCounts = spansHeur.map((s) => (s.children || []).length).reduce((a, b) => a + b, 0);
check('tree(heuristic): child links consistent with parent links (each span parented exactly once)', childCounts === spansHeur.length - 1, `${childCounts} vs ${spansHeur.length - 1}`);
check('tree(heuristic): acyclic (no span is its own ancestor)', spansHeur.every((s) => !isAncestor(spansHeur, s, s)));
function isAncestor(spanList, node, target) { let p = node; while (p) { const pp = spanList.find((x) => x.spanID === p.parentSpanID); if (pp && pp.spanID === target.spanID && target.spanID !== node.spanID) return true; if (!pp || pp.spanID === '__root__') return false; p = pp; } return false; }

/* ---------- task assembly ---------- */
const task = buildTask(fx.detail, fx.trace, fx.logs, fx.metrics);
check('task: identity mapped', task.runId === fx.runId && !!task.trace.traceID && task.trace.traceID.length === 32);
check('task: status success -> ok', task.status === 'ok');
check('task: startedAt passthrough', task.startedAt === fx.detail.startedAt);
check('task: agents from PSOP, ordered, unique', task.agents.length >= 2 && new Set(task.agents).size === task.agents.length, JSON.stringify(task.agents));
check('task: steps built from PSOP with status completed', task.steps.length === 6 && task.steps.every((s) => s.status === 'completed'), JSON.stringify(task.steps.map((s) => [s.name, s.status])));
check('task: step durations positive', task.steps.every((s) => s.durationMs > 0), JSON.stringify(task.steps.map((s) => s.durationMs)));
check('task: spans have startOffsetMs relative to first span', task.trace.spans[0].startOffsetMs === 0 && task.trace.spans.every((s) => s.startOffsetMs >= 0));
check('task: logs categorized, all carry spanID', task.logs.length === fx.logs.total && task.logs.every((l) => l.spanID), `${task.logs.length} vs ${fx.logs.total}`);
const cats = {};
for (const l of task.logs) cats[l.category] = (cats[l.category] || 0) + 1;
// fixture 全部为模拟器任务日志（MockAgent completed，事件名 agent.task）→ 原生日志
check('task: log categories derived (simulator logs -> native)', (cats.native || 0) === fx.logs.total, JSON.stringify(cats));
check('task: log severity from severityNumber 9 -> INFO', task.logs.every((l) => l.severity === 'INFO'));
check('task: log body extracted from stringValue', task.logs.every((l) => typeof l.body === 'string' && l.body.length > 0));
check('task: sourceStatus captured', task._sourceStatus.trace === 'ready' && task._sourceStatus.log === 'ready' && task._sourceStatus.metric === 'ready');
check('task: partial flags captured', task._partial.trace === false && task._partial.metric === false);

/* ---------- metrics ---------- */
const sigs = buildSignals(fx.metrics.signals);
check('signals: built for every input signal', sigs.length === fx.metrics.signals.length);
check('signals: each has samples with attributes', sigs.every((s) => s.samples.length > 0 && s.samples.every((x) => x.attributes && typeof x.value === 'number')));
check('signals: __name__ stripped from attributes', sigs.every((s) => s.samples.every((x) => !('__name__' in x.attributes))));
check('signals: histogram type inferred for _bucket', sigs.filter((s) => /_bucket$/.test(s.metric)).every((s) => s.type === 'histogram'));
const charts = buildCharts(fx.metrics.signals);
check('charts: histograms keyed by base name', Object.keys(charts.histograms).length > 0 && Object.keys(charts.histograms).every((k) => !/_bucket$/.test(k)), JSON.stringify(Object.keys(charts.histograms)));
check('charts: histogram le sorted ascending ending +Inf', Object.values(charts.histograms).every((h) => h[h.length - 1].le === '+Inf'));
check('charts: lines keyed by base name', Object.keys(charts.lines).length > 0, JSON.stringify(Object.keys(charts.lines)));
check('charts: points parsed to numbers', Object.values(charts.lines).flat().every((s) => s.points.every((p) => Number.isFinite(p.ts) && Number.isFinite(p.value))));

/* ---------- list meta ---------- */
const meta = buildListMeta(fx.list);
check('listMeta: aggregates mapped', meta.total === fx.list.aggregates.total && meta.success === fx.list.aggregates.success);
check('listMeta: facets mapped', meta.workflowTypes.length === fx.list.facets.workflowTypes.length);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
