// Collaboration topology layout and the call relations between agents (see ui/topology.jsx).
// Run: node src/services/__tests__/agent-topology.test.mjs
import { deriveAgentTopology, layerGraph } from '../agent-topology.js';
import { deriveBusinessMetrics } from '../trace-metrics.js';

let failed = 0;
function check(name, cond, detail = '') {
    if (cond) console.log('PASS  ' + name);
    else { failed += 1; console.log('FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

const edge = (from, to) => ({ from, to });

check('layers follow the longest path: a node sits below every caller', (() => {
    const { layers } = layerGraph(['a', 'b', 'c', 'd'], [edge('a', 'b'), edge('b', 'c'), edge('a', 'c'), edge('d', 'c')]);
    return JSON.stringify(layers) === JSON.stringify([['a', 'd'], ['b'], ['c']]);
})());
check('a call back to a node still on the path is a back edge: it is drawn but does not take part in the layering', (() => {
    const { layers, backEdges } = layerGraph(['a', 'b', 'c'], [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')]);
    return JSON.stringify(layers) === JSON.stringify([['a'], ['b'], ['c']]) && backEdges.has('c->a');
})());
check('nodes without calls form the first layer', JSON.stringify(layerGraph(['x', 'y'], []).layers) === JSON.stringify([['x', 'y']]));

const A = 'gen_ai.agent.a2at.';
const NAME = 'gen_ai.agent.name';
let seq = 0;
function span(id, parent, name, kind, tags = {}, extra = {}) {
    seq += 1;
    return {
        spanID: id, parentSpanId: parent, operationName: name, kind, service: 'svc', tags,
        status: 'ok', durationMs: 10, startOffsetMs: seq, startNs: seq, endNs: seq + 10, ...extra,
    };
}
const call = (id, parent, receiver, tags = {}, status = 'ok') => span(id, parent, 'SendMessage', 'SERVER', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [NAME]: receiver, ...tags }, { status });
const trace = [
    span('W0', '', 'workflow', 'INTERNAL'),
    span('S1', 'W0', 'step.s1', 'INTERNAL', { [A + 'workflow.step.name']: 's1', [A + 'workflow.step.owner_agent']: 'Agent A' }),
    // the sending side is an ancestor of the receiving side: the caller is read from it
    span('C1c', 'S1', 'SendMessage', 'CLIENT', { 'gen_ai.agent.a2a.operation.name': 'SendMessage', [NAME]: 'Agent A' }),
    call('C1', 'C1c', 'Agent B', { [A + 'extension.name']: 'task-t', 'gen_ai.usage.input_tokens': '30' }),
    // the receiving side hangs directly below the caller's substep
    span('U1', 'S1', 'substep.u1', 'INTERNAL', { [NAME]: 'Agent A', [A + 'substep.name']: 'u1' }),
    call('C2', 'U1', 'Agent C', { [A + 'extension.name']: 'task-t' }, 'error'),
    // a call to a tool that reports the caller's own agent is not an edge between agents
    call('C3', 'U1', 'Agent A'),
    // a push notification has a sending side only
    span('P1', 'S1', 'SendPushNotification', 'CLIENT', { [NAME]: 'Agent A' }),
    // a call below a step span that carries no agent name: the caller is the owner of that step
    span('S2', 'W0', 'step.s2', 'INTERNAL', { [A + 'workflow.step.name']: 's2', [A + 'workflow.step.owner_agent']: 'Agent B' }),
    call('C4', 'S2', 'Agent D', { [A + 'extension.name']: 'negotiation-t' }),
    // the answer goes back to the caller
    span('S3', 'W0', 'step.s3', 'INTERNAL', { [A + 'workflow.step.name']: 's3', [A + 'workflow.step.owner_agent']: 'Agent D' }),
    span('U3', 'S3', 'substep.u3', 'INTERNAL', { [NAME]: 'Agent D', [A + 'substep.name']: 'u3' }),
    call('C5', 'U3', 'Agent B'),
];
const biz = deriveBusinessMetrics(trace);
const topology = deriveAgentTopology(trace, biz.calls, biz.agents);
const edgesOf = (result) => result.edges.map((e) => `${e.from}->${e.to} x${e.count}${e.errors ? ` errors ${e.errors}` : ''}`).sort();
const layersOf = (result) => result.layers.map((column) => column.join(',')).join(' | ');

check('an edge is drawn for every counted call whose caller and receiver are different agents', edgesOf(topology).join('; ') === 'Agent A->Agent B x1; Agent A->Agent C x1 errors 1; Agent B->Agent D x1; Agent D->Agent B x1', edgesOf(topology).join('; '));
check('edges carry the count, the duration, the errors and the extensions of their calls', (() => {
    const first = topology.edges.find((e) => e.to === 'Agent B' && e.from === 'Agent A');
    const fourth = topology.edges.find((e) => e.from === 'Agent B');
    return first.count === 1 && first.totalMs === 10 && first.errors === 0 && [...first.exts].join(',') === 'task-t'
        && [...fourth.exts].join(',') === 'negotiation-t';
})());
check('every agent of the run is a node, also the ones that take part in no edge', biz.agents.every((name) => topology.nodes.includes(name)) && topology.nodes.includes('Agent D'), topology.nodes.join(','));
check('agents are layered from the callers on the left to the receivers on the right, a call back does not move a node',
    layersOf(topology) === 'Agent A | Agent B,Agent C | Agent D', layersOf(topology));
check('the call back to a caller is reported as a back edge', topology.backEdges.has('Agent D->Agent B') === true);
check('spans given as a tree with children arrays give the same topology', (() => {
    const nodes = new Map(trace.map((s) => [s.spanID, { ...s, parentSpanId: '', children: [] }]));
    const roots = [];
    for (const s of trace) {
        if (nodes.has(s.parentSpanId)) nodes.get(s.parentSpanId).children.push(nodes.get(s.spanID));
        else roots.push(nodes.get(s.spanID));
    }
    const tree = deriveAgentTopology(roots, biz.calls, biz.agents);
    return edgesOf(tree).join('; ') === edgesOf(topology).join('; ') && layersOf(tree) === layersOf(topology);
})());
check('a run without calls shows its agents side by side and no edge', (() => {
    const none = deriveAgentTopology([span('W', '', 'workflow', 'INTERNAL')], [], ['x', 'y']);
    return none.edges.length === 0 && layersOf(none) === 'x,y';
})());
check('in a call cycle the agent that sends more calls stays upstream', (() => {
    const block = (step, owner, agent, calls) => [
        span(step, 'W', 'step.' + step, 'INTERNAL', { [A + 'workflow.step.owner_agent']: owner }),
        span('U' + step, step, 'substep.u', 'INTERNAL', { [NAME]: agent, [A + 'substep.name']: 'u' }),
        ...calls.map(([id, receiver]) => call(id, 'U' + step, receiver)),
    ];
    const cycle = [
        span('W', '', 'workflow', 'INTERNAL'),
        ...block('S1', 'Side', 'Side', [['K3', 'West']]),
        ...block('S2', 'Hub', 'Hub', [['K1', 'West'], ['K2', 'East']]),
        ...block('S3', 'West', 'West', [['K4', 'Hub']]),
    ];
    const result = deriveAgentTopology(cycle, deriveBusinessMetrics(cycle).calls, ['Side', 'Hub', 'West', 'East']);
    return layersOf(result) === 'Side,Hub | West,East' && result.backEdges.has('West->Hub') === true, layersOf(result);
})());
check('a parent chain that runs in a circle does not loop forever', (() => {
    const loop = [span('A', 'B', 'step.a', 'INTERNAL', { [A + 'workflow.step.owner_agent']: 'Agent A' }), span('B', 'A', 'step.b', 'INTERNAL'),
        span('C', 'B', 'SendMessage', 'SERVER', { [NAME]: 'Agent Z' })];
    const result = deriveAgentTopology(loop, loop.slice(2), ['Agent A']);
    return edgesOf(result).join('; ') === 'Agent A->Agent Z x1';
})());

check('spans without a tags field neither break the topology nor hide the calls around them', (() => {
    const bare = [
        { spanID: 'W', parentSpanId: '', operationName: 'workflow', kind: 'INTERNAL' },
        { spanID: 'S', parentSpanId: 'W', operationName: 'step.s', kind: 'INTERNAL', tags: { [A + 'workflow.step.owner_agent']: 'Agent A' } },
        { spanID: 'N', parentSpanId: 'S', operationName: 'substep.n', kind: 'INTERNAL' },
        { spanID: 'K1', parentSpanId: 'N', operationName: 'SendMessage', kind: 'SERVER' },
        { spanID: 'K2', parentSpanId: 'N', operationName: 'SendMessage', kind: 'SERVER', tags: { [NAME]: 'Agent B' } },
    ];
    const result = deriveAgentTopology(bare, bare.slice(3), ['Agent A', 'Agent B']);
    return edgesOf(result).join('; ') === 'Agent A->Agent B x1' && result.edges[0].exts.size === 0;
})());
check('missing calls are treated as none', deriveAgentTopology([], undefined, ['x']).nodes.join(',') === 'x');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
