/**
 * 异常识别层（确定性规则，无 LLM）。消费适配层视图模型（task.steps =
 * psop 全量计划步骤 + span 推导状态），不直接接触 API 原始响应——API/mock 双模式同构。
 *
 * 结构完整性（P0）：工作流级不变量「至少一个终态步骤（psop next 指向 end 的步骤）
 * 执行」不满足（全部终态步骤 unknown = 无对应 span = 未执行）→ 提前结束。
 * 不做「计划−实际」全集 diff，也不逐终态步骤判缺失——PSOP 是条件 DAG，存在互斥
 * 终态步骤（如 Transport 场景「验证结果回复」/「失败结果上报」按修复成败二选一），
 * 任何 run 至多执行其一；naive 口径会在 success run 上常驻误报（2026-12-11 用
 * denied run complaint-four-success-031 与 30 个 success run 实测确认，2026-12-14
 * 检视发现互斥终态形态后改为工作流级口径）。
 *
 * 资源基线（P1，docs/异常识别设计方案.md §4）：judgeTokenBaseline（token 均值 × K）
 * 与 judgeDurationTail（duration 尾部分位）纯函数；两账相加的取数拼装在
 * hooks/useAnomalyBaseline（两账口径注释在那里）。
 *
 * 判定函数返回 CheckResult（逐项展示口径，正常项也带数值）：
 *   null                        → 不参与该项（仅 detectAnomalies 的 psop 缺失，摘要条整体门槛）
 *   { status, facts, reason }  → status: 'normal' | 'abnormal' | 'skipped'；
 *                               facts: Fact[]（type + 定位素材，正常时也携带 token 倍数/
 *                               耗时尾部占比等数值——事实句与异常共用同一模板）；
 *                               reason: skipped 时的未检测原因 key（i18n rs.anomaly.reason.*）
 * pending 态由组装层（buildChecks）从 hook 的 undefined 注入，判定函数不产出。
 */

/** 检测结构完整性。anomaly：{ type: 'partial-completion', step: 未执行的终态步骤名 } */
export function detectAnomalies(task) {
    const steps = Array.isArray(task?.steps) ? task.steps : [];
    if (!steps.length) return null; // psop 缺失（无场景匹配）→ 摘要条整体不渲染的门槛
    if (steps.every((s) => s.status === 'unknown'))
        return { status: 'skipped', reason: 'trace-unavailable', facts: [] };
    // 工作流级不变量：至少一个终态步骤执行。互斥终态（Transport）其一 unknown 不算异常；
    // 全部终态 unknown → 截断，每个未执行的终态各产一条（定位素材）。
    const terminals = steps.filter((s) => s.terminal);
    const missing = terminals.length && terminals.every((s) => s.status === 'unknown')
        ? terminals
        : [];
    return missing.length
        ? { status: 'abnormal', facts: missing.map((s) => ({ type: 'partial-completion', step: s.name })) }
        : { status: 'normal', facts: [] };
}

/* ---------------- P1 资源基线判定（纯函数，docs/异常识别设计方案.md §4） ---------------- */

/** token 判异常阈值：本次 > 均值 × K（K 常量，口径决策）。 */
export const TOKEN_K = 3;
/** token 基线样本下限：窗口 run 数 < MIN_RUNS 不判（样本不足 → 未检测）。 */
export const TOKEN_MIN_RUNS = 3;
/** duration 判异常阈值：本次值超过同类型 24h 分布的 p95（= 该桶及右侧占比 ≤ 5%）判异常。 */
export const DURATION_TAIL_SHARE = 0.05;

/**
 * token 均值倍数判定。current/baselineTotal/runs 由调用方完成两账相加后传入
 * （两账口径见 useAnomalyBaseline）。
 * CheckResult：skipped = 未检测（runs < MIN_RUNS 或基线无效，reason 区分样本不足/
 * 缺数据）；normal = 无异常（facts 带 total/multiple，正常项也展示倍数）；
 * abnormal = 超阈值（multiple = 本次 ÷ 均值）。
 */
export function judgeTokenBaseline(current, baselineTotal, runs) {
    if (!(runs >= TOKEN_MIN_RUNS)) return { status: 'skipped', reason: 'insufficient-samples', facts: [] };
    if (!(baselineTotal > 0) || !(current > 0)) return { status: 'skipped', reason: 'no-token-data', facts: [] };
    const mean = baselineTotal / runs;
    const fact = { type: 'token-usage', total: current, multiple: current / mean };
    return { status: current > mean * TOKEN_K ? 'abnormal' : 'normal', facts: [fact] };
}

/**
 * duration 尾部分位判定（桶粒度，不依赖展示层 displayGrid 归并——粗化是展示可读性
 * 手段，占比判定用原始桶更准）。buckets = parseWindowHistogram 输出的
 * [{lower, upper, count}]；value 与桶同单位（服务端 workflowDuration 已秒化，
 * useAnomalyBaseline 传入 task.durationMs / 1000）。
 * 定位：第一个 upper > value 的桶，该桶及右侧占比 = P(观测时长 ≥ 本次值)；
 * 占比 ≤ DURATION_TAIL_SHARE（即本次值超过 p95）判异常。桶间隙中的值归下一桶
 * （占比偏大 → 更难命中，误报保守方向）。超出全部桶上界 = 最尾部（占比 0）判异常。
 * CheckResult：skipped = 未检测（无桶 / value 非正 / 计数全零）；normal = 无异常
 * （facts 带 ms/share，正常项也展示分位）；abnormal = 落入尾部。value 与桶同单位
 * （秒），facts.ms 由 hook 层换回真实毫秒（anomaly-bar fmtMs 展示用）。
 */
export function judgeDurationTail(buckets, value) {
    if (!Array.isArray(buckets) || !buckets.length || !(value > 0))
        return { status: 'skipped', reason: 'no-histogram', facts: [] };
    const sorted = [...buckets].sort((a, b) => a.lower - b.lower);
    const total = sorted.reduce((a, b) => a + (b.count || 0), 0);
    if (!(total > 0)) return { status: 'skipped', reason: 'no-histogram', facts: [] };
    const idx = sorted.findIndex((b) => value < b.upper);
    if (idx < 0) return { status: 'abnormal', facts: [{ type: 'duration-tail', ms: value, share: 0 }] };
    const tail = sorted.slice(idx).reduce((a, b) => a + (b.count || 0), 0);
    const share = tail / total;
    const fact = { type: 'duration-tail', ms: value, share };
    return { status: share <= DURATION_TAIL_SHARE ? 'abnormal' : 'normal', facts: [fact] };
}

/* ---------------- 摘要条逐项组装（PR #140 系合并口径的逐项化重构） ---------------- */

/** 组装逐项检测结果（task-detail 的组装口径，纯函数供单测锚定）。
 *  structural = detectAnomalies 输出；baseline = useAnomalyBaseline 输出：
 *    undefined = 加载中（两项注入 pending，摘要行显示「正在检测…」——「无异常」
 *                结论被 pending 天然扣住，三态契约防先绿后琥珀跳变）
 *    null      = 未启用（mock 模式，两项 skipped/mock-mode）
 *    { duration, token } = 两路各自 CheckResult（hook 内已把降级转 skipped）
 *  返回 null（不渲染摘要条）仅当 structural === null（psop 缺失，无场景匹配）；
 *  其余返回 [{ id, result }]，id ∈ structure | duration | token（项名由 UI 层 i18n）。 */
export function buildChecks(structural, baseline) {
    if (structural === null) return null;
    const asyncResult = (r) => {
        if (baseline === undefined) return { status: 'pending', facts: [] };
        if (baseline === null) return { status: 'skipped', reason: 'mock-mode', facts: [] };
        return r;
    };
    return [
        { id: 'structure', result: structural },
        { id: 'duration', result: asyncResult(baseline?.duration) },
        { id: 'token', result: asyncResult(baseline?.token) },
    ];
}
