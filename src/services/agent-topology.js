// Copyright (c) 2026 Huawei Technologies Co., Ltd.
// All Rights Reserved.
//
// SPDX-License-Identifier: Apache-2.0
//
//    Licensed under the Apache License, Version 2.0 (the "License"); you may
//    not use this file except in compliance with the License. You may obtain
//    a copy of the License at
//
//         http://www.apache.org/licenses/LICENSE-2.0
//
//    Unless required by applicable law or agreed to in writing, software
//    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
//    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
//    License for the specific language governing permissions and limitations
//    under the License.

/** 协作拓扑的分层，以及按 Agent 聚合的调用关系；页面组件见 ui/topology.jsx。 */

import { spanAgentName, tagsOf } from './trace-metrics.js';

const STEP_NAME = /^(?:a2at\.)?step\./;
const STEP_OWNER = 'gen_ai.agent.a2at.workflow.step.owner_agent';

/**
 * 节点分层，并找出其中的回边。返回 { layers, backEdges }。
 * 回边：指回当前访问路径上、尚未离开的节点的调用关系（回调、通知等）。
 * 调用关系有回路时，这类关系如果参与分层，层级会在每一轮里被继续往下推而不收敛，
 * 节点会被挤到画布边缘、留下大片空白，所以它们只画线，不用于分层。
 * 分层：入边存在者至少比调用方低一层（最长路径），没有入边的节点为第 0 层。
 * 只使用非回边，它们构成无环图，下面的循环一定会收敛。
 * order 给定时按它依次访问节点；不给时先访问没有被调用过的节点（调用发起方），再按 nodes 的顺序补齐。
 * 访问顺序决定回路里哪条边被当作回边。
 */
export function layerGraph(nodes, edges, order = null) {
    const callees = new Map();
    const called = new Set();
    for (const e of edges) {
        if (!callees.has(e.from)) callees.set(e.from, []);
        callees.get(e.from).push(e.to);
        called.add(e.to);
    }
    const backEdges = new Set();
    const visited = new Set();
    const visit = (node, path) => {
        if (visited.has(node)) return;
        path.add(node);
        for (const to of callees.get(node) || []) {
            if (path.has(to)) backEdges.add(`${node}->${to}`);
            else visit(to, path);
        }
        path.delete(node);
        visited.add(node);
    };
    if (order) {
        for (const node of order) visit(node, new Set());
    } else {
        // 先从没有被调用过的节点出发（调用发起方），其余节点按出现顺序补齐
        for (const node of nodes) if (!called.has(node)) visit(node, new Set());
        for (const node of nodes) visit(node, new Set());
    }

    const layer = new Map(nodes.map((n) => [n, 0]));
    for (let round = 0; round < nodes.length; round += 1) {
        for (const e of edges) {
            if (backEdges.has(`${e.from}->${e.to}`)) continue;
            layer.set(e.to, Math.max(layer.get(e.to) || 0, (layer.get(e.from) || 0) + 1));
        }
    }
    const maxLayer = Math.max(0, ...layer.values());
    const layers = [];
    for (let l = 0; l <= maxLayer; l += 1) {
        layers.push(nodes.filter((n) => (layer.get(n) || 0) === l));
    }
    return { layers, backEdges };
}

/**
 * Agent 之间的调用关系。节点是该次执行参与的 Agent，边是按规则计入的 A2A 调用中调用方与接收方
 * 不是同一个 Agent 的那些。调用方沿 Span 的父链向上找：第一个带 Agent 名且与接收方不同的祖先 Span，
 * 找不到时取最近的步骤 Span 的负责人。只有发起方一侧的调用（如推送通知）没有接收方，不画边。
 * spans 是任务的 Trace Span，calls 是其中按规则计入的 A2A 调用，agents 是参与该次执行的 Agent。
 */
export function deriveAgentTopology(spans, calls, agents) {
    const byId = new Map();
    const parentOf = new Map();
    const link = (span, parent) => {
        if (!span) return;
        if (span.spanID && !byId.has(span.spanID)) {
            byId.set(span.spanID, span);
            if (parent && parent.spanID) parentOf.set(span.spanID, parent.spanID);
        }
        for (const child of span.children || []) link(child, span);
    };
    for (const span of spans || []) link(span, null);
    for (const span of byId.values()) {
        if (!parentOf.has(span.spanID) && span.parentSpanId && byId.has(span.parentSpanId)) {
            parentOf.set(span.spanID, span.parentSpanId);
        }
    }
    const edgeAgg = new Map();
    for (const call of calls || []) {
        const receiver = spanAgentName(call);
        if (call.kind !== 'SERVER') continue;
        let caller = '';
        let owner = '';
        const seen = new Set();
        for (let cursor = byId.get(parentOf.get(call.spanID)); cursor && !seen.has(cursor.spanID); cursor = byId.get(parentOf.get(cursor.spanID))) {
            seen.add(cursor.spanID);
            const name = spanAgentName(cursor);
            if (name && name !== receiver) {
                caller = name;
                break;
            }
            if (!owner && STEP_NAME.test(cursor.operationName || '')) owner = tagsOf(cursor)[STEP_OWNER] || '';
        }
        const from = caller || owner;
        if (!receiver || !from || from === receiver) continue;
        const key = `${from}->${receiver}`;
        const e = edgeAgg.get(key) || { count: 0, totalMs: 0, errors: 0, exts: new Set() };
        e.count += 1;
        e.totalMs += call.durationMs || 0;
        if (call.status === 'error') e.errors += 1;
        const ext = tagsOf(call)['gen_ai.agent.a2at.extension.name'];
        if (ext) e.exts.add(ext);
        edgeAgg.set(key, e);
    }
    const edges = [...edgeAgg.entries()].map(([key, e]) => {
        const [from, to] = key.split('->');
        return { from, to, ...e };
    });
    const nodes = [...(agents || [])];
    for (const e of edges) {
        if (!nodes.includes(e.from)) nodes.push(e.from);
        if (!nodes.includes(e.to)) nodes.push(e.to);
    }
    // 回路里把发起调用多的 Agent 放在上游：先访问它，指回它的调用就是回边
    const callsSent = new Map();
    for (const e of edges) callsSent.set(e.from, (callsSent.get(e.from) || 0) + e.count);
    const order = [...nodes].sort((a, b) => (callsSent.get(b) || 0) - (callsSent.get(a) || 0));
    const { layers, backEdges } = layerGraph(nodes, edges, order);
    return { nodes, layers, edges, backEdges };
}
