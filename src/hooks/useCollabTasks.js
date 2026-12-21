import { useCallback, useRef, useState } from 'react';
import { getObsConfig, isObsApiConfigured, loadRuntimeConfig } from '../lib/config';
import { createObsClient } from '../services/obs-api';
import { buildCharts, buildListMeta, buildListTask, buildTask } from '../services/obs-adapter';
import { fetchRunMetrics } from '../services/prom-query';

// 单次加载的运行条数上限：防止接口异常（游标不前进）时无限翻页
const MAX_LIST_ROWS = 5000;

/**
 * 数据源 Hook。
 *
 * 已配置查询服务（见 lib/config.js）时走真实接口：列表用 listWorkflows，
 * 选中某个 run 后再并行拉 detail / trace / logs / metrics 四个接口组装成 task。
 * 未配置时回退到内置模拟数据（静态 JSON），行为与之前一致。
 *
 * 是否"已配置"取决于部署期配置文件 runtime-config.json（异步加载），
 * 所以首次 reload 会先等配置加载完成，再决定走哪条路径。
 */
export function useCollabTasks() {
    // 先按"未配置"渲染，等配置文件加载完再定数据源——避免把本该走 API 的环境闪一下 mock 数据
    const [state, setState] = useState({ loading: true, error: null, dataset: null, source: null });
    const [detail, setDetail] = useState({ loading: false, error: null, task: null, id: null });
    const seq = useRef(0);
    // 列表的时间窗口：{ from, to } 为日期，timeZoneOffset 为时区偏移，起点包含、终点不包含；由列表页按周期设置
    const rangeRef = useRef(null);

    const reload = useCallback(async () => {
        const my = ++seq.current;
        setState((s) => ({ ...s, loading: true, error: null }));
        try {
            await loadRuntimeConfig();                 // 404 = 未接入，内部已静默处理
            if (my !== seq.current) return;
            if (!isObsApiConfigured()) {
                const { resolveDataUrl } = await import('../lib/urls');
                const r = await fetch(resolveDataUrl(), { cache: 'no-store' });
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                const dataset = await r.json();
                if (my !== seq.current) return;
                setState({ loading: false, error: null, dataset, source: 'mock' });
                return;
            }
            const cfg = getObsConfig();
            const client = createObsClient(cfg);
            // 先标记数据源：即使请求失败，UI 也能如实显示「查询服务 · 连接失败」，而不是误报成模拟数据
            setState((s) => ({ ...s, source: 'api' }));
            // 时间窗口由列表页按周期设置；接口按页返回，沿 nextCursor 继续取，直到窗口内的运行取完
            const query = { limit: cfg.listLimit, ...rangeRef.current };
            const items = [];
            const seen = new Set();
            let list = null;
            let cursor = null;
            do {
                list = await client.listWorkflows(cursor ? { ...query, cursor } : query);
                if (my !== seq.current) return;
                items.push(...(list.items || []));
                cursor = list.nextCursor || null;
            } while (cursor && !seen.has(cursor) && items.length < MAX_LIST_ROWS && seen.add(cursor));
            const meta = buildListMeta(list);
            // 列表页只需要摘要；详情在用户选中后再拉
            const tasks = items.map(buildListTask);
            setState({
                loading: false, error: null, source: 'api',
                dataset: {
                    // 列表页"数据源"提示：API 模式必须显式给出，否则会回退成 'simulated' 误导
                    source: list.meta?.source || 'query-service',
                    shape: list.meta?.dataset || '',
                    tasks, ...meta, meta: list.meta || {}, nextCursor: cursor,
                },
            });
        } catch (e) {
            if (my !== seq.current) return;
            setState((s) => ({ ...s, loading: false, error: e?.message || String(e) }));
        }
    }, []);

    // 设置列表的时间窗口并重新加载；窗口没有变化时不重复请求（例如从详情页返回列表）。
    // 页面首次打开也由列表页在这里触发加载
    const setRange = useCallback((range) => {
        const current = rangeRef.current;
        if (current && ['from', 'to', 'timeZoneOffset'].every((key) => current[key] === range[key])) return;
        rangeRef.current = range;
        reload();
    }, [reload]);

    /**
     * 拉取某个运行的详情（trace / logs / metrics 并行）。标识用 traceId（每次执行的 trace 唯一）。
     * metrics 走 run 窗口（windowMin:0）并经 fetchRunMetrics 预填指标卡快照缓存：
     * 页面渲染后卡片 0 请求直接取数，不再发第二次 metrics 查询。
     * 预取缓存键必须用 runId（卡片 useRunMetric 取 task.runId 查缓存），故由调用方
     * 一并传入；列表行缺 runId 时退回 traceId（缓存不命中，卡片会再查一次，同旧行为）。
     */
    const loadDetail = useCallback(async (id, prefetchRunId) => {
        const my = ++seq.current;
        setDetail({ loading: true, error: null, task: null, id });
        if (!isObsApiConfigured()) {
            // 模拟数据：task 已整体在 dataset 里，由调用方直接取用
            setDetail({ loading: false, error: null, task: null, id });
            return;
        }
        try {
            const cfg = getObsConfig();
            const client = createObsClient(cfg);
            const [summary, trace, logs, metrics] = await Promise.all([
                client.getWorkflow(id),
                client.getTrace(id),
                client.getLogs(id, { limit: 200 }),
                fetchRunMetrics(client, prefetchRunId || id),
            ]);
            if (my !== seq.current) return;
            const task = buildTask(summary, trace, logs, metrics);
            const charts = buildCharts(metrics?.signals);
            setDetail({ loading: false, error: null, task, id, charts, metricsMeta: {
                collection: metrics?.collection, summary: metrics?.summary,
                partial: metrics?.partial, sourceStatus: metrics?.sourceStatus,
            } });
        } catch (e) {
            if (my !== seq.current) return;
            setDetail({ loading: false, error: e?.message || String(e), task: null, id });
        }
    }, []);

    return { ...state, reload, setRange, detail, loadDetail };
}
