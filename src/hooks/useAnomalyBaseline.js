import { useEffect, useState } from 'react';
import { getObsConfig } from '../lib/config';
import { createObsClient } from '../services/obs-api';
import { fetchRunTokenTotal, fetchTokenBaseline, fetchWorkflowWindowHistogram } from '../services/prom-query';
import { judgeDurationTail, judgeTokenBaseline } from '../services/anomaly';

/** workflow 窗口查询的维度 label（与 metric-views.jsx 的 WF_TYPE_LABEL 同值）。 */
const WF_TYPE_LABEL = 'gen_ai_agent_a2at_workflow_type';

/** duration 路：24h 窗口直方图（不带 service，跨服务与本次值口径对齐；
 *  run 锚定 = 本次执行前 24h，本次 run 不进自己的基线）→ 尾部分位判定。 */
async function judgeDuration(client, task) {
    const r = await fetchWorkflowWindowHistogram(client, {
        type: task.workflow.type, typeLabel: WF_TYPE_LABEL, anchor: task.startedAt,
    });
    // eslint-disable-next-line no-console -- 检测诊断输出（F12 验证用，见设计方案 §4 验证）
    console.info('[anomaly] duration 取数', {
        type: task.workflow.type, durationMs: task.durationMs, anchor: task.startedAt,
        window: { count: r.count, sum: r.sum, bucketCount: r.buckets?.length ?? null },
    });
    if (!r.count || !r.buckets) return null; // 窗口无样本 / 桶不可用（降级统计行形态）→ 未检测
    // 桶刻度 = 服务端 workflowDuration 的单位（已秒化，5d6a269）；task.durationMs 是视图模型
    // 毫秒，比较前换算到同单位。判定的 ms 字段换回真实毫秒（anomaly-bar fmtMs 展示用）。
    const judged = judgeDurationTail(r.buckets, task.durationMs / 1000);
    if (!judged) return null;
    const withMs = judged.map((a) => ({ ...a, ms: task.durationMs }));
    // eslint-disable-next-line no-console
    console.info('[anomaly] duration 判定', { buckets: r.buckets, result: withMs });
    return withMs;
}

/** token 路：本次值与基线各自两账相加 → 均值倍数判定。基线 run 锚定（本次执行前
 *  24h）且排除本次 run 自身（被评估点不参与自己的基线，业界口径）。 */
async function judgeToken(client, task) {
    const [runTokens, baseline] = await Promise.all([
        fetchRunTokenTotal(client, task.runId),
        fetchTokenBaseline(client, { type: task.workflow.type, anchor: task.startedAt, excludeRunId: task.runId }),
    ]);
    if (!baseline) return null; // 交叉自检不等 / run tokens 缺失 / 窗口组无效 → 未检测
    const traceTotal = (Array.isArray(task.tokens) ? task.tokens : [])
        .reduce((a, tk) => a + (tk.tokens || 0), 0);
    // ⚠ 撤除条款（撤除点 1/2，docs/异常识别设计方案.md §4 口径决策 4）：
    // 本次值 = trace 协议账（task.tokens）+ metric 内部账（快照两卡）两账相加——
    // 这是埋点缺口的过渡补偿：SDK 模型客户端埋点补齐（A2A 服务的推理也进 metric）后
    // metric 即真总量，此处的 trace 账加法必须同步撤掉，否则同一笔消耗加两遍；
    // 基线侧（judgeTokenBaseline 入参的组装处，撤除点 2/2）同步撤除。
    const current = traceTotal + runTokens;
    const baselineTotal = baseline.traceTokens + baseline.metricTokens; // ⚠ 撤除点 2/2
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
 * enabled=false（mock 模式 / 列表未走 API）→ null（未检测，摘要条只出结构完整性项）。
 * task 就绪后 duration/token 两路并行取数判定，任一路失败该路降级 null（摘要条是
 * 业务发现位，查询失败不在摘要条上报错态）。
 * 返回：
 *   undefined = 加载中
 *   null      = 未检测（不参与摘要条合并）
 *   { duration, token } = 两路结果，各自 null（未检测）/ []（无异常）/ [{…}]（异常）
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
                return null;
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
