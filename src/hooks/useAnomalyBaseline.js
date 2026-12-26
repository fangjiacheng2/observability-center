import { useEffect, useState } from 'react';
import { getObsConfig } from '../lib/config';
import { createObsClient } from '../services/obs-api';
import { fetchRunTokenTotal, fetchTokenBaseline, fetchWorkflowWindowHistogram } from '../services/prom-query';
import { judgeDurationTail, judgeTokenBaseline } from '../services/anomaly';

/** workflow 窗口查询的维度 label（与 metric-views.jsx 的 WF_TYPE_LABEL 同值）。 */
const WF_TYPE_LABEL = 'gen_ai_agent_a2at_workflow_type';

/** duration 路：24h 窗口直方图（不带 service，跨服务与本次值口径对齐；
 *  run 锚定 = 本次执行前 24h，本次 run 不进自己的基线）→ 尾部分位判定。返回 CheckResult。 */
async function judgeDuration(client, task) {
    const r = await fetchWorkflowWindowHistogram(client, {
        type: task.workflow.type, typeLabel: WF_TYPE_LABEL, anchor: task.startedAt,
    });
    // eslint-disable-next-line no-console -- 检测诊断输出（F12 验证用，见设计方案 §4 验证）
    console.info('[anomaly] duration 取数', {
        type: task.workflow.type, durationMs: task.durationMs, anchor: task.startedAt,
        window: { count: r.count, sum: r.sum, bucketCount: r.buckets?.length ?? null },
    });
    if (!r.count || !r.buckets)
        return { status: 'skipped', reason: 'no-histogram', facts: [] }; // 窗口无样本 / 桶不可用
    // 桶刻度 = 服务端 workflowDuration 的单位（已秒化，5d6a269）；task.durationMs 是视图模型
    // 毫秒，比较前换算到同单位。facts.ms 换回真实毫秒（anomaly-bar fmtMs 展示用）。
    const judged = judgeDurationTail(r.buckets, task.durationMs / 1000);
    const withMs = { ...judged, facts: judged.facts.map((a) => ({ ...a, ms: task.durationMs })) };
    // eslint-disable-next-line no-console
    console.info('[anomaly] duration 判定', { buckets: r.buckets, result: withMs });
    return withMs;
}

/** token 路：本次值与基线各自两账相加 → 均值倍数判定。基线骨架 = 窗口内同类型
 *  已完成 run（见 fetchTokenBaseline 的口径注释）。两账口径（当前埋点现状）：
 *  trace 账 = 消息 + Task-T 推理（span 属性估算），metric 账 = diagnose 推理
 *  （counter）——两账无重叠，相加即总量。 */
async function judgeToken(client, task) {
    const [runTokens, baseline] = await Promise.all([
        fetchRunTokenTotal(client, task.runId),
        fetchTokenBaseline(client, { type: task.workflow.type, anchor: task.startedAt, excludeRunId: task.runId }),
    ]);
    if (!baseline)
        return { status: 'skipped', reason: 'no-token-data', facts: [] }; // 成员 tokens 非数字等数据缺口
    const traceTotal = (Array.isArray(task.tokens) ? task.tokens : [])
        .reduce((a, tk) => a + (tk.tokens || 0), 0);
    // 埋点口径变化（如推理全量进 metric）时需重审两账相加是否重叠。
    const current = traceTotal + runTokens;
    const baselineTotal = baseline.traceTokens + baseline.metricTokens;
    const judged = judgeTokenBaseline(current, baselineTotal, baseline.runs);
    // eslint-disable-next-line no-console -- 检测诊断输出（F12 验证用）
    console.info('[anomaly] token 判定', {
        本次值: { trace账: traceTotal, metric账: runTokens, 合计: current },
        基线: { runs: baseline.runs, trace账: baseline.traceTokens, metric账: baseline.metricTokens, 合计: baselineTotal, 均值: baseline.runs ? baselineTotal / baseline.runs : null },
        阈值: `均值 × 3 = ${baselineTotal / baseline.runs * 3}`,
        result: judged,
    });
    return judged;
}

/**
 * 资源基线检测（P1：duration 尾部分位 + token 均值倍数，对称口径见设计方案 §4）。
 * enabled=false（mock 模式 / 列表未走 API）→ null（未启用，buildChecks 转 skipped/mock-mode）。
 * task 就绪后 duration/token 两路并行取数判定，每路返回 CheckResult；某路请求失败
 * 该路降级 skipped/request-failed（摘要条是业务发现位，查询失败不在摘要条上报错态）。
 * 返回：
 *   undefined = 加载中
 *   null      = 未启用
 *   { duration, token } = 两路各自 CheckResult（normal/abnormal/skipped）
 */
export function useAnomalyBaseline({ task, enabled }) {
    const runId = task?.runId;
    const type = task?.workflow?.type;
    const [state, setState] = useState(null);
    useEffect(() => {
        if (!enabled || !runId || !type) {
            setState(null);
            return;
        }
        let alive = true;
        setState(undefined);
        (async () => {
            const client = createObsClient(getObsConfig());
            const [durationRes, tokenRes] = await Promise.allSettled([
                judgeDuration(client, task),
                judgeToken(client, task),
            ]);
            if (!alive) return;
            const failed = (r, name) => {
                if (r.status !== 'rejected') return null;
                // eslint-disable-next-line no-console -- 检测降级诊断（F12 验证用）
                console.info(`[anomaly] ${name} 路失败降级`, r.reason);
                return { status: 'skipped', reason: 'request-failed', facts: [] };
            };
            setState({
                duration: durationRes.status === 'fulfilled' ? durationRes.value : failed(durationRes, 'duration'),
                token: tokenRes.status === 'fulfilled' ? tokenRes.value : failed(tokenRes, 'token'),
            });
        })();
        return () => { alive = false; };
        // task 引用每次加载都变（useCollabTasks 重建对象），用身份字段做 effect 依赖
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, runId, type]);
    return state;
}
