import React, { useRef, useState } from 'react';
import { agentLabel, listSeparator, t } from '../i18n';
import { fmtMs } from '../lib/format';

/**
 * 协作拓扑图：分层 DAG 布局（层级由真实 span 跨 service 父子链推导）。
 * - 短名：service.name 剥 "complaint-" 前缀；兜底 AGENT_LABELS / 显示名首词；悬停显示全名与统计。
 * - 节点可自由拖动（Pointer Events，SVG 坐标换算），位置不持久化。
 * - 节点信息：Token 消耗（按 Agent 汇总自 gen_ai.client.inference.usage.*）、错误标记、承接步骤（悬停）。
 * - 边信息：跨服务调用次数、平均耗时、错误数、协议扩展类型（悬停）。
 */

const PREFIX = 'complaint-';

function shortNameOf(svc) {
    if (svc.startsWith(PREFIX)) return svc.slice(PREFIX.length);
    const label = agentLabel(svc);
    if (label !== svc) return label;
    const first = String(svc).split(/[\s-]/)[0];
    return first || svc;
}

/** service -> 该服务 spans 里出现过的 gen_ai.agent.name 集合（用于 token/步骤归属） */
function agentNamesOf(spans, svc) {
    const names = new Set();
    for (const s of spans) {
        if (s.service !== svc) continue;
        const n = s.tags['gen_ai.agent.name'];
        if (n) names.add(n);
    }
    return names;
}

/** 跨 service 委派边 + 分层。返回 { services, layers, edges } */
function deriveTopology(spans) {
    const services = [];
    for (const s of spans) if (!services.includes(s.service)) services.push(s.service);

    const byId = new Map(spans.map((s) => [s.spanID, s]));
    // 边聚合：caller -> callee（span 的最近跨 service 祖先方向），SERVER span 计为一次远端调用
    const edgeAgg = new Map(); // "a->b" -> {count, totalMs, errors, exts}
    for (const s of spans) {
        let p = s.parentSpanId ? byId.get(s.parentSpanId) : null;
        let caller = null;
        while (p) {
            if (p.service && p.service !== s.service) { caller = p.service; break; }
            p = p.parentSpanId ? byId.get(p.parentSpanId) : null;
        }
        if (!caller) continue;
        const key = caller + '->' + s.service;
        const e = edgeAgg.get(key) || { count: 0, totalMs: 0, errors: 0, exts: new Set(), spans: 0 };
        e.spans += 1;
        if (s.kind === 'SERVER') {
            e.count += 1;
            e.totalMs += s.durationMs || 0;
            if (s.status === 'error') e.errors += 1;
        }
        const ext = s.tags['gen_ai.agent.a2at.extension.name'];
        if (ext) e.exts.add(ext);
        edgeAgg.set(key, e);
    }
    const edges = [...edgeAgg.entries()].map(([key, e]) => {
        const [from, to] = key.split('->');
        return { from, to, ...e };
    });

    // 回边：指回当前访问路径上、尚未离开的节点的调用关系（回调、通知等）。
    // 调用关系有回路时，这类关系如果参与分层，层级会在每一轮里被继续往下推而不收敛，
    // 节点会被挤到画布底部、上方留下大片空白，所以它们只画线，不用于分层。
    const callees = new Map();
    const called = new Set();
    for (const e of edges) {
        if (!callees.has(e.from)) callees.set(e.from, []);
        callees.get(e.from).push(e.to);
        called.add(e.to);
    }
    const backEdges = new Set();
    const visited = new Set();
    const visit = (svc, path) => {
        if (visited.has(svc)) return;
        path.add(svc);
        for (const to of callees.get(svc) || []) {
            if (path.has(to)) backEdges.add(`${svc}->${to}`);
            else visit(to, path);
        }
        path.delete(svc);
        visited.add(svc);
    };
    // 先从没有被调用过的服务出发（调用发起方），其余服务按出现顺序补齐
    for (const svc of services) if (!called.has(svc)) visit(svc, new Set());
    for (const svc of services) visit(svc, new Set());

    // 分层：入边存在者至少比调用方低一层（最长路径），无入边的服务为第 0 层。
    // 只使用非回边，它们构成无环图，下面的循环一定会收敛。
    const layer = new Map(services.map((s) => [s, 0]));
    for (let round = 0; round < services.length; round += 1) {
        for (const e of edges) {
            if (backEdges.has(`${e.from}->${e.to}`)) continue;
            layer.set(e.to, Math.max(layer.get(e.to) ?? 0, (layer.get(e.from) ?? 0) + 1));
        }
    }
    const maxLayer = Math.max(0, ...layer.values());
    const layers = [];
    for (let l = 0; l <= maxLayer; l += 1) {
        layers.push(services.filter((s) => (layer.get(s) ?? 0) === l));
    }
    return { services, layers, edges };
}

/** token 指标按 Agent 汇总：agent 显示名 -> {input, output} */
function tokenByAgent(signals) {
    const map = new Map();
    for (const sg of signals || []) {
        const m = sg.metric || '';
        if (!/input_tokens|output_tokens/.test(m)) continue;
        const dir = /input_tokens/.test(m) ? 'input' : 'output';
        for (const s of sg.samples || []) {
            const agent = s.attributes['gen_ai_agent_name'] || s.attributes['gen_ai.agent.name'] || '';
            if (!agent) continue;
            const e = map.get(agent) || { input: 0, output: 0 };
            e[dir] += s.value || 0;
            map.set(agent, e);
        }
    }
    return map;
}

/** service -> 承接的步骤名集合（步骤生命周期 span 的 owner/step 属性） */
function stepsOf(spans, svc) {
    const steps = new Set();
    for (const s of spans) {
        if (s.service !== svc) continue;
        if (!/^(?:a2at\.)?step\./.test(s.operationName || '')) continue;
        const name = s.tags['gen_ai.agent.a2at.workflow.step.name'];
        if (name) steps.add(name);
    }
    return steps;
}

export function TopologyGraph({ task }) {
    const spans = task.trace?.spans || [];
    const { services, layers, edges } = deriveTopology(spans);
    const tokens = tokenByAgent(task.signals);
    const svgRef = useRef(null);
    const dragRef = useRef(null);
    const [dragPos, setDragPos] = useState({});

    const NODE_W = 190;
    const NODE_H = 58;
    const ROW_H = 128;
    // 节点边框有一半画在矩形外面，画布上下各留 1 个单位，避免边框被裁掉；除此之外不留空白
    const MARGIN = 1;
    const layerCount = Math.max(layers.length, 1);
    // 画布高度到最后一行节点的底边为止，最后一行不再按整行高度计算
    const H = (layerCount - 1) * ROW_H + NODE_H + MARGIN * 2;
    const W = Math.max(560, Math.max(...layers.map((row) => row.length), 1) * (NODE_W + 70) + 60);

    // 自动布局位置：层内均分，第一行紧贴画布顶部
    const autoPos = new Map();
    layers.forEach((row, l) => {
        row.forEach((svc, i) => {
            autoPos.set(svc, {
                x: (W / (row.length + 1)) * (i + 1) - NODE_W / 2,
                y: MARGIN + l * ROW_H,
            });
        });
    });

    const toSvgPoint = (e) => {
        const pt = svgRef.current.createSVGPoint();
        pt.x = e.clientX;
        pt.y = e.clientY;
        return pt.matrixTransform(svgRef.current.getScreenCTM().inverse());
    };
    const onNodePointerDown = (svc) => (e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = toSvgPoint(e);
        const cur = dragPos[svc] || autoPos.get(svc);
        dragRef.current = { svc, dx: p.x - cur.x, dy: p.y - cur.y };
    };
    const onNodePointerMove = (e) => {
        if (!dragRef.current) return;
        const { svc, dx, dy } = dragRef.current;
        const p = toSvgPoint(e);
        setDragPos((v) => ({ ...v, [svc]: { x: p.x - dx, y: p.y - dy } }));
    };
    const endDrag = () => { dragRef.current = null; };

    // 边几何：源节点底边中点 -> 目标节点顶边中点；标签放在靠近目标端 72% 处，同源多条边左右交错
    const nodeCenter = (pos) => ({ cx: pos.x + NODE_W / 2, top: pos.y, bottom: pos.y + NODE_H });
    const bySource = new Map();
    edges.forEach((e) => {
        if (!bySource.has(e.from)) bySource.set(e.from, []);
        bySource.get(e.from).push(e);
    });

    return (
        <div className="obs-topo-svg-wrap">
            <svg
                ref={svgRef}
                viewBox={`0 0 ${W} ${H}`}
                className="obs-topo-svg"
                role="img"
                aria-label={t('rs.topo.aria')}
                onPointerMove={onNodePointerMove}
                onPointerUp={endDrag}
                onPointerLeave={endDrag}
            >
                <defs>
                    <marker id="obs-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0 0L10 5L0 10z" fill="#2563eb" />
                    </marker>
                    <marker id="obs-arrow-back" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0 0L10 5L0 10z" fill="#dc2626" />
                    </marker>
                </defs>

                {edges.map((e) => {
                    const posOf = (svc) => dragPos[svc] || autoPos.get(svc);
                    const from = nodeCenter(posOf(e.from));
                    const to = nodeCenter(posOf(e.to));
                    const idx = (bySource.get(e.from) || []).indexOf(e);
                    const stagger = (idx - ((bySource.get(e.from) || []).length - 1) / 2) * 34;
                    const x1 = from.cx, y1 = from.bottom;
                    const x2 = to.cx + stagger * 0.4, y2 = to.top;
                    const lx = x1 + (x2 - x1) * 0.72 + stagger;
                    const ly = y1 + (y2 - y1) * 0.72;
                    const err = e.errors > 0;
                    const exts = e.exts.size ? [...e.exts].join(listSeparator()) : '';
                    const title = t('rs.topo.edgeTitle', {
                        from: e.from,
                        to: e.to,
                        count: e.count,
                        errors: e.errors,
                        avg: fmtMs(e.count ? e.totalMs / e.count : 0),
                        spans: e.spans,
                    }) + (exts ? t('rs.topo.edgeExts', { exts }) : '');
                    return (
                        <g key={`${e.from}->${e.to}`}>
                            <title>{title}</title>
                            <line
                                x1={x1} y1={y1} x2={x2} y2={y2}
                                stroke={err ? '#dc2626' : '#2563eb'} strokeWidth={err ? 2 : 1.6}
                                markerEnd={err ? 'url(#obs-arrow-back)' : 'url(#obs-arrow)'} opacity="0.85"
                            />
                            <text x={lx} y={ly} textAnchor="middle" className="obs-topo-edge-label" fill={err ? '#dc2626' : 'currentColor'}>
                                ×{e.count} · {fmtMs(e.count ? e.totalMs / e.count : 0)}{e.errors ? ` · ✕${e.errors}` : ''}
                            </text>
                        </g>
                    );
                })}

                {[...autoPos.keys()].map((svc) => {
                    const pos = dragPos[svc] || autoPos.get(svc);
                    const full = agentLabel(svc);
                    const short = shortNameOf(svc);
                    const agentNames = [...agentNamesOf(spans, svc)];
                    const tok = agentNames.reduce((acc, n) => {
                        const t = tokens.get(n);
                        if (!t) return acc;
                        return { input: acc.input + t.input, output: acc.output + t.output };
                    }, { input: 0, output: 0 });
                    const steps = stepsOf(spans, svc);
                    const errCount = spans.filter((s) => s.service === svc && s.status === 'error').length;
                    const spanCount = spans.filter((s) => s.service === svc).length;
                    const stepText = steps.size ? [...steps].join(listSeparator()) : '—';
                    const tokText = (tok.input || tok.output)
                        ? `↑${tok.input.toLocaleString()} ↓${tok.output.toLocaleString()} token`
                        : null;
                    const title = [
                        full,
                        `service: ${svc}`,
                        t('rs.topo.nodeSpans', { count: spanCount, errors: errCount }),
                        t('rs.topo.nodeSteps', { steps: stepText }),
                        tokText ? t('rs.topo.nodeTokens', { input: tok.input.toLocaleString(), output: tok.output.toLocaleString() }) : null,
                    ].filter(Boolean).join('\n');
                    return (
                        <g
                            key={svc}
                            transform={`translate(${pos.x}, ${pos.y})`}
                            style={{ cursor: 'grab' }}
                            onPointerDown={onNodePointerDown(svc)}
                            onDoubleClick={() => setDragPos((v) => ({ ...v, [svc]: undefined }))}
                        >
                            <title>{title}</title>
                            <rect
                                width={NODE_W} height={NODE_H} rx="9"
                                className="obs-topo-node-rect"
                                stroke={errCount > 0 ? '#dc2626' : '#2563eb'}
                                strokeWidth={errCount > 0 ? 2 : 1.4}
                                fill={errCount > 0 ? 'rgba(220, 38, 38, 0.07)' : 'rgba(37, 99, 235, 0.07)'}
                            />
                            <text x={NODE_W / 2} y={19} textAnchor="middle" className="obs-topo-node-name">{short}</text>
                            <text x={NODE_W / 2} y={36} textAnchor="middle" className="obs-topo-node-sub">
                                {tokText || `span ${spanCount}`}
                            </text>
                            <text x={NODE_W / 2} y={50} textAnchor="middle" className="obs-topo-node-sub">
                                {errCount > 0 ? t('rs.topo.nodeErrors', { count: errCount }) : `span ${spanCount}`}
                            </text>
                        </g>
                    );
                })}
            </svg>
            <div className="obs-panel-note" style={{ marginTop: 4 }}>
                {t('rs.topo.hint')}
            </div>
        </div>
    );
}
