// Business metrics of one execution, derived from its trace (see 业务指标视图.md).
// Run: node src/services/__tests__/trace-metrics.test.mjs
import { businessMetrics, deriveBusinessMetrics, isCountedA2aSpan, isStreamingEventSpan, spanAgentOf } from '../trace-metrics.js';

let failed = 0;
function check(name, cond, detail = '') {
    if (cond) console.log('PASS  ' + name);
    else { failed += 1; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

const A = 'gen_ai.agent.a2at.';
let seq = 0;
/** span(id, parent, name, kind, attrs, extra) */
function span(id, parent, name, kind, attrs = {}, extra = {}) {
    seq += 1;
    return {
        spanID: id, parentSpanId: parent, operationName: name, kind, service: 'svc', tags: attrs,
        status: 'ok', durationMs: 10, startOffsetMs: seq, startNs: seq, endNs: seq + 10, ...extra,
    };
}

const usage = (i, o) => ({ 'gen_ai.usage.input_tokens': String(i), 'gen_ai.usage.output_tokens': String(o) });
const trace = [
    span('W0', '', 'workflow', 'INTERNAL'),
    // step with a terminal status: its A2A call sits under a substep; the CLIENT side is left out
    span('S1', 'W0', 'step.s1', 'INTERNAL', { [A + 'workflow.step.name']: 's1', [A + 'workflow.step.owner_agent']: 'Agent A', [A + 'workflow.step.status']: 'completed', [A + 'workflow.step.automated']: true }),
    span('U1', 'S1', 'substep.u1', 'INTERNAL', { 'gen_ai.agent.name': 'Agent A', [A + 'substep.name']: 'u1', [A + 'substep.status']: 'failed', [A + 'substep.automated']: true }),
    span('C1', 'U1', 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'task-t', [A + 'task.type']: 'T1', [A + 'task.status']: 'completed', ...usage(100, 10) }),
    span('C1c', 'U1', 'SendMessage', 'CLIENT', { ...usage(7, 1) }),
    // step without a terminal status and with an error among its children
    span('S2', 'W0', 'step.s2', 'INTERNAL', { [A + 'workflow.step.name']: 's2', [A + 'workflow.step.owner_agent']: 'Agent B' }),
    span('C2', 'S2', 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'negotiation-t', [A + 'negotiation.id']: 'n1', [A + 'negotiation.result']: 'in-progress', [A + 'negotiation.round']: '2', ...usage(50, 0) }),
    span('C3', 'S2', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'negotiation-t', [A + 'negotiation.id']: 'n1', [A + 'negotiation.result']: 'in-progress', [A + 'negotiation.round']: '1', ...usage(5, 0) }),
    span('ST', 'S2', 'SendStreamingMessage', 'SERVER', { [A + 'extension.name']: 'task-t', [A + 'task.type']: 'T2', ...usage(20, 2) }),
    span('STc', 'S2', 'SendStreamingMessage', 'CLIENT', { ...usage(999, 99) }),
    span('E1', 'ST', 'SendStreamingMessage-event', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendStreamingMessage', ...usage(500, 50) }),
    span('EN', 'ST', 'SendStreamingMessage-end', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendStreamingMessage' }),
    // the same child spans after a collector normalised their names to the name of the parent call
    span('E2', 'ST', 'SendStreamingMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendStreamingMessage', 'gen_ai.agent.a2a.streaming-event': 'chunk-1', ...usage(700, 70) }),
    span('EN2', 'ST', 'SendStreamingMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendStreamingMessage', ...usage(9, 0) }),
    span('P1', 'S2', 'SendPushNotification', 'CLIENT', { 'gen_ai.agent.name': 'Agent B' }),
    // a push notification whose operation attribute says SendMessage: it is still a client-only operation
    span('P2', 'S3', 'SendPushNotification', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage' }),
    // a delegated workflow: its steps do not count as steps of the root workflow
    span('W1', 'S2', 'workflow', 'INTERNAL'),
    span('S3', 'W1', 'step.s3', 'INTERNAL', { [A + 'workflow.step.owner_agent']: 'Agent C' }),
    span('C4', 'S3', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'notification-t', [A + 'notification.topic']: 'topic-1', [A + 'notification.result']: 'failed', 'gen_ai.agent.name': 'Agent C', ...usage(3, 0) }),
    span('C5', 'S3', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'authorization-t', [A + 'authorization.policy.operation.type']: 'add', [A + 'authorization.stage']: 'preauthorize', ...usage(4, 0) }, { status: 'error' }),
    span('G1', 'S3', 'GetExtendedAgentCard', 'CLIENT', { 'gen_ai.agent.name': 'Agent C' }),
    // a call whose receiving side is nested below the sending side: both belong to the same call
    span('C6c', 'S3', 'SendMessage', 'CLIENT', { [A + 'extension.name']: 'task-t' }),
    span('C6', 'C6c', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'task-t', [A + 'task.type']: 'T3', [A + 'task.status']: 'completed', ...usage(30, 3) }),
];

const m = deriveBusinessMetrics(trace);

check('A2A spans are counted on the SERVER side only; client-only operations on the CLIENT side',
    isCountedA2aSpan(trace.find((s) => s.spanID === 'C1')) && !isCountedA2aSpan(trace.find((s) => s.spanID === 'C1c')) && isCountedA2aSpan(trace.find((s) => s.spanID === 'P1')));
check('protocol calls exclude the -event / -end child spans and the CLIENT side', m.calls.length === 10, m.calls.map((s) => s.spanID).join(','));
const bySpanId = Object.fromEntries(trace.map((s) => [s.spanID, s]));
check('a child span is not a call even when its name was normalised to the name of the parent call',
    !isCountedA2aSpan(bySpanId.E2, bySpanId.ST) && !isCountedA2aSpan(bySpanId.EN2, bySpanId.ST) && isCountedA2aSpan(bySpanId.ST, bySpanId.S2));
check('the receiving side nested below the sending side is still a call of its own', isCountedA2aSpan(bySpanId.C6, bySpanId.C6c) && !isCountedA2aSpan(bySpanId.C6c, bySpanId.S3));
check('the usage of such child spans is not added to the step or to the run; the usage of the sending side is', m.steps[1].tokens.input === 1111 && m.steps[1].tokens.output === 104, JSON.stringify(m.steps[1].tokens));
check('streaming events are recognised by their name or by the streaming event attribute', isStreamingEventSpan(bySpanId.E1) && isStreamingEventSpan(bySpanId.E2) && !isStreamingEventSpan(bySpanId.EN) && !isStreamingEventSpan(bySpanId.EN2));
check('steps are the step spans under the root workflow', m.steps.map((s) => s.name).join(',') === 's1,s2');
check('step status: terminal attribute is read first', m.steps[0].status === 'completed' && m.steps[0].automated === true);
check('step status without a terminal attribute falls back to the span status of its children', m.steps[1].status === 'error' && m.steps[1].automated === undefined);
check('step tokens cover both sides of the A2A calls below the step', m.steps[0].tokens.input === 107 && m.steps[0].tokens.output === 11, JSON.stringify(m.steps[0].tokens));
check('step tokens leave out child events and include the sending side and the delegated workflow below the step', m.steps[1].tokens.input === 1111 && m.steps[1].tokens.output === 104, JSON.stringify(m.steps[1].tokens));
check('substeps come from the substep spans with their agent, status and tokens', m.substeps.length === 1 && m.substeps[0].agent === 'Agent A' && m.substeps[0].name === 'u1' && m.substeps[0].status === 'error' && m.substeps[0].tokens.input === 107, JSON.stringify(m.substeps));
check('messages are the counted A2A spans that carry an extension', m.messages.length === 7);
const byId = Object.fromEntries(m.messages.map((x) => [x.operation + x.extension + x.inTok, x]));
const msg = (id) => m.messages.find((x) => x.startOffsetMs === trace.find((s) => s.spanID === id).startOffsetMs);
check('task message: terminal attribute says completed', msg('C1').failed === false && msg('C1').type === 'T1');
check('task message without a terminal attribute is failed only when the span is in error', msg('ST').failed === false);
check('negotiation in progress without an error is not a rejection', msg('C2').failed === false && msg('C3').failed === false);
check('notification result is read from the span', msg('C4').failed === true && msg('C4').topic === 'topic-1');
check('authorization without a result attribute falls back to the span status', msg('C5').failed === true && msg('C5').authorizationOperation === 'add');
check('negotiations are de-duplicated by id and the highest round is kept', m.negotiations.length === 1 && m.negotiations[0].rounds === 2 && m.negotiations[0].inTok === 55, JSON.stringify(m.negotiations));
check('messages keep task.object and the terminal value the application wrote, empty when it wrote none', (() => {
    const withObject = span('K9', 'S1', 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'task-t', [A + 'task.type']: 'T9', 'gen_ai.agent.a2at.task.object': 'ticket-42' });
    const r = deriveBusinessMetrics([...trace, withObject]);
    const found = r.messages.find((x) => x.startOffsetMs === withObject.startOffsetMs);
    return msg('C1').result === 'completed' && msg('C1').object === '' && found.object === 'ticket-42' && found.result === ''
        && msg('C2').result === 'in-progress' && msg('C4').result === 'failed' && msg('C5').result === '';
})());
check('a negotiation keeps the result the application wrote and whether its id was reported', m.negotiations[0].reportedResult === 'in-progress' && m.negotiations[0].reported === true);
check('a negotiation that is still in progress is neither a success nor a failure', m.negotiations[0].result === 'in-progress' && m.negotiations[0].failed === false);
for (const result of ['accepted', 'rejected', 'failed']) {
    const terminal = span('N-' + result, 'S2', 'negotiation.result', 'INTERNAL', { [A + 'extension.name']: 'negotiation-t', [A + 'negotiation.id']: 'n1', [A + 'negotiation.result']: result, [A + 'negotiation.total_rounds']: 1 });
    const n = deriveBusinessMetrics([...trace, terminal]).negotiations[0];
    check(`negotiation terminal ${result} overrides the proposal without duplicating usage`, n.result === result && n.failed === (result !== 'accepted') && n.inTok === 55);
}
check('transport failure without a receiver span still creates a failed negotiation', (() => {
    const terminal = span('NF', 'S2', 'negotiation.result', 'INTERNAL', { [A + 'extension.name']: 'negotiation-t', [A + 'negotiation.id']: 'failed-only', [A + 'negotiation.result']: 'failed' });
    return deriveBusinessMetrics([...trace, terminal]).negotiations.some((n) => n.id === 'failed-only' && n.result === 'failed');
})());
const input = m.tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
const output = m.tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);
check('tokens are the usage of both sides of every A2A call', input === 1218 && output === 115, `${input} / ${output}`);
check('participating agents: agent names of substeps and A2A spans plus step owners', m.agents.join(',') === 'Agent A,Agent B,Agent C', m.agents.join(','));
check('owned steps count every step span of the execution by owner, including delegated workflows', m.ownedSteps.length === 3 && m.ownedSteps.find((o) => o.owner === 'Agent C').owned === 1, JSON.stringify(m.ownedSteps));
check('a step is completed by a single agent when no agent but its owner appears below it', m.steps[0].collaboration === 'single' && m.steps[0].agents.join(',') === 'Agent A', JSON.stringify(m.steps[0].agents));
check('a step is completed by several agents when another agent owns a nested step or acts below it', m.steps[1].collaboration === 'multi' && m.steps[1].agents.join(',') === 'Agent B,Agent C', JSON.stringify(m.steps[1].agents));
check('a step carries the number of A2A calls below it and the start and end time of its span', (() => {
    const first = trace.find((s) => s.spanID === 'S1');
    return m.steps[0].calls === 1 && m.steps[1].calls === 9 && m.steps[0].startMs === first.startNs / 1e6 && m.steps[0].endMs === first.endNs / 1e6
        && m.steps[1].startMs < m.steps[1].endMs;
})());
check('a call from the owner itself keeps the step single, a call from another agent makes it multi, a step without any agent is unknown', (() => {
    const call = (id, agent) => span(id, 'S1', 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', 'gen_ai.agent.name': agent });
    const bare = span('S0', 'W0', 'step.s0', 'INTERNAL', { [A + 'workflow.step.name']: 's0' });
    const step = (spans, name) => deriveBusinessMetrics(spans).steps.find((s) => s.name === name);
    const own = step([...trace, call('K1', 'Agent A'), bare], 's1');
    const other = step([...trace, call('K1', 'Agent A'), call('K2', 'Agent Z')], 's1');
    const unknown = step([...trace, bare], 's0');
    return own.collaboration === 'single' && own.agents.join(',') === 'Agent A' && other.collaboration === 'multi' && other.agents.join(',') === 'Agent A,Agent Z'
        && unknown.collaboration === 'unknown' && unknown.agents.length === 0;
})());

check('businessMetrics falls back to the task fields when the trace has no such information', (() => {
    const task = {
        startedAt: '2026-12-07T08:00:00Z',
        steps: [{ name: 'p1', owner: 'o1', status: 'ok', startOffsetMs: 1500, durationMs: 2500 }], substeps: [{ name: 'u', agent: 'o1', status: 'ok' }],
        tokens: [{ agent: 'o1', tokenType: 'input', tokens: 8 }, { agent: 'o1', tokenType: 'output', tokens: 2 }],
        agents: ['o1'], trace: { spans: [span('X', '', 'workflow', 'INTERNAL')] },
    };
    const b = businessMetrics(task);
    return b.steps.length === 1 && b.steps[0].tokens.input === 8 && b.substeps[0].tokens.output === 2 && b.tokens.length === 2 && b.agents[0] === 'o1'
        && b.steps[0].tokensReported === true && b.tokenHolders.length === 2
        && b.steps[0].collaboration === 'single' && b.steps[0].agents[0] === 'o1'
        && b.steps[0].startMs === Date.parse(task.startedAt) + 1500 && b.steps[0].endMs === Date.parse(task.startedAt) + 4000;
})());
check('businessMetrics prefers the trace over the task fields', (() => {
    const task = { steps: [{ name: 'legacy' }], tokens: [{ agent: 'x', tokenType: 'input', tokens: 1 }], trace: { spans: trace } };
    const b = businessMetrics(task);
    return b.steps.length === 2 && b.steps[0].name !== 'legacy' && b.tokens.length === 14 && b.tokenHolders.length === 9;
})());

/* ---------- input shapes and degraded data ---------- */
const sameMetrics = (a, b) => JSON.stringify([a.steps, a.substeps, a.messages, a.tokens, a.agents, a.calls.length])
    === JSON.stringify([b.steps, b.substeps, b.messages, b.tokens, b.agents, b.calls.length]);
const inputTotal = (r) => r.tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);

check('mixed input: spans inside children arrays and spans that only carry a parent id are both linked', (() => {
    const mixed = trace.map((s) => ({ ...s, children: s.spanID === 'S2' ? [trace.find((x) => x.spanID === 'C2')] : undefined }));
    const r = deriveBusinessMetrics(mixed);
    return r.calls.length === 10 && r.steps[1].tokens.input === 1111 && sameMetrics(r, m);
})());
check('tree input: a list that only holds the root, with the rest in children, gives the same metrics', (() => {
    const nodes = new Map(trace.map((s) => [s.spanID, { ...s, parentSpanId: '', children: [] }]));
    const roots = [];
    for (const s of trace) {
        if (nodes.has(s.parentSpanId)) nodes.get(s.parentSpanId).children.push(nodes.get(s.spanID));
        else roots.push(nodes.get(s.spanID));
    }
    return roots.length === 1 && sameMetrics(deriveBusinessMetrics(roots), m);
})());
check('the root marker used by the tree builder is not mistaken for a missing parent', (() => {
    const marked = trace.map((s) => ({ ...s, parentSpanId: s.parentSpanId ? s.parentSpanId : '__root__', children: undefined }));
    const r = deriveBusinessMetrics(marked);
    return r.warnings.length === 0 && r.steps.length === 2 && r.calls.length === 10;
})());
check('a parent id that is not in the trace is reported once, while the span is still counted as a call', (() => {
    const original = console.warn;
    const noted = [];
    console.warn = (text) => noted.push(text);
    try {
        const orphan = span('ORPHAN', 'not-there', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'task-t', ...usage(1, 0) });
        const r = deriveBusinessMetrics([...trace, orphan]);
        const afterFirst = noted.length;
        const again = deriveBusinessMetrics([...trace, orphan]);
        return r.calls.length === 11 && r.warnings.some((w) => w.includes('refer to a parent that is not in the trace'))
            && afterFirst === r.warnings.length && new Set(noted).size === noted.length
            && noted.length === afterFirst && again.warnings.length === r.warnings.length;
    } finally {
        console.warn = original;
    }
})());
check('A2A operations outside the name list are counted by their operation attribute and reported', (() => {
    const extra = span('GT', 'S1', 'GetTask', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'GetTask', ...usage(11, 1) });
    const r = deriveBusinessMetrics([...trace, extra]);
    return r.calls.length === 11 && inputTotal(r) === 1218 + 11 && r.unlistedOperations.length === 1 && r.unlistedOperations[0].operation === 'GetTask'
        && r.warnings.some((w) => w.includes('A2A operations outside the known list'));
})());
check('terminal values outside the known lists count as failures and are reported; running states still fall back to the span status', (() => {
    const blockedStep = span('S9', 'W0', 'step.s9', 'INTERNAL', { [A + 'workflow.step.name']: 's9', [A + 'workflow.step.status']: 'blocked' });
    const blockedTask = span('C9', 'S1', 'SendMessage', 'SERVER', { [A + 'extension.name']: 'task-t', [A + 'task.status']: 'blocked' });
    const r = deriveBusinessMetrics([...trace, blockedStep, blockedTask]);
    const step9 = r.steps.find((s) => s.name === 's9');
    const task9 = r.messages.find((x) => x.startOffsetMs === blockedTask.startOffsetMs);
    return step9.status === 'error' && task9.failed === true && r.unknownStatuses.includes('step: blocked') && r.unknownStatuses.includes('task-t: blocked')
        && r.warnings.some((w) => w.includes('terminal values outside the known lists')) && msg('C2').failed === false;
})());

/* ---------- token: both sides of a call ---------- */
check('a message carries the usage of both sides of its call: the sending side is the CLIENT span it hangs below', (() => {
    const operation = { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'task-t' };
    const sending = span('K1c', 'S1', 'SendMessage', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', ...usage(7, 1) });
    const receiving = span('K1', 'K1c', 'SendMessage', 'SERVER', { ...operation, ...usage(100, 10) });
    const r = deriveBusinessMetrics([...trace, sending, receiving]);
    const message = r.messages.find((x) => x.startOffsetMs === receiving.startOffsetMs);
    return message.inTok === 107 && message.outTok === 11 && message.tokensReported === true && r.tokenHolders.length === 11;
})());
check('a sending side that cannot be matched to the call adds to the run but to no message', msg('C1').inTok === 100 && msg('C2').inTok === 50 && m.tokens.length === 14);
check('a sending side is also matched by time when the trace has no parent link for it', (() => {
    const operation = { 'gen_ai.agent.a2a.operation.name': 'SendMessage' };
    const extra = { [A + 'extension.name']: 'task-t' };
    const sending = { ...span('X', 'S2', 'SendMessage', 'CLIENT', operation), startNs: 1000, endNs: 2000, tags: { ...operation, ...usage(10, 20) } };
    const inside = { ...span('Y1', 'S2', 'SendMessage', 'SERVER', { ...operation, ...extra }), startNs: 1200, endNs: 1800 };
    const across = { ...span('Y2', 'S2', 'SendMessage', 'SERVER', { ...operation, ...extra }), startNs: 1200, endNs: 2500 };
    const r = deriveBusinessMetrics([...trace, sending, inside, across]);
    const message = (s) => r.messages.find((x) => x.startOffsetMs === s.startOffsetMs);
    return message(inside).inTok === 10 && message(inside).outTok === 20 && message(across).inTok === 0 && message(across).tokensReported === false;
})());
check('a call without usage attributes is told apart from one that reports zero', (() => {
    const attributes = { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'task-t' };
    const none = span('N1', 'S2', 'SendMessage', 'SERVER', attributes);
    const zero = span('Z1', 'S2', 'SendMessage', 'SERVER', { ...attributes, ...usage(0, 0) });
    const bareStep = span('S8', 'W0', 'step.s8', 'INTERNAL', { [A + 'workflow.step.name']: 's8' });
    const r = deriveBusinessMetrics([...trace, none, zero, bareStep]);
    const message = (s) => r.messages.find((x) => x.startOffsetMs === s.startOffsetMs);
    return message(none).tokensReported === false && message(zero).tokensReported === true && message(zero).inTok === 0
        && r.steps.find((s) => s.name === 's8').tokensReported === false && m.steps[0].tokensReported === true && m.tokenHolders.length === 9;
})());

/* ---------- requester, responder and the times of the request and the response ---------- */
check('a message names its requester and responder and the times of the request and the response', (() => {
    const operation = { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [A + 'extension.name']: 'task-t' };
    const sending = { ...span('K1c', 'U1', 'SendMessage', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', 'gen_ai.agent.name': 'Agent A' }), startNs: 1e6, endNs: 5e6, service: 'caller-service' };
    const receiving = { ...span('K1', 'K1c', 'SendMessage', 'SERVER', { ...operation, 'gen_ai.agent.name': 'Agent B' }), startNs: 2e6, endNs: 4e6, service: 'receiver-service' };
    const r = deriveBusinessMetrics([...trace, sending, receiving]);
    const message = r.messages.find((x) => x.startOffsetMs === receiving.startOffsetMs);
    return message.requester === 'Agent A' && message.responder === 'Agent B' && message.requestedAt === 1 && message.respondedAt === 5
        && message.durationMs === 4 && message.requesterService === 'caller-service' && message.responderService === 'receiver-service';
})());
check('without a sending span the request and the response times are those of the receiving span, and the requester service is unknown', (() => {
    const receiving = trace.find((s) => s.spanID === 'C2');
    return msg('C2').requester === 'Agent B' && msg('C2').responder === '' && msg('C2').requestedAt === receiving.startNs / 1e6
        && msg('C2').respondedAt === receiving.endNs / 1e6 && msg('C2').durationMs === 10
        && msg('C2').requesterService === '' && msg('C2').responderService === 'svc';
})());
check('a negotiation lists its requesters and responders and spans its messages in time', (() => {
    const first = trace.find((s) => s.spanID === 'C2');
    const last = trace.find((s) => s.spanID === 'C3');
    const negotiation = m.negotiations[0];
    return negotiation.requesters.join(',') === 'Agent B' && negotiation.responders.length === 0
        && negotiation.requesterServices.length === 0 && negotiation.responderServices.join(',') === 'svc'
        && negotiation.requestedAt === first.startNs / 1e6 && negotiation.respondedAt === last.endNs / 1e6;
})());
check('the usage of the sending side belongs to the agent named on the CLIENT span (the caller itself)', (() => {
    const sending = { ...span('K2c', 'U1', 'SendMessage', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', 'gen_ai.agent.name': 'Agent Z', ...usage(5, 5) }) };
    const r = deriveBusinessMetrics([...trace, sending]);
    return r.tokens.filter((tk) => tk.tokens === 5 && tk.agent === 'Agent Z').length === 2
        && r.tokenHolders.filter((holder) => holder.agent === 'Agent Z').length === 1;
})());


/* ---------- usage outside of a protocol span ---------- */
check('notification usage counts both sides of the call, the usage on the substep span and the push once; child spans are left out', (() => {
    const demo = { [A + 'extension.name']: 'notification-t', 'gen_ai.provider.name': 'demo.mock' };
    const rows = [
        span('N-client', '', 'SendMessage', 'CLIENT', { ...demo, ...usage(12, 3) }),
        span('N-server', 'N-client', 'SendMessage', 'SERVER', { ...demo, ...usage(5, 1) }),
        span('N-local', '', 'substep.notify', 'INTERNAL', { ...demo, 'gen_ai.agent.name': 'Agent N', ...usage(7, 2) }),
        span('N-nested', 'N-client', 'SendMessage', 'CLIENT', { ...demo, ...usage(99, 99) }),
        span('N-push', '', 'SendPushNotification', 'CLIENT', { ...demo, ...usage(6, 1) }),
        span('N-event', 'N-server', 'SendMessage-event', 'CLIENT', { ...demo, ...usage(99, 99) }),
    ];
    const r = deriveBusinessMetrics(rows);
    const input = r.tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
    const output = r.tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);
    return r.messages.length === 2 && r.messages[0].inTok === 17 && r.messages[1].inTok === 6
        && r.messages[1].requesterService === 'svc' && r.messages[1].responderService === '' && input === 30 && output === 7
        && r.tokens.some((tk) => tk.agent === 'Agent N' && tk.tokens === 7);
})());
check('authorization usage counts both sides of the call and a sending side that has no receiving span', (() => {
    const tags = { [A + 'extension.name']: 'authorization-t', [A + 'authorization.policy.operation.type']: 'add' };
    const rows = [
        span('A-client', '', 'SendMessage', 'CLIENT', { ...tags, 'gen_ai.provider.name': 'demo.mock', ...usage(12, 3) }),
        span('A-server', 'A-client', 'SendMessage', 'SERVER', { ...tags, ...usage(5, 1) }),
        span('A-nested', 'A-client', 'SendMessage', 'CLIENT', { ...tags, 'gen_ai.provider.name': 'demo.mock', ...usage(99, 99) }),
        span('A-event', 'A-client', 'SendMessage-event', 'CLIENT', { ...tags, 'gen_ai.provider.name': 'demo.mock', ...usage(99, 99) }),
        span('A-other', '', 'SendMessage', 'CLIENT', { ...tags, 'gen_ai.provider.name': 'other', ...usage(99, 99) }),
        span('A-push', '', 'SendPushNotification', 'CLIENT', { ...tags, 'gen_ai.provider.name': 'demo.mock', ...usage(6, 1) }),
    ];
    const r = deriveBusinessMetrics(rows);
    const input = r.tokens.filter((tk) => tk.tokenType === 'input').reduce((a, tk) => a + tk.tokens, 0);
    const output = r.tokens.filter((tk) => tk.tokenType === 'output').reduce((a, tk) => a + tk.tokens, 0);
    return r.messages.length === 2 && r.messages[0].inTok === 17 && r.messages[1].inTok === 6 && input === 122 && output === 104;
})());

/* ---------- protocol calls: every counted call with its details ---------- */
check('protocol calls list every counted call, including those without an extension', (() => {
    const failing = { ...span('PC', 'S2', 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage' }), status: 'error' };
    const r = deriveBusinessMetrics([...trace, failing]);
    return r.protocolCalls.length === r.calls.length && r.protocolCalls.length === 11
        && r.messages.length === r.protocolCalls.filter((call) => call.extension).length
        && r.protocolCalls.slice(0, 10).filter((call) => call.inError).length === 1 && r.protocolCalls[10].inError === true
        && r.protocolCalls[10].extension === '' && r.protocolCalls[10].operation === 'SendMessage' && r.protocolCalls[10].responderService === 'svc';
})());

/* ---------- spanAgentOf: the agent a span belongs to on the page (span tree chips, 属性查看器, 协作智能体 count) ---------- */
// gen_ai.agent.name 即该 span 的业务角色：CLIENT=发起方、SERVER=接收方、substep=执行者
// （SIGNAL_COVERAGE.md「identify A2A callers and receivers」起的语义）。spanAgentOf 只读
// span 自身属性，无父子链依赖；无法确定发起方的 CLIENT span 按 demo 约定省略该属性
const pageRows = [
    span('W', '', 'workflow', 'INTERNAL'),
    span('S1', 'W', 'step.s1', 'INTERNAL', { [A + 'workflow.step.owner_agent']: 'Agent A' }),
    span('U1', 'S1', 'substep.u1', 'INTERNAL', { 'gen_ai.agent.name': 'Agent A' }),
    span('C1c', 'U1', 'SendMessage', 'CLIENT', { 'gen_ai.agent.name': 'Agent A', 'gen_ai.agent.a2a.operation.name': 'SendMessage' }),
    span('C1', 'C1c', 'SendMessage', 'SERVER', { 'gen_ai.agent.name': 'Remote Agent' }),
    span('S2', 'W', 'step.s2', 'INTERNAL', { [A + 'workflow.step.owner_agent']: 'Agent B' }),
    span('U2', 'S2', 'substep.u2', 'INTERNAL', { 'gen_ai.agent.name': 'Agent B' }),
    span('C2c', 'U2', 'SendMessage', 'CLIENT', { 'gen_ai.agent.name': 'Agent B', 'gen_ai.agent.a2a.operation.name': 'SendMessage' }),
    // 无法确定发起方的 CLIENT span 省略该属性：归不到任何 Agent
    span('C3c', 'S2', 'SendMessage', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage' }),
    span('E2', 'C2c', 'SendStreamingMessage-end', 'SERVER'),
];
const agentBySpan = new Map(pageRows.map((s) => [s.spanID, spanAgentOf(s)]));
check('spanAgentOf: the gen_ai.agent.name of a span is its business role (CLIENT=caller, SERVER=receiver)',
    agentBySpan.get('C1c') === 'Agent A' && agentBySpan.get('C2c') === 'Agent B' && agentBySpan.get('C1') === 'Remote Agent');
check('spanAgentOf: a CLIENT span that omits the attribute belongs to no agent', agentBySpan.get('C3c') === '');
check('spanAgentOf: a step belongs to its owner, a substep to the agent on it',
    agentBySpan.get('S1') === 'Agent A' && agentBySpan.get('S2') === 'Agent B' && agentBySpan.get('U1') === 'Agent A');
check('spanAgentOf: spans without agent information belong to no agent', agentBySpan.get('W') === '' && agentBySpan.get('E2') === '');
check('the collaborating agent count of the span tree equals the participating agents of the business metrics', (() => {
    const counted = new Set([...agentBySpan.values()].filter(Boolean));
    const participating = deriveBusinessMetrics(pageRows).agents;
    return counted.size === participating.length && participating.every((a) => counted.has(a));
})());

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
