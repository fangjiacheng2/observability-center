import assert from 'node:assert/strict';
import { buildSpanTree } from '../span.js';

const root = { spanID: 'root', operationName: 'SendStreamingMessage' };
const step = { spanID: 'step', traceID: 'trace', parentSpanID: 'root', operationName: 'substep.plan' };
const event = { spanID: 'event', traceID: 'trace', parentSpanID: 'root', operationName: 'SendStreamingMessage-event', links: [{ traceId: 'trace', spanId: 'step' }] };
const end = { spanID: 'end', parentSpanID: 'root', operationName: 'SendStreamingMessage-end' };
let tree = buildSpanTree([root, step, event, end]);
assert.deepEqual(tree.children.get('step'), [event]);
assert.deepEqual(tree.children.get('root'), [step, end]);
assert.equal(event.parentSpanID, 'root');
// parentOf 记录的是最终确定的父子关系：流事件 span 走 span link 重挂到 substep 下
assert.equal(tree.parentOf.get('event'), 'step');
assert.equal(tree.parentOf.get('step'), 'root');
assert.equal(tree.parentOf.get('end'), 'root');
assert.equal(tree.parentOf.has('root'), false);

tree = buildSpanTree([root, step, { ...event, links: [{ traceId: 'other', spanId: 'step' }] }, end]);
assert.equal(tree.children.get('step'), undefined);
assert.equal(tree.children.get('root').length, 3);
assert.equal(tree.parentOf.get('event'), 'root');

const linkedServerEvent = { ...event, spanID: 'server-event', traceID: 'other', parentSpanID: '__root__', relatedTo: { type: 'span_link' }, links: [{ traceId: 'trace', spanId: 'step' }] };
tree = buildSpanTree([root, step, linkedServerEvent]);
assert.deepEqual(tree.children.get('step'), [linkedServerEvent]);
assert.equal(linkedServerEvent.parentSpanID, '__root__');
assert.equal(tree.parentOf.get('server-event'), 'step');
tree = buildSpanTree([root, step, { ...step }, linkedServerEvent]);
assert.equal(tree.children.get('step'), undefined);

const server = { spanID: 'server', traceID: 'trace', operationName: 'SendStreamingMessage', kind: 'SERVER' };
const serverLink = { traceId: 'trace', spanId: 'server' };
const linkedEnd = { spanID: 'server-end', traceID: 'other', parentSpanID: '__root__', operationName: 'SendStreamingMessage-end', relatedTo: { type: 'span_link', ...serverLink }, links: [serverLink] };
tree = buildSpanTree([server, linkedEnd]);
assert.deepEqual(tree.children.get('server'), [linkedEnd]);
assert.equal(linkedEnd.parentSpanID, '__root__');
tree = buildSpanTree([server, { ...linkedEnd, links: [] }]);
assert.equal(tree.children.get('server'), undefined);
tree = buildSpanTree([server, { ...server }, linkedEnd]);
assert.equal(tree.children.get('server'), undefined);

const descendant = { spanID: 'child', traceID: 'trace', parentSpanID: 'event', operationName: 'substep.child' };
tree = buildSpanTree([root, { ...event, links: [{ traceId: 'trace', spanId: 'child' }] }, descendant]);
assert.equal(tree.children.get('root')[0].spanID, 'event');
console.log('Span tree link placement passed');
