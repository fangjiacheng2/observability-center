<!--
Copyright (c) 2026 Huawei Technologies Co., Ltd.
All Rights Reserved.

SPDX-License-Identifier: Apache-2.0

   Licensed under the Apache License, Version 2.0 (the "License"); you may
   not use this file except in compliance with the License. You may obtain
   a copy of the License at

        http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
   WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
   License for the specific language governing permissions and limitations
   under the License.
-->

# 观测中心 总体设计

> 本文描述**当前实现**的设计事实。功能演进后须同步更新本文（配套章节见文末索引）。

## 1. 系统架构总览

观测中心是 OpenAN Portal 的可观测插件，以 UMD bundle 形态由门户 bundle-loader 加载。
`react` / `react-dom` / `@openan/portal-sdk` 为构建 externals，由门户宿主提供
（插件与门户共享同一 React 运行时与 PortalContext 单例）。数据全部来自远端
（查询服务或内置模拟 JSON），插件自身无存储、无后端。

```mermaid
flowchart TB
    subgraph portal["OpenAN Portal（宿主）"]
        loader["bundle-loader：bundled-plugins.json 预置注册<br/>plugin.manifest.json → index.js"]
        host["React / ReactDOM / OpenANPortalSDK<br/>（externals 单例）"]
    end

    subgraph plugin["observation-center 插件"]
        cfg["lib/config：运行时配置<br/>（5 级优先级）"]
        hook["hooks：数据源裁决"]
        svc["services：HTTP + OTLP 适配"]
        view["views / ui：三视图渲染"]
    end

    QS["Observability Workflow Query Service<br/>（浏览器直连）"]
    MOCK[("mock-collab-tasks.json<br/>（构建时生成）")]
    THIRD["Langfuse v4 / Grafana / Prometheus<br/>（新标签页）"]

    loader --> plugin
    host -.-> plugin
    cfg --> hook --> svc --> view
    svc -->|"<baseUrl> 配置"| QS
    svc -->|"未配置"| MOCK
    view -.->|"window.open"| THIRD
```

## 2. 领域模型

插件不定义观测数据，只消费查询服务返回的三类原始数据并转换为视图模型
（`src/services/obs-adapter.js`，纯函数）：

| 领域对象 | 来源 | 视图模型 | 关键转换 |
|---|---|---|---|
| 协作任务（运行） | 列表/详情接口摘要 | `task`（摘要 + `psop` + 派生字段） | Trace span `gen_ai.usage.*` + metrics 信号 → Token 明细（`tokenTotal` = trace + metric）；任务/步骤自动化标记取自 Trace span 属性 |
| Span | Trace 接口 OTLP `resourceSpans` | 扁平 span 列表 + 挂接树 | 层级按时间区间推导（无 `parentSpanId`）；操作名映射；`kind`/`status` 规范化 |
| 日志 | Log 接口 OTLP LogRecord | 按维度分类的日志列表 | 类别按事件名精确匹配五个标准事件（未匹配归原生日志）；时间对齐所属 span |
| 指标 | Metric 接口 Prometheus range | 17 张指标卡数据 | 序列基名对账（`NAME_TO_BASE`）；histogram 均值前端计算 |

**维度归属**是贯穿三个信号视图的组织轴：`message`（A2A-T 消息，9 信号）/
`workflow`（协作工作流，4 信号）/ `agent`（Agent，4 信号）；Log 页另加
`native`（非信号目录事件）。17 个 Metric 信号的定义（OTel 名、线上基名、属性、双语
含义、card 展示 spec）集中在 `src/metric-catalog.generated.js`
（`scripts/gen-catalog.mjs` 从 SDK 信号目录 yaml 生成，见决策 9），是字典页与
[API 参考](zh/观测中心API参考.md) 附录 A 的事实源。

**各视图共享同一份 task 视图模型**：原始信号详情（Metric/Trace/Log/字典
四页签）是同一数据的不同投影。

## 3. 执行链路

### 3.1 列表加载

```text
门户加载插件（bundle-loader 注册菜单/路由）
  → useCollabTasks.reload()
     → loadRuntimeConfig()          异步拉取 runtime-config.json（404 = 未接入，静默）
     → 数据源裁决：
        ├─ 已配置 → createObsClient(cfg) → listWorkflows({ limit })  （source='api'）
        └─ 未配置 → fetch(mock-collab-tasks.json)                    （source='mock'）
     → buildListMeta / buildListTask → 周期看板 + 执行列表
     （KPI / 环比 / 类型聚合 / 趋势图由客户端从列表数据计算）
```

### 3.2 详情加载（按 traceId）

选中任务后并行调用 4 个接口（`getWorkflow` / `getTrace` / `getLogs` /
`getMetrics`），`buildTask` 组装完整视图模型；任一失败整体失败，详情页显示
错误与排查建议。详情就绪前先用列表摘要占位渲染，避免空白。

### 3.3 指标取数（run 级快照）

Metric 页签的 17 张指标卡不使用详情加载那次 `getMetrics`，另走 run 级快照
（`src/services/prom-query.js` 的 `loadRunSnapshot`）：

- 一次 `getMetrics({ windowMin: 0 })` 拉回全量序列，按序列名索引，18 卡共享
  （每卡一请求的 ~23 个并发收敛为整页 1 个）；取数统一走
  `fetchMetricRows`，按目录 card spec 把序列转成四种形态的行结构
  （duration / count / sum / value）；
- 快照带 60s TTL 缓存（run 数据不可变，仅防进行中 run 追加样本）；页签切换 /
  重选同一 run 命中缓存零请求；失败不缓存，重新挂载即重试；
- `windowMin: 0` 触发服务端按 **run 时间窗**取数（startedAt-15s ~
  startedAt+duration+30s）；
- 超过保留期（1 年，`METRIC_RETENTION_MS`）的 run 直接显示「指标已过期」降级态，
  不发请求。

## 4. 数据源设计

**双数据源同构**：内置模拟数据（`scripts/gen-mock-tasks.mjs` 构建时生成）与
查询服务响应保持同一形状（Jaeger span 命名、Prometheus 指标、LogRecord、
`signals` 采样），视图层尽量不感知数据源差异；条件型信号只在任务触发过时
采样，保证 mock 模式下各视图行为与 API 模式一致。

**裁决规则**：是否"已配置"以部署期配置文件（异步加载）为准；数据源标识用
**实际加载列表时**走的数据源（而非配置瞬时值）——列表加载完成后 `source`
即确定，之后打开详情必须与列表同源，避免串到另一条路径。首屏先按"未配置"
渲染（徽标显示「正在连接数据源…」），配置文件加载完再定数据源，避免本该走
API 的环境闪现 mock 数据。

**错误如实策略**：API 模式先标记 `source='api'` 再请求——即使失败，徽标如实
显示「查询服务 · 连接失败」而不是误报成模拟数据；连接失败原因经
`lib/net-error.js` 解释后在详情页给出排查建议。

## 5. API 约定

与查询服务的契约（接口、请求参数、响应形态、错误语义、实测约定）从消费方
视角完整规定在 [API 参考](zh/观测中心API参考.md)，本文不重复。要点：

- 浏览器直连，`baseUrl` 空字符串 = 与门户同源（走门户反代）；
- 契约无认证，插件不发送任何凭据；
- Trace 为 OTLP 形态、Log 为 LogRecord、Metric 为 Prometheus range 序列；
- 适配层对响应形态的 5 条实测约定（无 parentSpanId、日志字段缺失、charts 为
  null 等）见 API 参考附录 B——**以实测为准**，是适配层存在的主要理由。

## 6. 前端架构

### 6.1 目录与分层

见[开发指南](zh/开发指南.md) 4.1 的逐文件结构表。分层边界：`lib/config.js`
是唯一的环境信息入口；`services/obs-api.js` 只认 baseUrl；`obs-adapter.js`
纯函数；`metric-map.js` 只做名称与图表映射。

### 6.2 UMD 构建

`vite.bundle.config.js`：入口 `src/index.jsx`，输出 UMD
（`window.__OPENAN_PLUGIN__observation_center`）+ 单 CSS 文件 + 原样拷贝的
`plugin.manifest.json`（自定义 Vite 插件 `emit-plugin-manifest-json` 产出）。
`process.env.NODE_ENV` 构建期内联为 `production`（react/jsx-runtime 在运行时
引用 `process`，浏览器没有该对象会让 UMD 工厂函数在注册前崩溃）。

### 6.3 i18n 抢注

门户 bundle-loader 在插件脚本执行**之后**才注册 manifest 的 labelKey，且跳过
已注册的 key（`i18n.exists`）——先注册者胜。`src/i18n/menu-labels.js` 在模块
加载时同步注册 zh 文案，并以多档延迟（0/300/1000/2500ms）+ i18n
`initialized` 事件重注册（`addResource` 幂等）兜底门户 i18n 晚初始化，从而
无需修改门户主包即可获得正确中文菜单。

### 6.4 关键交互架构

- **周期看板**：列表页按日 / 周 / 月 / 季 / 年组织，KPI、环比、按类型聚合与
  期内趋势图全部由客户端从已拉取的列表数据计算（`task-list.jsx` 的
  `computeMetrics`），不依赖服务端聚合接口（代价：统计口径随 `limit` 截断）；
- **异常识别摘要条**：详情页头部三态摘要条（琥珀异常 / 中性无异常 / 未检测不
  渲染）；检测器 = 视图模型层纯函数，逐项展示：结构完整性（终态步骤未执行）、
  A2A 消息序列（无效重试：同一请求全部失败且不少于 2 次；重复循环：同一父节点
  下的调用路径重复不少于 3 次，且各次的业务目标与应答相同）、
  资源基线（duration 尾部分位、token 均值 ×3）；基线窗口 run 锚定（[startedAt-24h,
  startedAt)，本次 run 不进自己的基线），定位按症状分派（结构 → 业务观测 /
  无效重试与重复循环 → Trace 页签 / 资源 → Metric 页签）；
- **可折叠拓扑**：左侧拓扑默认折叠为 46px 窄条（竖排标签 + 展开按钮），
  展开约 1/4 宽度；拓扑为分层 DAG（层级由 Span 跨服务父子链推导），节点可
  自由拖动（位置不持久化），边聚合跨服务调用；
- **锁定双栏**：Trace/Log 页签锁定整页高度、日志列表与属性查看器左右分栏
  各自独立滚动；loading/error 态不锁（错误提示可能超一屏）；
- **Span → Log 联动**：Span 详情可跳转 Log 页签并按 spanID 筛选；
- **列宽记忆**：`hooks/useResizableColumns.js` 把拖过的列宽持久化到
  localStorage（CSS 变量输出给 grid；双击手柄恢复自适应）；
- **字体规范**：全部界面文字（含 SVG 文字）≥ 12px，拓扑 SVG 按渲染缩放补偿。

## 7. 配置系统

`lib/config.js` 的 `getObsConfig()` 每次调用重新计算（便于测试与热更新），
合并顺序（后者覆盖前者）：

```text
内置默认值 → 部署期配置文件 → 全局变量 → URL 查询参数
```

设计要点：

- **空字符串 `baseUrl` 仅在允许空值的来源（查询参数 / 全局变量 / 配置文件）
  中表示"同源"**；纯空白是无效值，不能被当成同源启用——`normalize()` 的
  注释有完整语义说明；
- 旧全局 `__OPENAN_OBS_DATA_URL__` 非 `.json` 地址视作 baseUrl 兼容
  （legacy 分支）；
- `runtime-config.json` 的定位：插件按**自身脚本的地址**推导配置文件位置
  （从 `document.scripts` 匹配 `observation-center/index.js`），不写死
  `/plugins/` 前缀——换目录名时配置文件跟随 index.js 即可。

## 8. 关键设计决策

| # | 决策 | 内容与理由 |
|---|---|---|
| 1 | **地址解耦** | 所有环境信息走运行时配置，代码与构建产物零硬编码；部署期配置文件不打进 bundle、不提交仓库，换环境只替换该文件。这是"换环境零重建"的唯一机制 |
| 2 | **路由键唯一用 traceId** | 每次执行的 trace 唯一；workflowId 是工作流定义标识不做路由，runId 仅作展示/兼容字段。无 traceId 的运行详情呈空态、**不做兜底**——避免把"查不到"伪装成"正常但没数据" |
| 3 | **OTLP 适配实测优先** | 查询服务响应的 5 条实测特征（API 参考附录 B）以代码实测为准，适配层据此转换；快照 `obs-api-sample.json` 是事实源，响应形态变化先更新快照再改适配层 |
| 4 | **指标定稿**（run 窗口取数） | 17 张指标卡走 run 级快照：`windowMin: 0` 触发服务端按 run 时间窗取数；**禁用 `rate` / `increase` / `histogram_quantile`**（采集端每 run 新 JVM，累计值首样本即终值，rate 类结果恒 0 或空，已实测）；快照 60s TTL；指标保留 1 年，超期显示降级提示（Trace/Log 持久保留）。取数统一走 `fetchMetricRows` 四种形态（duration = 三件套均值 `Σsum / Σcount`、count = counter 分组、sum / value 直读末值） |
| 5 | **先标记数据源再请求** | API 模式先置 `source='api'` 再发请求；失败如实显示「连接失败」而非回退误导成 mock。错误提示给出可操作排查建议（`lib/net-error.js`） |
| 6 | **i18n 抢注** | 见 6.3；不动门户主包 |
| 7 | **字体 ≥ 12px** | 可观测界面全部文字（含 SVG）≥ 12px，拓扑 SVG 按渲染缩放补偿渲染字号 |
| 8 | **看板客户端聚合** | 列表页 KPI / 环比 / 类型聚合 / 趋势图全部由前端从列表数据计算，无需服务端聚合接口；统计口径随 `limit` 截断（只覆盖已拉取的执行） |
| 9 | **指标目录生成** | 指标清单 / 类型 / 单位 / 属性 / 双语含义读自 `complaint-observability-demo/.vendor` 的 SDK yaml（`bootstrap.ps1` 按 `sdk-lock.json` 锁定）；`metric-catalog.overlay.js` 只存 desc 与 card 差异项；`npm run gen:catalog` 生成 `metric-catalog.generated.js`（提交 git，diff 即 review）；生成器对 vendor 缺失 / zh-en 不一致 / overlay 非法引用 / 序列名冲突 fail-loud（exit 1）。**理由**：指标清单、序列名、类型、单位、属性表都是 SDK yaml 里已有的机械字段，手工抄写工作量大，且易出错漏，所以改为脚本转写。坐标轴用哪个维度、卡片标题这类展示语义在数据里不存在，无法按数据自动推导，因此由固定规则推导默认值，不合意之处用 overlay 覆盖；overlay 里每个指标只有一行说明和少量差异项，新指标可以不写条目。遇到未知的指标类型、单位或 overlay 字段时，生成器直接报错退出，不会生成错误的卡片；重复生成的产物相同，产物提交 git，diff 即人工核对 |
| 10 | **指标展示的数据前提** | ① 采集端每次执行启动新 JVM，计数器从 0 起、首个样本即终值，执行结束后进程退出；② 直方图是 native（指数桶）形态，整条直方图是一条序列，count / sum / buckets 都在样本里，`_bucket` / `_sum` / `_count` 只存在于更早的 classic 数据；③ 桶网格按流自适应（同一次执行内 scale 5 与 8 并存），但网格是嵌套的（2^(k/32) = 2^(8k/256)），细桶完整落在唯一一个粗格内；④ exemplar 是采样，值和 span 指针真实、数量不可靠，已退出前端链路。由 ① 得出决策 4（禁用 rate 类函数）；由 ② 得出取数读序列的 `histograms` 字段；由 ③ 得出决策 11 的无损归并 |
| 11 | **指标卡片聚合规则** | **根工作流**：带 `workflow.name` 或 `workflow.id` 标签的 span 是工作流 span；沿 `parentSpanId` 上溯，父链中没有其他工作流 span 的是根，多个根都展示。工作流卡按根的 `workflow.type` 筛选序列，耗时取 `Σsum / Σcount`，次数取本体值之和，没有候选序列时耗时用根 span 的时长代替；span 上的 `workflow.status` 是生命周期值，与序列上的终态标签不同源，不作匹配键。**桶归并**：格宽取全部桶 `log2(upper / lower)` 的最大值，每个桶按 `floor(log2(lower) / 格宽)` 归格、计数相加，因网格嵌套而不损失数据；列数超过 10 或相邻列显示标签相同时格宽翻倍后重新归并（`prom-query.js` 的 `bucketGridCells` / `displayGrid`）。**直方图卡片**：每个维度一个页签，横轴固定为数值桶，每个维度取值一个系列、其余维度合并求和；维度不少于 2 个时末位加「维度筛选」页签，级联筛选后按状态维度分组、不再聚合。**计数卡片**：页签结构相同；维度页签横轴为维度取值、柱高为其余维度合并后的本体值合计；筛选页签可切换横轴维度（默认取目录的 `views.row`，否则第一个维度）。规则细节见[开发指南](zh/开发指南.md) 4.5 |

**指标卡片链路现状**：目录 `src/metric-catalog.generated.js` 由 SDK yaml +
overlay 生成（决策 9）；API 模式 17 张卡全部由 `SpecMetricCard`（card spec
驱动）渲染，取数统一走 `prom-query.js` 的 `fetchMetricRows`；17 个专卡组件、
17 个 `fetchXxx` 函数与 `FINALIZED_METRIC_CARDS` 注册表已删除
（`finalized-metric-cards.jsx` 与 `prom-query.js` 合计净删约 1260 行）。
`metric-map.js` 的 `resolveMetricCharts` / `NAME_TO_BASE` 无 UI 消费方，由测试
与可用性检查使用。新增指标流程见[开发指南](zh/开发指南.md) 4.4 与 FAQ 5.2。

## 文档索引

| 文档 | 职责 |
|---|---|
| [README_zh.md](../README_zh.md) | 速览与索引 |
| [用户指南](zh/用户指南.md) | 功能、启动、配置、操作步骤、FAQ |
| [API 参考](zh/观测中心API参考.md) | 查询服务契约 + 17 个 Metric 信号字典（附录 A）+ 实测约定（附录 B） |
| [开发指南](zh/开发指南.md) | 代码结构、扩展点、测试 |
| [构建与部署](zh/插件构建与部署.md) | 构建产物、门户集成、换环境、排错 |
