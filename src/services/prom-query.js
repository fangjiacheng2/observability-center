/**
 * 指标取数层 —— 经查询服务（Observability Workflow Query Service）的 metrics 接口整页共享
 * run 级快照（一次 getMetrics 拉全量、按序列名索引，见 loadRunSnapshot），浏览器不再直查 Prometheus。
 * 注意：任一指标查询失败会让快照整体失败，整页指标卡共享同一错误态。
 *
 * 通用入口 fetchMetricRows(metric)：按指标目录（metric-catalog.generated.js）的 card spec 取数，
 * 4 种 shape 统一输出行结构，供 SpecMetricCard（ui/finalized-metric-cards.jsx）渲染：
 *   duration  `_sum`/`_count` 对齐相除得 avg；card.merge 时同类目合并求均、status 分计
 *   count     counter 直读（prom 已含 _total）；按类目分组，status label 拆 splits（堆叠用）
 *   sum       `_sum` 直读（negotiation.rounds：单次观测直读总量，不相除）
 *   value     counter 直读；dynamicCategory 时 >1 取值的 label 动态追加进类目（inference tokens）
 *
 * 行结构：{ service, category: [{ label, value }], value, splits: [{ value, count }] | null,
 *          count, sum, labels }
 *   service  service_name 原始值（配色 / legend 用）
 *   category x 轴类目原始值，顺序 = card.category；value 形态在尾部追加动态维度
 *   value    柱高（duration=avg、count=分组总数、sum/value=末值）
 *   splits   有 status label 时按其取值的分计（单序列/单状态为一项）；堆叠与 tooltip 状态行用
 *   labels   序列全量 label 原始值（分组时同类目多值用 " · " 连接）；tooltip 非类目维度的素材
 * 排序统一字典序（category 值逐段拼接做 code-unit 比较，跨 run、跨环境确定；
 * 不引入任何服务顺序 / 剧情顺序清单）。
 *
 * demo 每 run 启动新 JVM：Prometheus 原始累计值 = 本 run 值（_sum = 本 run 总耗时，
 * _count = 本 run 观测数），序列首样本即终值（累计在首个 60s 导出周期内完成）→
 * 禁用 rate / increase / histogram_quantile（结果恒为 0 或空，已实测）。
 * metric 无 run_id 标签，跨 run 隔离靠服务端按 run 推导的查询窗口
 * （_metric_window 的 run 窗口分支：startedAt-15s ~ startedAt+duration+30s）。
 */

import { t } from '../i18n/index.js';

/** Prometheus 指标保留期（local-storage 栈 compose 的 --storage.tsdb.retention.time=1y，
 *  2026-12-15 起生效）；超期显示「指标已过期」降级提示，不算查询失败。 */
export const METRIC_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Run 级指标快照：一次 getMetrics（不带 metric 过滤）拉回服务端全部指标序列并按
 * 序列名索引，整页指标卡共享 —— 每卡一请求收敛为整页 1 个；
 * 快照带 TTL 缓存（run 数据不可变，60s 仅防进行中 run 追加样本），页签来回切换 /
 * 重选同一 run 直接命中（0 请求）。失败不缓存，下次挂载即重试。
 * windowMin: 0 覆盖 obs-api 默认注入的 5 分钟固定窗 → 服务端 _metric_window 走
 * run 窗口分支（startedAt-15s ~ startedAt+duration+30s）；step 沿用 obs-api 默认 15s。
 * 请求统一经 fetchRunMetrics 发出：详情加载（useCollabTasks loadDetail）与卡片快照
 * 共用同一次 getMetrics——点开详情不再查两遍（原先 loadDetail 一次 windowMin:5、
 * 快照一次 windowMin:0，参数不同缓存不互通）。
 */
const SNAPSHOT_TTL_MS = 60_000;
const snapshotCache = new Map(); // runId → { raw, ts }

/**
 * 发起/复用 run 级 metrics 请求（windowMin: 0），返回原始响应 promise。
 * loadDetail 与 loadRunSnapshot 共用：同一 run 60s 内只发一次。
 */
export function fetchRunMetrics(client, runId) {
    const hit = snapshotCache.get(runId);
    if (hit && Date.now() - hit.ts < SNAPSHOT_TTL_MS) return hit.raw;
    if (snapshotCache.size > 20) snapshotCache.clear();
    const entry = { raw: client.getMetrics(runId, { windowMin: 0 }), ts: Date.now() };
    entry.raw.catch(() => snapshotCache.delete(runId)); // 传输失败不缓存；软错误（res.error）由 loadRunSnapshot 清
    snapshotCache.set(runId, entry);
    return entry.raw;
}

function loadRunSnapshot(client, runId) {
    return fetchRunMetrics(client, runId)
        .then((res) => {
            if (res?.error) throw new Error(res.error?.message || t('rs.query.unavailable'));
            const byMetric = new Map();
            for (const signal of res?.signals || []) {
                if (signal?.metric && !byMetric.has(signal.metric)) byMetric.set(signal.metric, signal.series || []);
            }
            return byMetric;
        })
        .catch((e) => {
            snapshotCache.delete(runId);
            throw e;
        });
}

/**
 * 单指标取数：从 run 快照按序列名取（快照整页共享，见 loadRunSnapshot）。
 * 返回该序列（Prom range 序列；空序列 = 指标存在但无采样）；数据源不可用 /
 * 未返回该指标抛 Error，调用方显示错误态，不静默清零。
 */
export async function fetchSeries(client, runId, metricName) {
    const byMetric = await loadRunSnapshot(client, runId);
    const series = byMetric.get(metricName);
    if (!series) throw new Error(t('rs.query.missing', { name: metricName }));
    return series;
}

const labelKeyOf = (metric) => JSON.stringify(
    Object.entries(metric || {}).filter(([k]) => k !== '__name__').sort(([a], [b]) => a.localeCompare(b)),
);

/** query_range 序列 → values 数组最后一个 [ts, value] 的数值（字符串转数值，空序列/非有限值 null）。 */
const lastValue = (series) => {
    const v = series?.values;
    if (!Array.isArray(v) || !v.length) return null;
    const n = Number(v[v.length - 1][1]);
    // 非有限值（NaN/Infinity，如脏样本、x/0）按缺失处理，避免毒化整卡图表。
    return Number.isFinite(n) ? n : null;
};

/* ---------------- 通用取数：card spec 驱动（4 种 shape） ---------------- */

/** 非维度 label：Prom 序列元数据，不进类目也不进 tooltip。 */
const NON_DIM_LABELS = ['__name__', 'job'];

const catKeyOf = (card, m) => card.category.map((l) => String(m[l] ?? '')).join('|');

/** 动态类目 label：全部序列里 >1 个取值、且不在固定类目内的 label，字典序稳定（inference tokens 口径）。 */
function dynamicDimLabels(card, entries) {
    const valuesByLabel = new Map();
    for (const e of entries) {
        for (const [k, v] of Object.entries(e.m || {})) {
            if (card.category.includes(k) || NON_DIM_LABELS.includes(k)) continue;
            if (!valuesByLabel.has(k)) valuesByLabel.set(k, new Set());
            valuesByLabel.get(k).add(String(v));
        }
    }
    return [...valuesByLabel.entries()].filter(([, vs]) => vs.size > 1).map(([k]) => k).sort();
}

/**
 * 行组装：category 按 spec 顺序取原始值（dims 动态维度追加在尾部）；
 * labels = 非类目、非状态 label 的取值（分组多值用 " · " 连接，供 tooltip）。
 */
function makeRow(card, m, { value, count = null, sum = null, splits = null, dims = [] }, groupLabels = null) {
    const category = card.category.map((l) => ({ label: l, value: String(m[l] ?? '') }));
    for (const l of dims) category.push({ label: l, value: String(m[l] ?? '') });
    const labels = {};
    const src = groupLabels
        || Object.fromEntries(Object.entries(m || {}).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, new Set([String(v)])]));
    for (const [k, values] of Object.entries(src)) {
        if (card.category.includes(k) || k === card.status || NON_DIM_LABELS.includes(k)) continue;
        labels[k] = [...values].join(' · ');
    }
    return { service: m.service_name || '(unknown)', category, value, count, sum, splits, labels };
}

/** 同组序列的 label 取值收集（tooltip 合并用）：label → Set(取值)。 */
function collectLabelValues(groupEntries) {
    const out = {};
    for (const e of groupEntries) {
        for (const [k, v] of Object.entries(e.m || {})) {
            if (v === '' || v == null) continue;
            (out[k] ||= new Set()).add(String(v));
        }
    }
    return out;
}

/** 状态分计：按 status label 取值聚合 count（堆叠与 tooltip 状态行的统一素材）。 */
function statusSplits(card, entries) {
    if (!card.status) return null;
    const byStatus = new Map();
    for (const e of entries) {
        const sv = String(e.m[card.status] ?? '(unknown)');
        byStatus.set(sv, (byStatus.get(sv) || 0) + (e.count ?? e.value));
    }
    return [...byStatus.entries()].map(([value, count]) => ({ value, count }));
}

/** 字典序（code-unit 比较，不用 localeCompare，跨环境确定）。 */
const byCategory = (a, b) => {
    const ka = a.category.map((c) => c.value).join('|');
    const kb = b.category.map((c) => c.value).join('|');
    return ka < kb ? -1 : ka > kb ? 1 : 0;
};

/**
 * 通用指标取数：按 metric.card 的 shape 从 run 快照取数并输出统一行结构（见头注释）。
 * 数据源不可用 / 未返回该指标抛 Error（useRunMetric 显示错误态）；空序列 → []（调用方显示
 * 「本 run 无此指标观测」降级）。
 */
export async function fetchMetricRows(client, runId, metric) {
    const { card, prom } = metric;

    if (card.shape === 'duration') {
        const [sums, counts] = await Promise.all([
            fetchSeries(client, runId, `${prom}_sum`),
            fetchSeries(client, runId, `${prom}_count`),
        ]);
        const sumByKey = new Map(sums.map((r) => [labelKeyOf(r.metric), lastValue(r)]));
        const entries = [];
        for (const r of counts) {
            const count = lastValue(r);
            const sum = sumByKey.get(labelKeyOf(r.metric));
            if (!count || sum == null) continue;
            entries.push({ m: r.metric || {}, count, sum, value: sum / count });
        }
        if (!card.merge) {
            // 逐序列一柱（每序列 count/sum 已对齐；柱值即该序列均值）
            return entries
                .map((e) => makeRow(card, e.m, { value: e.value, count: e.count, sum: e.sum, splits: statusSplits(card, [e]) }))
                .sort(byCategory);
        }
        // 同类目多序列合并：count/sum 相加求均；label 多值连接、status 分计供 tooltip
        const groups = new Map();
        for (const e of entries) {
            const key = catKeyOf(card, e.m);
            (groups.get(key) || groups.set(key, []).get(key)).push(e);
        }
        return [...groups.values()].map((groupEntries) => {
            const count = groupEntries.reduce((a, e) => a + e.count, 0);
            const sum = groupEntries.reduce((a, e) => a + e.sum, 0);
            return makeRow(card, groupEntries[0].m, {
                value: count > 0 ? sum / count : 0,
                count,
                sum,
                splits: statusSplits(card, groupEntries),
            }, collectLabelValues(groupEntries));
        }).sort(byCategory);
    }

    if (card.shape === 'sum') {
        // `_sum` 直读：单次观测直读总量（negotiation.rounds 口径），不相除
        const series = await fetchSeries(client, runId, `${prom}_sum`);
        const entries = [];
        for (const r of series) {
            const v = lastValue(r);
            if (v == null) continue;
            entries.push({ m: r.metric || {}, value: v });
        }
        return entries
            .map((e) => makeRow(card, e.m, { value: e.value, splits: statusSplits(card, [e]) }))
            .sort(byCategory);
    }

    // count / value：counter 直读（prom 已含 _total）
    const series = await fetchSeries(client, runId, prom);
    const entries = [];
    for (const r of series) {
        const v = lastValue(r);
        if (!v) continue;
        entries.push({ m: r.metric || {}, value: v });
    }

    if (card.shape === 'value') {
        // 逐序列直读；dynamicCategory 时 >1 取值的 label 动态追加进类目
        const dims = card.dynamicCategory ? dynamicDimLabels(card, entries) : [];
        return entries
            .map((e) => makeRow(card, e.m, { value: e.value, splits: statusSplits(card, [e]), dims }))
            .sort(byCategory);
    }

    // count：按类目分组（类目唯一时即逐序列），柱高 = 总次数，status 拆 splits 供堆叠
    const groups = new Map();
    for (const e of entries) {
        const key = catKeyOf(card, e.m);
        (groups.get(key) || groups.set(key, []).get(key)).push(e);
    }
    return [...groups.values()].map((groupEntries) => makeRow(card, groupEntries[0].m, {
        value: groupEntries.reduce((a, e) => a + e.value, 0),
        splits: statusSplits(card, groupEntries),
    }, collectLabelValues(groupEntries))).sort(byCategory);
}

/* ---------------- native 直方图数据层（三分类展示，docs/指标展示设计.md §3/§4） ---------------- */

/**
 * native 直方图取数：按 prom 基名从 run 快照取 series，解析最后一个 histogram 样本。
 * 12-08 起整条直方图单序列（native），count/sum/buckets 都在 series 的 histograms 字段；
 * classic _sum/_count/_bucket 序列已不存在（勿再拼后缀名取数）。
 * 返回每序列 { m: labels, count, sum, buckets: [{ lower, upper, count }] }；空序列 → []。
 */
export async function fetchMetricHistograms(client, runId, metric) {
    const series = await fetchSeries(client, runId, metric.prom);
    const out = [];
    for (const r of series) {
        const samples = r?.histograms;
        if (!Array.isArray(samples) || !samples.length) continue;
        const h = samples[samples.length - 1][1] || {};
        const buckets = (h.buckets || [])
            .map((b) => ({ lower: Number(b[1]), upper: Number(b[2]), count: Number(b[3]) }))
            .filter((b) => Number.isFinite(b.lower) && b.lower > 0
                && Number.isFinite(b.upper) && Number.isFinite(b.count) && b.count > 0);
        out.push({ m: r.metric || {}, count: Number(h.count) || 0, sum: Number(h.sum) || 0, buckets });
    }
    return out;
}

/** counter 序列直读（count 类角色分配用）：每序列 { m, value }，空/非有限值剔除。 */
export async function fetchMetricSeries(client, runId, metric) {
    const series = await fetchSeries(client, runId, metric.prom);
    const out = [];
    for (const r of series) {
        const v = lastValue(r);
        if (v == null) continue;
        out.push({ m: r.metric || {}, value: v });
    }
    return out;
}

/**
 * native 桶 → 统一显示网格（min-scale 归并，设计 §4.2）。
 * 格宽 = 全部桶 log2 宽度的最大值（= 最粗流的单桶宽；scale 每流自适应、实测同 run 内
 * 5 与 8 并存）。网格嵌套（2^(k/32)=2^(8k/256)）→ 细桶完整落在唯一粗格内，
 * floor(log2(lower)/格宽) 归格为无损合并。fixedWidth 传入时用全局格宽（跨组同网格）。
 * bucketsList: [{lower,upper,count}][]；返回 { width, cells: Map(idx→count) }（idx 升序遍历）。
 */
export function bucketGridCells(bucketsList, fixedWidth) {
    const all = [];
    for (const list of bucketsList) for (const b of list || []) all.push(b);
    if (!all.length) return { width: fixedWidth || 0, cells: new Map() };
    let width = fixedWidth ?? 0;
    if (fixedWidth == null) {
        for (const b of all) width = Math.max(width, Math.log2(b.upper / b.lower));
    }
    const cells = new Map();
    if (!(width > 0)) {
        for (const b of all) cells.set(b.lower, (cells.get(b.lower) || 0) + b.count);
        return { width: 0, cells };
    }
    for (const b of all) {
        const idx = Math.floor(Math.log2(b.lower) / width);
        cells.set(idx, (cells.get(idx) || 0) + b.count);
    }
    return { width, cells };
}

/** 网格 idx → 显示下边界（width=0 时 idx 即数值本身）。 */
export const gridLower = (idx, width) => (width > 0 ? Math.pow(2, idx * width) : idx);

/* ---------------- count 视图聚合（三分类 CountBody 纯逻辑，供单测锚定） ---------------- */

/** 维度取值：label 缺失 → MISSING 占位（展示层同一口径）。 */
export const MISSING = '__missing__';
export const dimValue = (m, label) => String((m || {})[label] ?? MISSING);

/** 级联收敛：按 dims 顺序取值域并逐维过滤（userSel 失效时取联动后第一个值）。
 *  dims 只传筛选维度——行/列维度不参与收敛，取值域完整保留（设计 §4.3，热力图形态的前提）。 */
export function cascadePool(entries, dims, userSel = {}) {
    const domains = [];
    let pool = entries;
    for (const label of dims) {
        const values = [...new Set(pool.map((e) => dimValue(e.m, label)))].sort();
        const chosen = values.includes(userSel[label]) ? userSel[label] : values[0];
        domains.push({ label, values, value: chosen });
        pool = pool.filter((e) => dimValue(e.m, label) === chosen);
    }
    return { domains, filtered: pool };
}

/** count 网格：级联切片上按行/列维度聚合本体值。
 *  rowLabel 缺省 → 单行（MISSING）；colLabel 缺省 → colKeys=[null]（柱状图分支）。 */
export function countGrid(filtered, rowLabel, colLabel) {
    const rowKeys = [...new Set(filtered.map((e) => (rowLabel ? dimValue(e.m, rowLabel) : MISSING)))].sort();
    const colKeys = colLabel ? [...new Set(filtered.map((e) => dimValue(e.m, colLabel)))].sort() : [null];
    const cellMap = new Map();
    const rowTotals = new Map();
    for (const e of filtered) {
        const rk = rowLabel ? dimValue(e.m, rowLabel) : MISSING;
        const ck = colLabel ? dimValue(e.m, colLabel) : null;
        const key = `${rk}|${ck}`;
        cellMap.set(key, (cellMap.get(key) || 0) + e.value);
        rowTotals.set(rk, (rowTotals.get(rk) || 0) + e.value);
    }
    return { rowKeys, colKeys, cellMap, rowTotals };
}

/* ---------------- workflow 周期窗口直方图（/api/v1/observability/metrics/window） ---------------- */

const WINDOW_TTL_MS = 60_000;
const windowCache = new Map(); // 键含周期键 → { promise, ts }

/**
 * workflow.count 的周期窗口分布：跨全部服务（后端已支持，dimensions 含 service_name
 * 但不消费），groups 按 (type, status) 聚合。from/to 由调用方按周期日历边界计算
 * （lib/period.js 的 periodBounds）；超 24h 跨度由服务端按日切片聚合，请求超时放宽到 60s。
 * 缓存键带 periodKey（过去周期 to 固定天然稳定；当前周期 to=now 随时间移动，60s TTL
 * 防重复打）；失败清键重试。解析逻辑在 parseWindowCounts（供单测锚定）。返回
 * { from, to, types, statuses, cells }（cells: Map<'type|status' → count>）。
 */
export async function fetchWorkflowWindowCounts(client, { typeLabel, statusLabel, from, to, periodKey }) {
    const key = `workflow-count|${periodKey}`;
    const hit = windowCache.get(key);
    if (hit && Date.now() - hit.ts < WINDOW_TTL_MS) return hit.promise;
    const spanMs = to - from;
    const opts = spanMs > 24 * 3600 * 1000 ? { timeoutMs: 60_000 } : undefined;
    const entry = { promise: null, ts: Date.now() };
    entry.promise = client.getMetricWindow({ metric: 'workflowCount', from: from.toISOString(), to: to.toISOString() }, opts)
        .then((res) => {
            if (res?.error) throw new Error(res.error?.message || t('rs.query.unavailable'));
            const parsed = parseWindowCounts(res, { typeLabel, statusLabel });
            return { ...parsed, from: parsed.from || from.toISOString(), to: parsed.to || to.toISOString() };
        })
        .catch((e) => {
            windowCache.delete(key);
            throw e;
        });
    windowCache.set(key, entry);
    return entry.promise;
}

/** parseWindowCounts：/metrics/window（counter 形态）→ 热力图素材。
 *  groups 按 (typeLabel, statusLabel) 聚合：value 为 null 的组（overlapping_lifecycles 等）
 *  跳过，非有限值丢弃（不让 NaN 入 cells）；type / status 缺失的组跳过。 */
export function parseWindowCounts(res, { typeLabel, statusLabel }) {
    const types = new Set();
    const statuses = new Set();
    const cells = new Map();
    for (const g of res?.groups || []) {
        const type = g?.dimensions?.[typeLabel];
        const status = g?.dimensions?.[statusLabel];
        if (type == null || status == null || g?.value == null) continue;
        const value = Number(g.value);
        if (!Number.isFinite(value)) continue;
        types.add(type);
        statuses.add(status);
        const k = `${type}|${status}`;
        cells.set(k, (cells.get(k) || 0) + value);
    }
    return { from: res?.window?.from, to: res?.window?.to, types: [...types].sort(), statuses: [...statuses].sort(), cells };
}

/**
 * workflow.duration 的周期窗口统计：groups 按 typeLabel 过滤、跨组求和。
 * 解析逻辑在 parseWindowHistogram（供单测锚定）。返回
 * { from, to, count, sum, buckets: [{lower, upper, count}, ...] | null }；
 * buckets 为 null = 接口未返回桶（窗口桶差值未覆盖 / 组内桶全无效），或任一
 * count>0 的组未贡献有效桶（部分缺桶，画直方图会缺执行）——调用方都降级为统计行。
 * service 可选：展示层传（24h 区块根卡上下文）；资源基线检测不传（跨全部服务，
 * 与本次值跨服务口径对齐，窗口查询服务端已支持：window_metrics.py all_services 分支）。
 * anchor 缺省 = now；详情页/检测层传本次 run 的 startedAt（run 锚定 = 本次执行前 24h，
 * 业界口径：基线只用被评估时点之前的数据，防未来泄漏掩盖全体回归）。
 * 线上桶格式（query-service /metrics/window 实测）：{lower, upper, count} 对象，
 * lower/upper 为字符串数值（全精度 float），boundary 忽略。
 * 两种窗口口径（互斥传参）：
 *  - 周期窗口（展示层）：from/to 由调用方按周期日历边界计算（lib/period.js 的
 *    periodBounds），缓存键带 periodKey；超 24h 跨度由服务端按日切片聚合，请求
 *    超时放宽到 60s；60s TTL。
 *  - run 锚定 24h（检测层，useAnomalyBaseline）：anchor = 本次 run 的 startedAt
 *    （run 锚定 = 本次执行前 24h，业界口径：基线只用被评估时点之前的数据，防未来
 *    泄漏掩盖全体回归）；缓存键含锚点时刻；60s TTL（该查询回看 24h + 1h 基线，
 *    比 run 快照重，避免逐卡重复打）。
 */
export async function fetchWorkflowWindowHistogram(client, { service, type, typeLabel, windowMs = 24 * 3600 * 1000, anchor, from, to, periodKey }) {
    if (anchor) { to = new Date(anchor); from = new Date(to.getTime() - windowMs); }
    const key = anchor ? `${service || ''}|${type}|${to.toISOString()}` : `${service}|${type}|${periodKey}`;
    const hit = windowCache.get(key);
    if (hit && Date.now() - hit.ts < WINDOW_TTL_MS) return hit.promise;
    const spanMs = to - from;
    const opts = spanMs > 24 * 3600 * 1000 ? { timeoutMs: 60_000 } : undefined;
    const entry = { promise: null, ts: Date.now() };
    entry.promise = client.getMetricWindow({ ...(service ? { service } : {}), metric: 'workflowDuration', from: from.toISOString(), to: to.toISOString() }, opts)
        .then((res) => {
            if (res?.error) throw new Error(res.error?.message || t('rs.query.unavailable'));
            const parsed = parseWindowHistogram(res, { type, typeLabel });
            return { ...parsed, from: parsed.from || from.toISOString(), to: parsed.to || to.toISOString() };
        })
        .catch((e) => {
            windowCache.delete(key);
            throw e;
        });
    windowCache.set(key, entry);
    return entry.promise;
}

/** parseWindowHistogram：/metrics/window（histogram 形态）→ 24h 直方图素材。
 *  groups 按 typeLabel === type 过滤同类型组，跨组求和 count / sum、桶按
 *  `${lower}|${upper}` 键归并计数（对象桶 + Number() 收敛字符串数值，非有限值丢弃）。
 *  count>0 的组若未贡献有效桶（后端桶质量出问题时 count/sum 照常返回），整体降级
 *  buckets 为 null——避免用部分桶画出缺执行的直方图；count/sum 仍全量供统计行。 */
export function parseWindowHistogram(res, { type, typeLabel }) {
    const groups = (res?.groups || []).filter((g) => g?.dimensions?.[typeLabel] === type);
    let count = 0;
    let sum = 0;
    let partial = false; // 有 count>0 的组未贡献有效桶
    const bucketMap = new Map(); // `${lower}|${upper}` → count
    for (const g of groups) {
        if (g.count == null) continue; // overlapping_lifecycles 等无效组
        count += Number(g.count) || 0;
        sum += Number(g.sum) || 0;
        let contributed = false;
        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
            const lower = Number(b?.lower);
            const upper = Number(b?.upper);
            const c = Number(b?.count);
            if (Number.isFinite(lower) && Number.isFinite(upper) && Number.isFinite(c)) {
                const k = `${lower}|${upper}`;
                bucketMap.set(k, (bucketMap.get(k) || 0) + c);
                if (c > 0) contributed = true;
            }
        }
        if (Number(g.count) > 0 && !contributed) partial = true;
    }
    const buckets = bucketMap.size && !partial
        ? [...bucketMap.entries()].map(([k, c]) => { const [lower, upper] = k.split('|').map(Number); return { lower, upper, count: c }; })
        : null;
    return { from: res?.window?.from, to: res?.window?.to, count, sum, buckets };
}

/** 24h 直方图定位本 run 值所在列：先找包含值的桶、再按桶下界映射列 idx
 *  （与 bucketGridCells 的键同口径）。不能按值直算 floor(log2(v)/width)：
 *  桶宽 = 网格宽时桶可跨列边界，值直算会落到下一列（实测 174311ms 落在
 *  [174172,174644) 桶内，直算 idx 比桶下界的 idx 大 1）。
 *  返回列 idx；不在任何桶内 / width=0 / markValue 非正 → null（调用方再判 cells.has）。 */
export function markColumnIndex(buckets, markValue, width) {
    if (!(markValue > 0) || !(width > 0)) return null;
    const b = (buckets || []).find((x) => x.lower <= markValue && markValue < x.upper);
    return b ? Math.floor(Math.log2(b.lower) / width) : null;
}

/* ---------------- token 资源基线取数（对称口径，docs/异常识别设计方案.md §4） ---------------- */

/** run 快照 token 两序列名（= 指标目录 inference tokens 两卡同源，metric-map.js）。 */
const TOKEN_IN_PROM = 'gen_ai_client_inference_usage_input_tokens_total';
const TOKEN_OUT_PROM = 'gen_ai_client_inference_usage_output_tokens_total';

/**
 * 本次 run 的 metric 内部侧 token 总量：快照 input/output 两序列 lastValue 跨序列加总
 * （与指标卡同源，走 loadRunSnapshot 的 60s TTL 快照，不新增请求）。
 * 指标未返回时抛 Error，调用方（useAnomalyBaseline）将 token 症状降级为未检测。
 */
export async function fetchRunTokenTotal(client, runId) {
    const [ins, outs] = await Promise.all([
        fetchSeries(client, runId, TOKEN_IN_PROM),
        fetchSeries(client, runId, TOKEN_OUT_PROM),
    ]);
    const sum = (series) => series.reduce((a, r) => a + (lastValue(r) || 0), 0);
    return sum(ins) + sum(outs);
}

/** 列表 items[].tokens 单条求和（client/server × input/output，列表页 sumListTokens 同口径）；
 *  无任何数字字段（tokens 缺失 / 全 null）→ null（数据缺口，调用方整体降级）。
 *  单侧/单方向缺数字是正常形态（服务端按 span kind 归账，未见即 null，repository.py:162-183）。 */
function itemTokenTotal(tokens) {
    if (!tokens || typeof tokens !== 'object') return null;
    let total = 0;
    let seen = false;
    for (const side of ['client', 'server']) {
        const acc = tokens[side];
        if (!acc || typeof acc !== 'object') continue;
        for (const kind of ['input', 'output']) {
            const v = acc[kind];
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;
            total += v;
            seen = true;
        }
    }
    return seen ? total : null;
}

/** 列表翻页拉全窗口内 run（服务端 from/to 过滤 + cursor 分页，service.py:34-37, 57-65；
 *  单页 limit 100，安全上限 10 页防死循环）。items[].tokens 为 trace 协议账（服务端逐 run
 *  enrich 自其 trace，repository.py enrich_workflow_summary）。 */
async function fetchWindowRuns(client, from, to) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
        const res = await client.listWorkflows({
            from, to, limit: 100, sort: 'startedAt', order: 'desc', ...(cursor ? { cursor } : {}),
        });
        items.push(...(Array.isArray(res?.items) ? res.items : []));
        cursor = res?.nextCursor || null;
        if (!cursor) break;
    }
    return items;
}

/**
 * token 基线取数（B 档口径：同类型已完成成员 + 批量逐 run metric）：
 *  - 窗口 = [anchor-windowMs, anchor)（anchor = 本次 run 的 startedAt；缺省 now）：
 *    本次 run 不进自己的基线（excludeRunId 显式跳过）
 *  - 骨架成员 = 窗口内列表筛 workflowType === type（同类型）且 completedAt =
 *    startedAt + durationMs <= anchor（已完成，与 duration 路的样本时间戳口径
 *    对齐：成员全部 counter 样本落在窗口内，max_over_time 取终值无截断）且
 *    status !== 'running'（running 的 durationMs 是移动靶，时间过滤会被穿透）
 *  - 两账同骨架：trace 账 Σ 有效成员 items[].tokens；metric 账走批量端点
 *    getRunMetricTokens（label 正则锁成员 runIds，评估时刻 anchor），端点结果
 *    缺失的成员记 0（failed run 的 counter 出生即死亡、metric 侧结构性盲区），
 *    分母不减——两账骨架必须一致
 *  - tokens 非数字的成员（trace 观测失败，如快速连跑丢遥测的 run）剔除：
 *    观测失败的成员留在分母会把均值拉向 0（假均值）；剔除后分母 = 有效成员数，
 *    仍不足 MIN_RUNS 由调用方 judgeTokenBaseline 拦截（runs < 3 → skipped）——
 *    个别观测失败剔掉继续，系统性失败（Jaeger 全挂剔光）自然降级
 *  - runs < MIN_RUNS（判定层常量）由调用方 judgeTokenBaseline 拦截，此处原样返回
 *  - 有效成员为空时不调批量端点（端点对空数组 400）
 * 返回 { runs, traceTokens, metricTokens }（两账相加在调用方；两账口径见 useAnomalyBaseline）
 * 或 null（未检测）。60s TTL 缓存，key 独立于展示层窗口缓存。
 */
export async function fetchTokenBaseline(client, { type, windowMs = 24 * 3600 * 1000, anchor, excludeRunId } = {}) {
    const to = anchor ? new Date(anchor) : new Date();
    const key = `token-baseline|${type}|${to.toISOString()}`;
    const hit = windowCache.get(key);
    if (hit && Date.now() - hit.ts < WINDOW_TTL_MS) return hit.promise;
    const from = new Date(to.getTime() - windowMs);
    const entry = { promise: null, ts: Date.now() };
    entry.promise = (async () => {
        const items = await fetchWindowRuns(client, from.toISOString(), to.toISOString());
        const anchorMs = to.getTime();
        const fromMs = from.getTime();
        const excluded = { 他类型: 0, running: 0, 未完成: 0, 自身: 0, 无效时间: 0, 缺trace: 0 };
        const members = items.filter((it) => {
            if (it.workflowType !== type) { excluded.他类型++; return false; }
            if (excludeRunId && it.runId === excludeRunId) { excluded.自身++; return false; }
            if (it.status === 'running') { excluded.running++; return false; }
            const startedMs = new Date(it.startedAt).getTime();
            if (!Number.isFinite(startedMs)) { excluded.无效时间++; return false; }
            if (startedMs < fromMs) { excluded.未完成++; return false; }
            if (startedMs + (Number(it.durationMs) || 0) > anchorMs) { excluded.未完成++; return false; }
            return true;
        });
        // tokens 非数字的成员剔除（trace 不可得：观测失败或超 Jaeger 查询窗）：剔掉继续，
        // 有效数不足由判定层拦截。
        const valid = [];
        for (const it of members) {
            const tokens = itemTokenTotal(it.tokens);
            if (tokens == null) { excluded.缺trace++; continue; }
            valid.push({ runId: it.runId, tokens });
        }
        // eslint-disable-next-line no-console -- 基线骨架诊断（F12 验证用）：窗口口径 B 档
        // 的成员筛选结果，排查"基线为什么是 N 个/均值为什么是这个"看这里。
        console.info('[anomaly] token 基线骨架', {
            窗口: `${from.toISOString()} ~ ${to.toISOString()}`,
            列表总数: items.length,
            骨架成员: members.length,
            有效成员: valid.length,
            筛掉: excluded,
            成员示例: valid.slice(0, 8).map((v) => v.runId),
        });
        const traceTokens = valid.reduce((a, v) => a + v.tokens, 0);
        let metricTokens = 0;
        if (valid.length) {
            const runIds = valid.map((v) => v.runId);
            const batch = await client.getRunMetricTokens(runIds, from.toISOString(), to.toISOString());
            if (batch?.error) throw new Error(batch.error?.message || t('rs.query.unavailable')); // 软错误（Prometheus 不可用）降级为未检测，不把 metric 账记 0 拉低基线
            const missing = runIds.filter((id) => !batch?.runs?.[id]);
            // eslint-disable-next-line no-console -- metric 批量诊断（F12 验证用）：端点往返
            // 与缺失成员（failed run 的 counter 出生即死亡，metric 侧结构性盲区 → 记 0）。
            console.info('[anomaly] token metric 批量', {
                请求: runIds.length,
                返回: runIds.length - missing.length,
                缺失: missing,
            });
            for (const id of runIds) {
                const tokens = batch?.runs?.[id];
                if (tokens) metricTokens += (tokens.inputTokens || 0) + (tokens.outputTokens || 0);
            }
        }
        return { runs: valid.length, traceTokens, metricTokens };
    })().catch((e) => {
        windowCache.delete(key);
        throw e;
    });
    windowCache.set(key, entry);
    return entry.promise;
}

/* ---------------- 维度视图纯逻辑（三分类 metric-views 共用，供单测锚定） ---------------- */

/** catalog 属性白名单（Prom label 归一化）：otel 点名 → 下划线名，与 gen-catalog
 *  推导 views.dropdowns 的 label 同口径；视图层据此滤掉 Collector/SDK 注入的
 *  __name__/job/service_name/instance/otel_* 等非业务标签。 */
export function attrWhitelist(metric) {
    return (metric.attributes || []).map((a) => String(a.otel || '').replace(/\./g, '_'));
}

/** 维度 tab 标签：catalog 属性短名剥 gen_ai. 前缀并截到末两段（如 operation.name、policy.operation），
 *  避免 tokens 这类 5~6 维卡在窄 tab 下全部截断成 gen_ai…；缺省回退 Prom label。 */
export function dimTabLabel(metric, label) {
    const attr = (metric.attributes || []).find((a) => String(a.otel || '').replace(/\./g, '_') === label);
    let key = attr?.key || label;
    key = key.replace(/^gen_ai\./, '');
    const segs = key.split('.');
    if (segs.length > 2) key = segs.slice(-2).join('.');
    return key;
}

/** 桶列头：下边界显示层取整（数据不动，设计 §4.2）。 */
export function bucketHeader(lower) {
    const num = lower >= 10000 ? `${Math.round(lower / 1000)}k` : lower >= 100 ? Math.round(lower) : lower >= 1 ? Math.round(lower * 10) / 10 : Number(lower.toPrecision(3));
    return `≥${num}`;
}

/** 显示网格列数上限（柱图可读性，超出则继续粗化归并）。 */
const MAX_COLS = 10;

/**
 * 显示网格：bucketGridCells（min-scale 归并）之上逐级粗化。
 * 粗化 = 格宽 ×2（native 网格族降一档，2^(k/32) 与 2^(k/16) 边界嵌套），
 * 归并即相邻格计数相加——无损、确定性、跨 run 稳定。
 * 条件 = 列数超上限，或相邻列显示标签重复：bucketHeader 是绝对取整粒度（小于 1 时保留 3 位有效数字），
 * 而桶下界是等比数列；数据集中时桶距小于取整粒度，多个真实不同的下界会显示成同一个数
 * （如 ≥0.2 ×4），此时继续翻倍桶距直到标签互不相同。
 */
export function displayGrid(bucketsList) {
    let { width, cells } = bucketGridCells(bucketsList);
    if (width > 0) {
        const dup = () => {
            const idxs = [...cells.keys()].sort((a, b) => a - b);
            return idxs.some((v, i) => i > 0 && bucketHeader(gridLower(v, width)) === bucketHeader(gridLower(idxs[i - 1], width)));
        };
        let guard = 0;
        while ((cells.size > MAX_COLS || dup()) && width < 8 && guard++ < 8) {
            width *= 2;
            cells = bucketGridCells(bucketsList, width).cells;
        }
    }
    return { width, cells };
}

/** 维度聚合：按 label 分组到桶网格（键 = 维度取值，值 = 桶列 idx → 计数）。
 *  （原 HeatTab/StatusTab 分组逻辑合一，直方图形态消费。） */
export function groupByDim(rows, label, width) {
    const g = new Map();
    for (const r of rows) {
        const key = dimValue(r.m, label);
        const cells = g.get(key) || new Map();
        for (const b of r.buckets) {
            const idx = Math.floor(Math.log2(b.lower) / (width || 1));
            cells.set(idx, (cells.get(idx) || 0) + b.count);
        }
        g.set(key, cells);
    }
    return g;
}
