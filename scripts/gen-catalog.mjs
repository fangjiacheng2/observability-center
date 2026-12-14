#!/usr/bin/env node
/**
 * gen:catalog — 生成 src/metric-catalog.generated.js（指标目录元数据 + 卡片展示 spec）。
 *
 * 数据源（全部只读）：
 *   1. observability-sdk-java 信号目录（demo .vendor 内 zh/en 两套 yaml，由
 *      complaint-observability-demo/scripts/bootstrap.ps1 按 sdk-lock.json 锁定 commit 同步）
 *      ——指标清单、类型、单位、属性、双语含义的唯一事实源；
 *   2. src/metric-catalog.overlay.js——插件侧展示覆盖层（desc 文案 / card 差异项）。
 *
 * 产物：src/metric-catalog.generated.js（纯数据、提交 git、diff 即 review）：
 *   - METRIC_GROUPS 指标目录 + 卡片展示 spec；
 *   - ATTR_ORDER 属性展示顺序（source 分组 openan → a2a → gen_ai，组内 yaml 声明序），
 *     详情页属性表排序用。
 *
 * 推导规则（yaml 没写的展示语义，按约定推导默认值，overlay 覆盖差异项）：
 *   dim        信号文件 → 页签（workflow.yaml→workflow、a2at.yaml→message、agent.yaml→agent）
 *   prom 基名  otel_name 点→下划线 + 时间单位后缀（ms→_milliseconds / s→_seconds，
 *              注记单位 {…} 与空单位不加）+ counter 加 _total
 *   shape      histogram+时间单位→duration（_sum/_count 求均）；histogram+其余→sum（_sum 直读）；
 *              counter+状态属性→count（按状态堆叠）；其余 counter→value（直读）
 *   category   非状态 required 属性（Prom label 名）+ service_name 固定第二位（单元素时即唯一）
 *   status     allowed 中 key 以 status / result 结尾的属性 → tooltip / 堆叠维度
 *   failedValues  状态属性 value_range 枚举 − 成功词表（count 形态红色失败段判定）
 *   format     unit s→decimals:2；count/sum 形态→integerTicks；token→千分位
 *   views      三分类展示 spec（docs/指标展示设计.md §4/§5）：
 *     class       workflow 信号族（gen_ai.agent.a2at.workflow.*）→'workflow'（trace 判根单值）；
 *                 其余 histogram→'histogram'（三 tab）；counter→'count'（维度角色分配）
 *     row         allowed 第一个非状态属性（prom label；negotiation.count 全是状态属性→null，柱状图）
 *     status      同 card.status（prom label；无→null，histogram 的 Tab2 缺省、count 单色）
 *     dropdowns   allowed 全列表（prom label；定义里有几个维度就有几个下拉框，缺数据 label 运行时占位）
 *
 * fail-loud（exit 1）：.vendor 缺失或工作区脏（yaml 被手改）、zh/en 结构不一致、
 *   overlay 引用未知指标或字段名/类型不合法、prom 序列名冲突、未知 unit / 指标类型、推导类目为空。
 *   HEAD 与 lock 不一致降级为警告（lock 陈旧是 demo 仓库流程问题，产物头部按实际 HEAD 溯源）。
 *
 * 用法：npm run gen:catalog。SDK 升级流程：bootstrap.ps1 更新 .vendor → 重跑本命令 → 提交 diff。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = join(ROOT, 'complaint-observability-demo');
const SDK = join(DEMO, '.vendor', 'observability-sdk-java');
const RES = join(SDK, 'src', 'main', 'resources', 'observability');
const OVERLAY_PATH = join(ROOT, 'src', 'metric-catalog.overlay.js');
const OUT_PATH = join(ROOT, 'src', 'metric-catalog.generated.js');

/** 文件顺序对应 lib/constants.jsx DIM_TAB_ORDER（workflow → message → agent）；dim 为详情页维度页签归属。 */
const FILES = [
    { file: 'workflow.yaml', dim: 'workflow' },
    { file: 'a2at.yaml', dim: 'message' },
    { file: 'agent.yaml', dim: 'agent' },
];

/** 属性展示顺序的 source 分组（ATTR_ORDER：openan 最前、a2a 居中、gen_ai 最后）。 */
const SOURCE_RANK = { openan: 0, a2a: 1, gen_ai: 2 };

/** 展示分组名（沿用旧手工目录；未知 extension / protocol / signal 走兜底命名）。 */
const GROUP_NAMES = {
    'extension:task-t': 'task-t 任务扩展',
    'extension:negotiation-t': 'negotiation-t 谈判扩展',
    'extension:notification-t': 'notification-t 通知扩展',
    'extension:authorization-t': 'authorization-t 授权扩展',
    'protocol:a2a': 'A2A 协议级',
    'signal:workflow': '工作流信号',
    'signal:agent': 'Agent 信号',
};

/** OTel → Prom 时间单位后缀（注记单位 {…} 与空单位不加后缀；未知单位 fail-loud）。 */
const UNIT_SUFFIX = { ms: '_milliseconds', s: '_seconds' };
/** 状态枚举里的成功值（其余为失败段候选，count 形态红色堆叠用）。 */
const SUCCESS_WORDS = ['completed', 'success', 'succeeded', 'accepted', 'allowed', 'sent', 'ok'];
/** value_range 里可识别的状态词表（叙述词如 Metric / Trace / Log 为大写开头，按非枚举剔除）。 */
const STATUS_VOCAB = ['completed', 'failed', 'cancelled', 'running', 'active', 'success', 'accepted', 'rejected', 'sent', 'denied', 'error', 'allowed'];

const warnings = [];
const warn = (msg) => warnings.push(msg);
const fail = (msg) => {
    console.error(`\n[gen:catalog] ERROR: ${msg}`);
    process.exit(1);
};

const isStatusKey = (key) => /(^|\.)(status|result)$/.test(key);
const promLabel = (otel) => otel.replace(/\./g, '_');

/** 从 value_range 提取状态枚举（出现顺序去重，仅保留状态词表内的全小写词）。 */
function enumFromValueRange(valueRange) {
    const tokens = String(valueRange || '').match(/[A-Za-z][a-z0-9_-]*/g) || [];
    return [...new Set(tokens.filter((t) => t === t.toLowerCase()))].filter((t) => STATUS_VOCAB.includes(t));
}

/** 属性短键 → 定义（不在本信号 attributes 表的按键名视为 OTel 全名并给出警告）。 */
function resolveAttr(file, table, key) {
    const def = table[key];
    if (!def) {
        if (!key.includes('.')) fail(`${file}: 属性短键 ${key} 不在 attributes 表且不是全名`);
        warn(`${file}: 属性 ${key} 不在本信号 attributes 表，按 OTel 全名使用`);
    }
    return {
        key,
        otel: def?.otel_name ?? key,
        type: def?.type ?? 'string',
        values: def?.values?.length ? def.values : null,
        valueRange: def?.value_range ?? '',
    };
}

/** overlay 卡片子键白名单（键名 → 期望类型）；未知键 / 类型不符 fail，防拼写错误静默吞掉覆盖。 */
const OVERLAY_CARD_KEYS = {
    category: 'array',
    caption: 'string',
    merge: 'boolean',
    dynamicCategory: 'boolean',
};

/** 校验 overlay 单条：顶层只允许 desc / card，card 子键只允许白名单。 */
function validateOverlayEntry(name, ov) {
    for (const k of Object.keys(ov)) {
        if (k !== 'desc' && k !== 'card') fail(`overlay[${name}] 未知字段 ${k}（合法字段：desc / card）`);
    }
    if (ov.desc !== undefined && typeof ov.desc !== 'string') fail(`overlay[${name}].desc 类型应为 string，实际 ${typeof ov.desc}`);
    for (const [k, v] of Object.entries(ov.card || {})) {
        const expect = OVERLAY_CARD_KEYS[k];
        if (!expect) fail(`overlay[${name}].card 未知字段 ${k}（合法：${Object.keys(OVERLAY_CARD_KEYS).join(' / ')}）`);
        const actual = Array.isArray(v) ? 'array' : typeof v;
        if (actual !== expect) fail(`overlay[${name}].card.${k} 类型应为 ${expect}，实际 ${actual}`);
    }
}

/** 顶层属性表 zh/en 一致性（键集合 / otel_name / type；value_range 与 description 文案除外）。 */
function checkAttrTables(file, zh, en) {
    const zhKeys = Object.keys(zh.attributes || {});
    const enKeys = Object.keys(en.attributes || {});
    for (const k of zhKeys.filter((x) => !enKeys.includes(x))) fail(`${file}: 属性 ${k} 只在 zh 目录中定义`);
    for (const k of enKeys.filter((x) => !zhKeys.includes(x))) fail(`${file}: 属性 ${k} 只在 en 目录中定义`);
    for (const k of zhKeys) {
        if (zh.attributes[k]?.otel_name !== en.attributes[k]?.otel_name) fail(`${file}: 属性 ${k} zh/en otel_name 不一致`);
        if (zh.attributes[k]?.type !== en.attributes[k]?.type) fail(`${file}: 属性 ${k} zh/en type 不一致`);
        if (zh.attributes[k]?.source !== en.attributes[k]?.source) fail(`${file}: 属性 ${k} zh/en source 不一致`);
    }
}

/** 指标定义 zh/en 一致性（description 文案除外）。 */
function checkMetricPair(file, key, a, b) {
    for (const field of ['otel_name', 'type', 'unit', 'value_type', 'extension', 'protocol']) {
        if (JSON.stringify(a?.[field] ?? null) !== JSON.stringify(b?.[field] ?? null)) {
            fail(`${file}: 指标 ${key} zh/en ${field} 不一致（${JSON.stringify(a?.[field])} vs ${JSON.stringify(b?.[field])}）`);
        }
    }
    for (const field of ['allowed', 'required']) {
        if (JSON.stringify(a?.attributes?.[field] ?? []) !== JSON.stringify(b?.attributes?.[field] ?? [])) {
            fail(`${file}: 指标 ${key} zh/en attributes.${field} 不一致`);
        }
    }
}

/* ---------------- 前置检查 ---------------- */

if (!existsSync(join(RES, 'zh', 'workflow.yaml'))) {
    fail(`未找到 SDK 信号目录 ${join(RES, 'zh')}——先跑 complaint-observability-demo/scripts/bootstrap.ps1 同步 .vendor`);
}
const lock = JSON.parse(readFileSync(join(DEMO, 'sdk-lock.json'), 'utf8'));
const lockCommit = lock?.['observability-sdk-java']?.commit;
if (!lockCommit) fail('sdk-lock.json 缺少 observability-sdk-java.commit');
let head = null;
try {
    head = execFileSync('git', ['-C', SDK, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', SDK, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    if (dirty) fail(`.vendor 工作区有未提交改动（信号目录 yaml 被手改？）：\n${dirty}`);
} catch (e) {
    if (e.status !== undefined) fail(`.vendor git 校验失败: ${e.message}`);
    warn('无法读取 .vendor git HEAD（非 git 目录？），跳过 git 完整性校验');
}
if (head && head !== lockCommit) {
    warn(`.vendor HEAD ${head.slice(0, 7)} 与 sdk-lock.json ${lockCommit.slice(0, 7)} 不一致`
        + `（lock 陈旧；生成产物头部以实际 HEAD ${head.slice(0, 7)} 溯源，review diff 时请确认是有意推进）`);
}
if (!existsSync(OVERLAY_PATH)) fail(`缺少展示覆盖层 ${OVERLAY_PATH}`);
const overlay = (await import(pathToFileURL(OVERLAY_PATH).href)).default;

/* ---------------- 解析与生成 ---------------- */

const groups = [];
const groupByName = new Map();
const byName = new Map();
const promSeen = new Map();
const attrByName = new Map(); // otel_name → source（跨文件同名取首现，用于 ATTR_ORDER）

for (const { file, dim } of FILES) {
    const zh = YAML.parse(readFileSync(join(RES, 'zh', file), 'utf8'));
    const en = YAML.parse(readFileSync(join(RES, 'en', file), 'utf8'));
    checkAttrTables(file, zh, en);

    for (const [shortKey, def] of Object.entries(zh.attributes || {})) {
        const otel = def.otel_name ?? shortKey;
        if (!(def.source in SOURCE_RANK)) {
            fail(`${file}: 属性 ${otel} source=${def.source}（合法：openan / a2a / gen_ai）`);
        }
        if (!attrByName.has(otel)) attrByName.set(otel, def.source);
    }

    for (const [shortKey, def] of Object.entries(zh.metrics || {})) {
        const name = def.otel_name || shortKey; // 权威名 = otel_name（a2at.yaml 的键名是短名）
        const enDef = en.metrics?.[shortKey];
        if (!enDef) fail(`${file}: 指标 ${shortKey} 只在 zh 目录中定义`);
        checkMetricPair(file, shortKey, def, enDef);

        const { type, unit } = def;
        if (!['histogram', 'counter'].includes(type)) {
            fail(`${file}: 指标 ${name} 未知类型 ${type}（需在 gen-catalog 与通用取数层增加新形态）`);
        }
        if (unit && !unit.startsWith('{') && !UNIT_SUFFIX[unit]) {
            fail(`${file}: 指标 ${name} 未知单位 ${unit}（OTel→Prom 命名规则需更新 UNIT_SUFFIX）`);
        }

        const allowedKeys = def.attributes?.allowed ?? [];
        const requiredKeys = def.attributes?.required ?? [];
        for (const k of requiredKeys) {
            if (!allowedKeys.includes(k)) warn(`${file}: 指标 ${name} required 属性 ${k} 不在 allowed 列表`);
        }
        const attrs = allowedKeys.map((k) => resolveAttr(file, zh.attributes, k));
        const statusAttrs = attrs.filter((a) => isStatusKey(a.key));
        if (statusAttrs.length > 1) {
            warn(`${file}: 指标 ${name} 有多个 status/result 属性，取 ${statusAttrs[0].key} 作为展示状态维度`);
        }
        const statusAttr = statusAttrs[0] ?? null;

        // prom 基名（与 prom-query.js 实测序列一致）
        let prom = name.replace(/\./g, '_');
        if (UNIT_SUFFIX[unit]) prom += UNIT_SUFFIX[unit];
        if (type === 'counter') prom += '_total';
        if (promSeen.has(prom)) fail(`prom 序列名冲突：${name} 与 ${promSeen.get(prom)} 都推导出 ${prom}`);
        promSeen.set(prom, name);

        // card 推导
        const shape = type === 'histogram' ? (UNIT_SUFFIX[unit] ? 'duration' : 'sum') : (statusAttr ? 'count' : 'value');
        const nonStatusRequired = requiredKeys
            .filter((k) => !isStatusKey(k))
            .map((k) => promLabel(resolveAttr(file, zh.attributes, k).otel));
        let derivedCategory;
        if (nonStatusRequired.length === 0) derivedCategory = ['service_name'];
        else if (nonStatusRequired.length === 1) derivedCategory = [nonStatusRequired[0], 'service_name'];
        else derivedCategory = [nonStatusRequired[0], 'service_name', ...nonStatusRequired.slice(1)];
        if (!derivedCategory.length) fail(`${file}: 指标 ${name} 推导类目为空（required 全是状态属性？需人工定型）`);

        const statusEnum = statusAttr ? enumFromValueRange(statusAttr.valueRange) : [];
        if (statusAttr && !statusEnum.length) {
            warn(`${file}: 指标 ${name} 状态属性 ${statusAttr.key} 未能从 value_range 解析枚举（failedValues 为空，需 overlay 兜底）`);
        }

        const ov = overlay[name] || {};
        validateOverlayEntry(name, ov);
        // views 推导（三分类展示 spec；规则只管初始布局，正确性由交互自由度兜底，见设计文档 §4.3）
        const viewsClass = name.startsWith('gen_ai.agent.a2at.workflow.')
            ? 'workflow'
            : (type === 'histogram' ? 'histogram' : 'count');
        const rowAttr = attrs.find((a) => !isStatusKey(a.key)) ?? null;
        if (viewsClass !== 'workflow' && !rowAttr) {
            warn(`${file}: 指标 ${name} allowed 全是状态属性（行维度为空，count 柱状图形态）`);
        }

        const entry = {
            name,
            prom,
            type,
            unit,
            dim,
            desc: ov.desc ?? def.description ?? '',
            descEn: enDef.description ?? '',
            attributes: attrs.map((a) => {
                const values = a.values ?? (isStatusKey(a.key) ? enumFromValueRange(a.valueRange) : []);
                return {
                    key: a.key,
                    otel: a.otel,
                    type: a.type,
                    required: requiredKeys.includes(a.key),
                    ...(values.length ? { values } : {}),
                };
            }),
            views: {
                class: viewsClass,
                row: rowAttr ? promLabel(rowAttr.otel) : null,
                status: statusAttr ? promLabel(statusAttr.otel) : null,
                dropdowns: attrs.map((a) => promLabel(a.otel)),
            },
            card: {
                shape,
                category: derivedCategory,
                status: statusAttr ? promLabel(statusAttr.otel) : null,
                failedValues: statusEnum.filter((v) => !SUCCESS_WORDS.includes(v)),
                merge: false,
                dynamicCategory: false,
                format: {
                    decimals: unit === 's' ? 2 : 0,
                    integerTicks: shape === 'count' || shape === 'sum',
                    thousands: unit === 'token' || unit === '{token}',
                },
                caption: `${name.split('.').pop()} · ${unit || '值'}`, // overlay 未覆盖时的兜底文案
                ...(ov.card || {}),
            },
        };
        byName.set(name, entry);

        const groupKey = def.extension ? `extension:${def.extension}`
            : def.protocol ? `protocol:${def.protocol}`
                : `signal:${zh.signal}`;
        const groupName = GROUP_NAMES[groupKey] ?? `${def.extension || def.protocol || zh.signal} 信号`;
        if (!groupByName.has(groupName)) {
            groupByName.set(groupName, { group: groupName, source: file, metrics: [] });
            groups.push(groupByName.get(groupName));
        }
        groupByName.get(groupName).metrics.push(entry);
    }
}

for (const name of Object.keys(overlay)) {
    if (!byName.has(name)) fail(`overlay 引用了未知指标 ${name}（SDK yaml 中不存在；陈旧条目请清理）`);
}

/** 属性展示顺序（ATTR_ORDER）：source 分组 openan → a2a → gen_ai，组内 yaml 声明序（稳定排序保持首现顺序）。 */
const attrOrder = [...attrByName.entries()]
    .sort((a, b) => SOURCE_RANK[a[1]] - SOURCE_RANK[b[1]])
    .map(([otel]) => otel);

/* ---------------- emit ---------------- */

const total = groups.reduce((a, g) => a + g.metrics.length, 0);
const lockNote = head && head !== lockCommit ? `（sdk-lock.json 为 ${lockCommit.slice(0, 7)}，已陈旧）` : '（sdk-lock.json 锁定）';
const header = `/**
 * @generated by scripts/gen-catalog.mjs — DO NOT EDIT.
 * 修改请到 src/metric-catalog.overlay.js（展示覆盖层）或 SDK 信号目录 yaml，再跑 npm run gen:catalog。
 *
 * 源: observability-sdk-java @ ${head || lockCommit}${lockNote}
 *     src/main/resources/observability/{zh,en}/{a2at,agent,workflow}.yaml
 * desc 为 overlay 的展示文案（缺省用 yaml description）；descEn 来自 en yaml。
 * card spec 的推导规则见 scripts/gen-catalog.mjs 头注释，由 Phase 2 通用卡片消费。
 * ATTR_ORDER 为属性展示顺序（source 分组 openan → a2a → gen_ai，组内 yaml 声明序），
 * 详情页属性表排序用；目录外属性排最后（字母序兜底）。
 */
`;
const body = `export const METRIC_GROUPS = ${JSON.stringify(groups, null, 4)};

export const METRIC_TOTAL = METRIC_GROUPS.reduce((a, g) => a + g.metrics.length, 0);

/** 属性展示顺序：source 分组 openan → a2a → gen_ai（组内 yaml 声明序），详情页属性表排序用；表外属性排最后。 */
export const ATTR_ORDER = ${JSON.stringify(attrOrder, null, 4)};
`;
writeFileSync(OUT_PATH, `${header}${body}`);

console.log(`[gen:catalog] ${total} 个指标 / ${groups.length} 个分组 → ${OUT_PATH}`);
for (const [dim, count] of Object.entries(
    groups.flatMap((g) => g.metrics).reduce((acc, m) => { acc[m.dim] = (acc[m.dim] || 0) + 1; return acc; }, {}),
)) console.log(`[gen:catalog]   dim=${dim}: ${count} 个`);
for (const w of [...new Set(warnings)]) console.warn(`[gen:catalog] WARN: ${w}`);
if (warnings.length) console.warn(`[gen:catalog] 共 ${warnings.length} 条警告（不阻塞，请 review diff 时关注）`);
