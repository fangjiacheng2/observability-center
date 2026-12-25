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
 * 纯函数供单测锚定（tests/anomaly.test.js）。返回三态：
 *   null → 未检测（psop 缺失或 trace 整体不可用，调用方不渲染摘要条）
 *   []   → 未检测到异常（渲染中性一行）
 *   [{…}]→ 异常清单（type + 定位素材，文案由视图层 i18n 生成）
 */

/** 检测结构完整性。anomaly：{ type: 'partial-completion', step: 未执行的终态步骤名 } */
export function detectAnomalies(task) {
    const steps = Array.isArray(task?.steps) ? task.steps : [];
    if (!steps.length) return null; // psop 缺失（无场景匹配）→ 未检测
    if (steps.every((s) => s.status === 'unknown')) return null; // trace 整体不可用 → 未检测
    // 工作流级不变量：至少一个终态步骤执行。互斥终态（Transport）其一 unknown 不算异常；
    // 全部终态 unknown → 截断，每个未执行的终态各产一条（定位素材）。
    const terminals = steps.filter((s) => s.terminal);
    const missing = terminals.length && terminals.every((s) => s.status === 'unknown')
        ? terminals
        : [];
    return missing.map((s) => ({ type: 'partial-completion', step: s.name }));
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
 * 返回三态：null = 未检测（runs < MIN_RUNS 或基线无效）；[] = 无异常；
 * [{ type: 'token-usage', total, multiple }] = 异常（multiple = 本次 ÷ 均值）。
 */
export function judgeTokenBaseline(current, baselineTotal, runs) {
    if (!(runs >= TOKEN_MIN_RUNS)) return null;
    if (!(baselineTotal > 0) || !(current > 0)) return null;
    const mean = baselineTotal / runs;
    if (!(current > mean * TOKEN_K)) return [];
    return [{ type: 'token-usage', total: current, multiple: current / mean }];
}

/**
 * duration 尾部分位判定（桶粒度，不依赖展示层 displayGrid 归并——粗化是展示可读性
 * 手段，占比判定用原始桶更准）。buckets = parseWindowHistogram 输出的
 * [{lower, upper, count}]；value 与桶同单位（服务端 workflowDuration 已秒化，
 * useAnomalyBaseline 传入 task.durationMs / 1000）。
 * 定位：第一个 upper > value 的桶，该桶及右侧占比 = P(观测时长 ≥ 本次值)；
 * 占比 ≤ DURATION_TAIL_SHARE（即本次值超过 p95）判异常。桶间隙中的值归下一桶
 * （占比偏大 → 更难命中，误报保守方向）。超出全部桶上界 = 最尾部（占比 0）判异常。
 * 返回三态：null = 未检测（无桶 / value 非正 / 计数全零）；
 * [] = 无异常；[{ type: 'duration-tail', ms, share }] = 异常。
 */
export function judgeDurationTail(buckets, value) {
    if (!Array.isArray(buckets) || !buckets.length || !(value > 0)) return null;
    const sorted = [...buckets].sort((a, b) => a.lower - b.lower);
    const total = sorted.reduce((a, b) => a + (b.count || 0), 0);
    if (!(total > 0)) return null;
    const idx = sorted.findIndex((b) => value < b.upper);
    if (idx < 0) return [{ type: 'duration-tail', ms: value, share: 0 }];
    const tail = sorted.slice(idx).reduce((a, b) => a + (b.count || 0), 0);
    const share = tail / total;
    return share <= DURATION_TAIL_SHARE ? [{ type: 'duration-tail', ms: value, share }] : [];
}

/* ---------------- 摘要条合并口径（PR #140 评审 P1：未检测 ≠ 无异常） ---------------- */

/** 资源基线「已检测」：duration/token 至少一路返回数组（[] 也是已检测、无异常）。
 *  hook 两路均降级时返回 {duration:null, token:null}——对象本身非 null，调用方不能
 *  用 baseline != null 判「已检测」，否则摘要条会声称检查了实际未评估的基线。 */
export function baselineEvaluated(baseline) {
    return Array.isArray(baseline?.duration) || Array.isArray(baseline?.token);
}

/** 合并结构异常（同步）与基线异常（异步）为摘要条清单（task-detail 的组装口径）。
 *  null（不渲染）仅当结构未检测且基线两路均未检测/加载中（undefined 同样不算）；
 *  任一检测器产出已检测结果（数组，含空数组）即渲染。
 *  加载中（baseline === undefined）时「无异常」结论扣住：结构异常（琥珀，非误导）可以先出，
 *  防用户先看到 ✓ 再跳琥珀条（三态契约，44f73f0）。 */
export function mergeAnomalyFindings(structural, baseline) {
    if (baseline === undefined) {
        return structural && structural.length ? [...structural] : null;
    }
    const items = [...(structural || [])];
    if (Array.isArray(baseline?.duration)) items.push(...baseline.duration);
    if (Array.isArray(baseline?.token)) items.push(...baseline.token);
    return structural === null && !baselineEvaluated(baseline) ? null : items;
}
