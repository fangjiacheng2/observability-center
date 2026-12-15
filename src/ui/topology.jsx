import React, { useEffect, useMemo, useRef, useState } from 'react';
import { agentLabel, listSeparator, t } from '../i18n';
import { fmtMs } from '../lib/format';
import { deriveAgentTopology, layerGraph } from '../services/agent-topology';
import { isA2aProtocolSpan } from '../services/trace-metrics';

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

/** service -> 该服务的 Agent 名集合（token/步骤归属）。
 *  CLIENT 协议 Span 上的 gen_ai.agent.name 是被调用的远端 Agent，不是发起方自己
 *  （trace-metrics callerAgentOf 同口径），必须排除——否则被委派 Agent 的 token
 *  会被加进发起方节点（如 waimo 节点 = WAIMO + Transport 的和）。 */
function agentNamesOf(spans, svc) {
    const names = new Set();
    for (const s of spans) {
        if (s.service !== svc) continue;
        if (s.kind === 'CLIENT' && isA2aProtocolSpan(s)) continue;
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

    const { layers, backEdges } = layerGraph(services, edges);
    return { services, layers, edges, backEdges };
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
    const { services, layers, edges, backEdges } = deriveTopology(spans);
    const tokens = tokenByAgent(task.signals);
    const svgRef = useRef(null);
    const dragRef = useRef(null);
    const [dragPos, setDragPos] = useState({});

    const NODE_W = 190;
    const NODE_H = 58;
    const ROW_H = 128;
    // 节点边框有一半画在矩形外面，画布上下各留 1 个单位，避免边框被裁掉；除此之外不留空白
    const MARGIN = 1;
    // 回边（layerGraph 判定的指回上游调用）：走画布上方预留带里的弧线，每条一条纵带。
    // 旧版从源底边直连目标顶边，向上穿过源自身和中间各层节点，这是「边遮挡节点」的主因。
    const isBack = (e) => backEdges.has(`${e.from}->${e.to}`);
    const backList = edges.filter(isBack);
    const backIndex = new Map(backList.map((e, i) => [`${e.from}->${e.to}`, i]));
    const TOP = backList.length ? 44 + (backList.length - 1) * 18 : MARGIN;
    const layerCount = Math.max(layers.length, 1);
    // 画布高度到最后一行节点的底边为止，最后一行不再按整行高度计算
    const H = TOP + (layerCount - 1) * ROW_H + NODE_H + MARGIN;
    const W = Math.max(560, Math.max(...layers.map((row) => row.length), 1) * (NODE_W + 70) + 60);

    // 自动布局位置：层内均分，第一行从回边弧线预留带下方开始
    const autoPos = new Map();
    layers.forEach((row, l) => {
        row.forEach((svc, i) => {
            autoPos.set(svc, {
                x: (W / (row.length + 1)) * (i + 1) - NODE_W / 2,
                y: TOP + l * ROW_H,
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

    // 边几何：非回边按两节点相对位置选锚点（自动布局下恒为向下 = 源底边中点 → 目标顶边中点，
    // 拖动后按上下/并排换顶底/左右侧锚点，保证不穿过节点自身）；标签放两锚点连线中点
    // （向下边的中点落在层间通道内，通道无节点）；同源多条边左右交错。
    // 回边走画布上方预留带的虚线弧线（同业务观测页 AgentTopologyGraph 的画法）。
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
                    const fromPos = posOf(e.from);
                    const toPos = posOf(e.to);
                    const from = nodeCenter(fromPos);
                    const to = nodeCenter(toPos);
                    const idx = (bySource.get(e.from) || []).indexOf(e);
                    const stagger = (idx - ((bySource.get(e.from) || []).length - 1) / 2) * 34;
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
                    const label = `×${e.count} · ${fmtMs(e.count ? e.totalMs / e.count : 0)}${e.errors ? ` · ✕${e.errors}` : ''}`;

                    if (isBack(e)) {
                        // 回边弧线：源顶边中点 → 上方预留带 → 目标顶边中点；同列时左偏出弧
                        const x1 = from.cx;
                        const x2 = to.cx;
                        const y1 = from.top;
                        const y2 = to.top;
                        const lift = Math.min(y1, y2) - 40 - backIndex.get(`${e.from}->${e.to}`) * 18;
                        const bend = x1 === x2 ? -70 : 0;
                        return (
                            <g key={`${e.from}->${e.to}`}>
                                <title>{title}</title>
                                <path
                                    d={`M${x1} ${y1} C ${x1 + bend} ${lift}, ${x2 + bend} ${lift}, ${x2} ${y2}`}
                                    fill="none"
                                    stroke={err ? '#dc2626' : '#2563eb'} strokeWidth={err ? 2 : 1.6}
                                    strokeDasharray="5 4"
                                    markerEnd={err ? 'url(#obs-arrow-back)' : 'url(#obs-arrow)'} opacity="0.85"
                                />
                                <text x={(x1 + x2) / 2 + bend / 2} y={lift + 12} textAnchor="middle" className="obs-topo-edge-label" fill={err ? '#dc2626' : 'currentColor'}>
                                    {label}
                                </text>
                            </g>
                        );
                    }

                    let x1, y1, x2, y2;
                    if (toPos.y >= fromPos.y + NODE_H) {
                        // 目标在下方：底 → 顶（自动布局的常态）
                        x1 = from.cx; y1 = from.bottom;
                        x2 = to.cx + stagger * 0.4; y2 = to.top;
                    } else if (toPos.y + NODE_H <= fromPos.y) {
                        // 目标在上方（拖动后）：顶 → 底，不从自己身体里穿出去
                        x1 = from.cx; y1 = from.top;
                        x2 = to.cx + stagger * 0.4; y2 = to.bottom;
                    } else {
                        // 并排（拖动后）：就近侧边相连
                        const right = to.cx >= from.cx;
                        x1 = right ? fromPos.x + NODE_W : fromPos.x; y1 = fromPos.y + NODE_H / 2;
                        x2 = right ? toPos.x : toPos.x + NODE_W; y2 = toPos.y + NODE_H / 2;
                    }
                    // 标签在两锚点连线中点：向下边落在层间通道（无节点），并排边落在两节点之间
                    const lx = x1 + (x2 - x1) * 0.72 + stagger;
                    const ly = (y1 + y2) / 2;
                    return (
                        <g key={`${e.from}->${e.to}`}>
                            <title>{title}</title>
                            <line
                                x1={x1} y1={y1} x2={x2} y2={y2}
                                stroke={err ? '#dc2626' : '#2563eb'} strokeWidth={err ? 2 : 1.6}
                                markerEnd={err ? 'url(#obs-arrow-back)' : 'url(#obs-arrow)'} opacity="0.85"
                            />
                            <text x={lx} y={ly} textAnchor="middle" className="obs-topo-edge-label" fill={err ? '#dc2626' : 'currentColor'}>
                                {label}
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

const AGENT_NODE_W = 210;
const AGENT_NODE_H = 58;
const AGENT_COL_GAP = 84;
const AGENT_ROW_H = 92;
const AGENT_ROW_LIMIT = 6;
const CANVAS_MAX_HEIGHT = 560;
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2.5;
/** 文字宽度的近似值：CJK 字符按一个字宽计，其余按半个多字宽计。 */
function textWidth(text, fontSize) {
    let width = 0;
    for (const ch of String(text)) width += ch.charCodeAt(0) > 0x2e7f ? fontSize : fontSize * 0.55;
    return width;
}

/** 拓扑、各节点的统计和自动布局的位置，只取决于该次执行的 Trace 数据。 */
function buildAgentGraph(spans, biz) {
    const { nodes, layers, edges, backEdges } = deriveAgentTopology(spans, biz.calls, biz.agents);

    const owned = {};
    for (const entry of biz.ownedSteps) owned[entry.owner] = (owned[entry.owner] || 0) + entry.owned;
    const substeps = {};
    for (const s of biz.substeps) substeps[s.agent] = (substeps[s.agent] || 0) + 1;
    const tokens = {};
    for (const tk of biz.tokens) {
        const entry = tokens[tk.agent] = tokens[tk.agent] || { input: 0, output: 0 };
        if (tk.tokenType === 'input') entry.input += tk.tokens;
        else if (tk.tokenType === 'output') entry.output += tk.tokens;
    }
    const sent = {};
    const received = {};
    const failed = {};
    for (const e of edges) {
        sent[e.from] = (sent[e.from] || 0) + e.count;
        received[e.to] = (received[e.to] || 0) + e.count;
        failed[e.to] = (failed[e.to] || 0) + e.errors;
    }

    // 画布：有调用关系的 Agent 每一层一列，从左到右，层内节点上下居中，有回边时顶部留出走弧线的空间；
    // 与其他 Agent 之间没有调用的 Agent 排在下方，横向排列
    const isBack = (e) => backEdges.has(`${e.from}->${e.to}`);
    const linked = new Set();
    for (const e of edges) {
        linked.add(e.from);
        linked.add(e.to);
    }
    const columnsOf = layers.map((column) => column.filter((name) => linked.has(name))).filter((column) => column.length > 0);
    const floating = nodes.filter((name) => !linked.has(name));
    const perRow = Math.max(columnsOf.length, Math.min(floating.length, AGENT_ROW_LIMIT), 1);
    const columns = Math.max(perRow, 1);
    const linkedRows = Math.max(1, ...columnsOf.map((column) => column.length));
    const top = edges.some(isBack) ? 44 : 1;
    const linkedHeight = columnsOf.length ? (linkedRows - 1) * AGENT_ROW_H + AGENT_NODE_H : 0;
    const gap = columnsOf.length && floating.length ? 28 : 0;
    const W = columns * AGENT_NODE_W + (columns - 1) * AGENT_COL_GAP + 2;
    const H = top + linkedHeight + gap + (floating.length ? (Math.ceil(floating.length / perRow) - 1) * AGENT_ROW_H + AGENT_NODE_H : 0) + 1;
    const autoPos = new Map();
    columnsOf.forEach((column, l) => {
        const height = (column.length - 1) * AGENT_ROW_H + AGENT_NODE_H;
        column.forEach((name, i) => {
            autoPos.set(name, { x: 1 + l * (AGENT_NODE_W + AGENT_COL_GAP), y: top + (linkedHeight - height) / 2 + i * AGENT_ROW_H });
        });
    });
    floating.forEach((name, i) => {
        const row = Math.floor(i / perRow);
        const inRow = Math.min(perRow, floating.length - row * perRow);
        const offset = (W - 2 - (inRow * AGENT_NODE_W + (inRow - 1) * AGENT_COL_GAP)) / 2;
        autoPos.set(name, { x: 1 + offset + (i % perRow) * (AGENT_NODE_W + AGENT_COL_GAP), y: top + linkedHeight + gap + row * AGENT_ROW_H });
    });
    return { nodes, edges, isBack, owned, substeps, tokens, sent, received, failed, autoPos, W, H };
}

/**
 * 业务观测页 Agent 页签的协作拓扑：节点是 Agent，从左到右按调用方向分层，横向展示。
 * 支持缩放（按钮、Ctrl / ⌘ + 滚轮、适应宽度）、拖动空白处平移、拖动节点调整位置。
 */
export function AgentTopologyGraph({ biz, spans }) {
    const svgRef = useRef(null);
    const canvasRef = useRef(null);
    const dragRef = useRef(null);
    const panRef = useRef(null);
    const anchorRef = useRef(null);
    const zoomRef = useRef(1);
    const manualRef = useRef(false);
    const [dragPos, setDragPos] = useState({});
    const [zoom, setZoom] = useState(1);
    const [canvasWidth, setCanvasWidth] = useState(0);
    const [panning, setPanning] = useState(false);

    // 拓扑、节点统计和自动布局只随 Trace 数据变化，拖动节点和缩放时不会重新计算
    const { nodes, edges, isBack, owned, substeps, tokens, sent, received, failed, autoPos, W, H } = useMemo(() => buildAgentGraph(spans, biz), [spans, biz]);
    const posOf = (name) => dragPos[name] || autoPos.get(name);

    // SVG 与卡片同宽，图在其中水平居中；放大到比卡片更宽时，SVG 才随图的宽度变宽
    const viewW = Math.max(W, canvasWidth / zoom);
    const offsetX = (viewW - W) / 2;

    useEffect(() => { zoomRef.current = zoom; }, [zoom]);

    // 缩放后让锚点（滚轮位置或视口中心）留在原处
    useEffect(() => {
        const el = canvasRef.current;
        const anchor = anchorRef.current;
        if (!el || !anchor) return;
        anchorRef.current = null;
        el.scrollLeft = anchor.x * anchor.scale - el.clientWidth / 2;
        el.scrollTop = anchor.y * anchor.scale - el.clientHeight / 2;
    }, [zoom]);

    const fit = () => {
        const el = canvasRef.current;
        manualRef.current = false;
        setZoom(el && el.clientWidth ? Math.max(ZOOM_MIN, Math.min(1, (el.clientWidth - 2) / W, (CANVAS_MAX_HEIGHT - 2) / H)) : 1);
        if (el) {
            el.scrollLeft = 0;
            el.scrollTop = 0;
        }
    };
    const zoomTo = (next, anchor) => {
        const el = canvasRef.current;
        if (!el) return;
        const target = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
        if (target === zoomRef.current) return;
        anchorRef.current = {
            ...(anchor || { x: el.scrollLeft + el.clientWidth / 2, y: el.scrollTop + el.clientHeight / 2 }),
            scale: target / zoomRef.current,
        };
        manualRef.current = true;
        setZoom(target);
    };

    // 首次按容器宽度适应显示；用户没有手动缩放时，容器变宽变窄或图变大变小也跟着适应
    const fitRef = useRef(null);
    fitRef.current = fit;
    useEffect(() => {
        const el = canvasRef.current;
        if (el) setCanvasWidth(el.clientWidth);
        fitRef.current();
        if (!el || typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(() => {
            setCanvasWidth(el.clientWidth);
            if (!manualRef.current) fitRef.current();
        });
        observer.observe(el);
        return () => observer.disconnect();
    }, []);
    useEffect(() => { if (!manualRef.current) fitRef.current(); }, [W]);

    // React 的 onWheel 是被动监听，不能阻止页面滚动，所以缩放用的滚轮事件单独注册
    useEffect(() => {
        const el = canvasRef.current;
        if (!el) return undefined;
        const onWheel = (event) => {
            if (!event.ctrlKey && !event.metaKey) return;
            event.preventDefault();
            const rect = el.getBoundingClientRect();
            zoomTo(zoomRef.current * (event.deltaY < 0 ? 1.12 : 1 / 1.12), {
                x: event.clientX - rect.left + el.scrollLeft,
                y: event.clientY - rect.top + el.scrollTop,
            });
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return () => el.removeEventListener('wheel', onWheel);
    }, []);

    const toSvgPoint = (e) => {
        const pt = svgRef.current.createSVGPoint();
        pt.x = e.clientX;
        pt.y = e.clientY;
        const p = pt.matrixTransform(svgRef.current.getScreenCTM().inverse());
        p.x -= offsetX;
        return p;
    };
    const onNodePointerDown = (name) => (e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = toSvgPoint(e);
        const cur = posOf(name);
        dragRef.current = { name, dx: p.x - cur.x, dy: p.y - cur.y };
    };
    const onPointerMove = (e) => {
        if (dragRef.current) {
            const { name, dx, dy } = dragRef.current;
            const p = toSvgPoint(e);
            setDragPos((v) => ({ ...v, [name]: { x: p.x - dx, y: p.y - dy } }));
        } else if (panRef.current) {
            const start = panRef.current;
            const el = canvasRef.current;
            el.scrollLeft = start.left - (e.clientX - start.x);
            el.scrollTop = start.top - (e.clientY - start.y);
        }
    };
    const onBackgroundPointerDown = (e) => {
        const el = canvasRef.current;
        e.currentTarget.setPointerCapture(e.pointerId);
        panRef.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
        setPanning(true);
    };
    const endPointer = () => {
        dragRef.current = null;
        panRef.current = null;
        setPanning(false);
    };

    const nameWidth = AGENT_NODE_W - 18;
    // 进入同一节点的多条边，标签一上一下错开
    const labelSlot = new Map();
    const perTarget = new Map();
    for (const e of edges) {
        if (isBack(e)) continue;
        labelSlot.set(e, perTarget.get(e.to) || 0);
        perTarget.set(e.to, (perTarget.get(e.to) || 0) + 1);
    }

    return (
        <div className="obs-topo-agent">
            <div className="obs-topo-toolbar">
                <span className="obs-panel-note obs-topo-hint">{t('bv.topo.hint')}</span>
                <button type="button" className="obs-btn" onClick={() => zoomTo(zoom / 1.25)} disabled={zoom <= ZOOM_MIN} title={t('bv.topo.zoomOut')} aria-label={t('bv.topo.zoomOut')}>−</button>
                <span className="obs-topo-zoom-value">{Math.round(zoom * 100)}%</span>
                <button type="button" className="obs-btn" onClick={() => zoomTo(zoom * 1.25)} disabled={zoom >= ZOOM_MAX} title={t('bv.topo.zoomIn')} aria-label={t('bv.topo.zoomIn')}>+</button>
                <button type="button" className="obs-btn" onClick={fit} title={t('bv.topo.zoomReset')}>{t('bv.topo.zoomReset')}</button>
            </div>
            {nodes.length === 0 ? <div className="obs-sig-none">{t('bv.noData')}</div> : (
            <div ref={canvasRef} className={`obs-topo-canvas${panning ? ' obs-topo-panning' : ''}`} style={{ maxHeight: CANVAS_MAX_HEIGHT }}>
                <svg
                    ref={svgRef}
                    viewBox={`0 0 ${viewW} ${H}`}
                    style={{ width: viewW * zoom, height: H * zoom }}
                    role="img"
                    aria-label={t('rs.topo.aria')}
                    onPointerDown={onBackgroundPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endPointer}
                    onPointerLeave={endPointer}
                >
                    <defs>
                        <marker id="obs-agent-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                            <path d="M0 0L10 5L0 10z" fill="#2563eb" />
                        </marker>
                        <marker id="obs-agent-arrow-err" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                            <path d="M0 0L10 5L0 10z" fill="#dc2626" />
                        </marker>
                    </defs>
                    <g transform={`translate(${offsetX}, 0)`}>
                    {edges.map((e) => {
                        const from = posOf(e.from);
                        const to = posOf(e.to);
                        const err = e.errors > 0;
                        const stroke = err ? '#dc2626' : '#2563eb';
                        const marker = err ? 'url(#obs-agent-arrow-err)' : 'url(#obs-agent-arrow)';
                        const exts = e.exts.size ? [...e.exts].join(listSeparator()) : '';
                        const title = t('bv.topo.edgeTitle', {
                            from: agentLabel(e.from),
                            to: agentLabel(e.to),
                            count: e.count,
                            errors: e.errors,
                            avg: fmtMs(e.totalMs / e.count),
                        }) + (exts ? t('rs.topo.edgeExts', { exts }) : '');
                        const label = `×${e.count} · ${fmtMs(e.totalMs / e.count)}${err ? ` · ✕${e.errors}` : ''}`;
                        if (!isBack(e)) {
                            const x1 = from.x + AGENT_NODE_W;
                            const y1 = from.y + AGENT_NODE_H / 2;
                            const x2 = to.x;
                            const y2 = to.y + AGENT_NODE_H / 2;
                            const lx = x2 - AGENT_COL_GAP / 2;
                            const ly = y1 + (y2 - y1) * ((lx - x1) / (x2 - x1));
                            const index = labelSlot.get(e);
                            return (
                                <g key={`${e.from}->${e.to}`}>
                                    <title>{title}</title>
                                    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={stroke} strokeWidth={err ? 2 : 1.6} markerEnd={marker} opacity="0.85" />
                                    <text x={lx} y={ly + (index % 2 ? 14 : -6)} textAnchor="middle" className="obs-topo-edge-label" fill={err ? '#dc2626' : 'currentColor'}>{label}</text>
                                </g>
                            );
                        }
                        const x1 = from.x + AGENT_NODE_W / 2;
                        const x2 = to.x + AGENT_NODE_W / 2;
                        const y1 = from.y;
                        const y2 = to.y;
                        const lift = Math.min(y1, y2) - 40;
                        const bend = x1 === x2 ? -70 : 0;
                        return (
                            <g key={`${e.from}->${e.to}`}>
                                <title>{title}</title>
                                <path d={`M${x1} ${y1} C ${x1 + bend} ${lift}, ${x2 + bend} ${lift}, ${x2} ${y2}`} fill="none" stroke={stroke} strokeWidth={err ? 2 : 1.6} strokeDasharray="5 4" markerEnd={marker} opacity="0.85" />
                                <text x={(x1 + x2) / 2 + bend / 2} y={lift + 12} textAnchor="middle" className="obs-topo-edge-label" fill={err ? '#dc2626' : 'currentColor'}>{label}</text>
                            </g>
                        );
                    })}

                    {nodes.map((name) => {
                        const pos = posOf(name);
                        const label = agentLabel(name);
                        const tok = tokens[name];
                        const errorCount = failed[name] || 0;
                        const tokText = tok && (tok.input || tok.output) ? `↑${tok.input.toLocaleString()} ↓${tok.output.toLocaleString()} token` : '';
                        const ownedText = t('bv.topo.nodeOwned', { owned: owned[name] || 0 });
                        const title = [
                            label,
                            t('bv.topo.nodeStats', { owned: owned[name] || 0, substeps: substeps[name] || 0 }),
                            t('bv.topo.nodeCalls', { sent: sent[name] || 0, received: received[name] || 0 }),
                            tokText ? t('rs.topo.nodeTokens', { input: tok.input.toLocaleString(), output: tok.output.toLocaleString() }) : null,
                        ].filter(Boolean).join('\n');
                        const wide = textWidth(label, 14) > nameWidth;
                        return (
                            <g
                                key={name}
                                className="obs-topo-node"
                                transform={`translate(${pos.x}, ${pos.y})`}
                                style={{ cursor: 'grab' }}
                                onPointerDown={onNodePointerDown(name)}
                                onDoubleClick={() => setDragPos((v) => ({ ...v, [name]: undefined }))}
                            >
                                <title>{title}</title>
                                <rect
                                    width={AGENT_NODE_W} height={AGENT_NODE_H} rx="9"
                                    className="obs-topo-node-rect"
                                    stroke={errorCount > 0 ? '#dc2626' : '#2563eb'}
                                    strokeWidth={errorCount > 0 ? 2 : 1.4}
                                    fill={errorCount > 0 ? 'rgba(220, 38, 38, 0.07)' : 'rgba(37, 99, 235, 0.07)'}
                                />
                                <text x={AGENT_NODE_W / 2} y={19} textAnchor="middle" className="obs-topo-node-name" {...(wide ? { textLength: nameWidth, lengthAdjust: 'spacingAndGlyphs' } : {})}>{label}</text>
                                <text x={AGENT_NODE_W / 2} y={36} textAnchor="middle" className="obs-topo-node-sub">{tokText || ownedText}</text>
                                <text x={AGENT_NODE_W / 2} y={50} textAnchor="middle" className="obs-topo-node-sub">
                                    {errorCount > 0 ? t('rs.topo.nodeErrors', { count: errorCount }) : t('bv.topo.nodeSubsteps', { substeps: substeps[name] || 0 })}
                                </text>
                            </g>
                        );
                    })}
                    </g>
                </svg>
            </div>
            )}
        </div>
    );
}
