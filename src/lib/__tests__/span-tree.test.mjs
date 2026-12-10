import assert from 'node:assert/strict';
import { buildSpanTree } from '../span.js';

const root = { spanID: 'root', operationName: 'SendStreamingMessage' };
const step = { spanID: 'step', parentSpanID: 'root', operationName: 'substep.plan' };
const event = { spanID: 'event', traceID: 'trace', parentSpanID: 'root', operationName: 'SendStreamingMessage-event', links: [{ traceId: 'trace', spanId: 'step' }] };
const end = { spanID: 'end', parentSpanID: 'root', operationName: 'SendStreamingMessage-end' };
let tree = buildSpanTree([root, step, event, end]);
assert.deepEqual(tree.children.get('step'), [event]);
assert.deepEqual(tree.children.get('root'), [step, end]);
assert.equal(event.parentSpanID, 'root');

tree = buildSpanTree([root, step, { ...event, links: [{ traceId: 'other', spanId: 'step' }] }, end]);
assert.equal(tree.children.get('step'), undefined);
assert.equal(tree.children.get('root').length, 3);

const descendant = { spanID: 'child', parentSpanID: 'event', operationName: 'substep.child' };
tree = buildSpanTree([root, { ...event, links: [{ traceId: 'trace', spanId: 'child' }] }, descendant]);
assert.equal(tree.children.get('root')[0].spanID, 'event');
console.log('Span tree link placement passed');
