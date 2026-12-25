/**
 * Observability Workflow Query Service —— 纯 HTTP 客户端。
 *
 * 只认 baseUrl（由 lib/config.js 提供），不包含任何环境信息。
 * 所有方法返回解析后的 JSON；HTTP 错误与非 2xx 抛 ApiError。
 */
import { t } from '../i18n/index.js';

export class ApiError extends Error {
    constructor(message, { status, path, cause } = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status ?? null;
        this.path = path ?? null;
        this.cause = cause ?? null;
    }
}

/** 把相对路径拼到 baseUrl 后，保证只有一个斜杠。 */
export function joinUrl(baseUrl, path) {
    return `${String(baseUrl || '').replace(/\/+$/, '')}/${String(path || '').replace(/^\/+/, '')}`;
}

async function request(baseUrl, path, { method = 'GET', body, timeoutMs = 20000, fetchImpl, signal } = {}) {
    // baseUrl 允许为空字符串 = 与门户同源（走门户 nginx 反代）；只有 null/undefined/非字符串才算未配置。
    if (baseUrl === null || baseUrl === undefined || typeof baseUrl !== 'string') {
        throw new ApiError(t('rs.api.noBaseUrl'), { path });
    }
    const doFetch = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!doFetch) throw new ApiError(t('rs.api.noFetch'), { path });

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller && timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const onOuterAbort = () => controller && controller.abort();
    if (signal) signal.addEventListener('abort', onOuterAbort);

    try {
        const res = await doFetch(joinUrl(baseUrl, path), {
            method,
            signal: controller ? controller.signal : undefined,
            headers: body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null;
        if (text) {
            try { json = JSON.parse(text); } catch {
                throw new ApiError(t('rs.api.badJson', { status: res.status }), { status: res.status, path });
            }
        }
        if (!res.ok) {
            // 错误体形态多样：{message} / {detail} / {error: "…"} / {error: {code, message}}（本服务 400 即后者）。
            const raw = json && (json.message || json.error || json.detail);
            const detail = raw && typeof raw === 'object' ? (raw.message || raw.code || JSON.stringify(raw)) : raw;
            throw new ApiError(detail ? t('rs.api.httpDetail', { status: res.status, detail }) : `HTTP ${res.status}`, { status: res.status, path });
        }
        return json;
    } catch (e) {
        if (e instanceof ApiError) throw e;
        if (e && e.name === 'AbortError') throw new ApiError(t('rs.api.aborted'), { path, cause: e });
        // 浏览器对证书错误/网络失败只给 "Failed to fetch"，这里保留原始信息便于定位
        throw new ApiError(t('rs.api.connectFailed', { message: e && e.message ? e.message : String(e) }), { path, cause: e });
    } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
}

/** OTLP AnyValue → 普通 JS 值。 */
export function anyValue(v) {
    if (v == null) return null;
    if (typeof v !== 'object') return v;
    if ('stringValue' in v) return v.stringValue;
    if ('intValue' in v) return Number(v.intValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('boolValue' in v) return v.boolValue;
    if (Array.isArray(v.arrayValue?.values)) return v.arrayValue.values.map(anyValue);
    if (v.kvlistValue?.values) return attrsToObject(v.kvlistValue.values);
    return v;
}

/** OTLP KeyValue[] → { key: value }。 */
export function attrsToObject(attrs) {
    const out = {};
    for (const a of attrs || []) {
        if (a && a.key != null) out[a.key] = anyValue(a.value);
    }
    return out;
}

export function createObsClient({ baseUrl = '', timeoutMs = 20000, fetchImpl } = {}) {
    // baseUrl: '' = 与门户同源（经门户 nginx 反代）；'https://host' = 直连查询服务
    return {
        baseUrl,
        health: (opts = {}) => request(baseUrl, '/api/observability/healthz', { timeoutMs, fetchImpl, ...opts }),

        /** Workflow 列表：{ items, nextCursor, aggregates, facets, meta, partial, sourceStatus } */
        listWorkflows: (query = {}, opts = {}) => request(baseUrl, '/api/v1/observability/workflows', {
            method: 'POST', timeoutMs, fetchImpl,
            body: { status: 'all', sort: 'startedAt', order: 'desc', limit: 50, ...query }, ...opts }),

        /** Workflow 详情：摘要 + PSOP 结构 */
        getWorkflow: (id, opts = {}) => request(baseUrl, `/api/v1/observability/workflows/${encodeURIComponent(id)}`, { timeoutMs, fetchImpl, ...opts }),

        /** Trace：{ resourceSpans: OTLP } */
        getTrace: (id, opts = {}) => request(baseUrl, `/api/v1/observability/workflows/${encodeURIComponent(id)}/trace`, {
            method: 'POST', timeoutMs, fetchImpl,
            body: { includeAttributes: true, includeEvents: true, includeLinks: true }, ...opts }),

        /** Log：{ items: OTLP LogRecord[], nextCursor, total } */
        getLogs: (id, query = {}, opts = {}) => request(baseUrl, `/api/v1/observability/workflows/${encodeURIComponent(id)}/logs`, {
            method: 'POST', timeoutMs, fetchImpl,
            body: { limit: 100, ...query }, ...opts }),

        /** Metric：{ collection, summary, signals, charts, partial, sourceStatus } */
        getMetrics: (id, query = {}, opts = {}) => request(baseUrl, `/api/v1/observability/workflows/${encodeURIComponent(id)}/metrics`, {
            method: 'POST', timeoutMs, fetchImpl,
            body: { windowMin: 5, step: '15s', ...query }, ...opts }),

        /** Metric 窗口查询（服务级累计指标）：{ scope, window, metric, type, groups, partial, sourceStatus } */
        getMetricWindow: (query = {}, opts = {}) => request(baseUrl, '/api/v1/observability/metrics/window', {
            method: 'POST', timeoutMs, fetchImpl,
            body: query, ...opts }),

        /** 批量 run token 终值（异常识别基线 A2）→ { runs: { runId: { inputTokens, outputTokens } } }；
         *  端点语义见 observability-query-service openapi：label 正则锁 runIds，
         *  评估时刻 anchor 回看 baselineFrom，查不到的 runId 不出现在 runs 里。 */
        getRunMetricTokens: (runIds, baselineFrom, anchor, opts = {}) => request(baseUrl, '/api/v1/observability/runs/metric-tokens', {
            method: 'POST', timeoutMs, fetchImpl,
            body: { runIds, baselineFrom, anchor }, ...opts }),
    };
}
