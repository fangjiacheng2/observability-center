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

# 观测中心 API 参考

## 使用前必读

### 介绍

本文从插件（消费方）视角描述 **Observability Workflow Query Service** 的 HTTP 契约：
URL 拼接规则、请求参数、响应形态、错误语义，以及插件适配层对真实响应的实测约定
（附录 B）。查询服务自身的部署与实现不在本文范围。

调用方式：浏览器端直连。`baseUrl` 只含协议与主机（不含路径），插件自动拼接下述
路径；`baseUrl` 为空字符串表示与门户同源（走门户反代）。配置方式与优先级见
[用户指南](./用户指南.md) 2.3。

### 响应格式

- 全部接口返回 JSON；POST 请求体为 `application/json`。
- **Trace** 为 OTLP `resourceSpans` 形态：`resource → scopeSpans → spans`；span
  属性为 OTLP KeyValue，值使用 AnyValue 编码（`stringValue` / `intValue` /
  `doubleValue` / `boolValue` / `arrayValue` / `kvlistValue`）。
- **Log** 为 OTLP LogRecord 数组（`timeUnixNano` / `severityNumber` / `body` /
  `attributes` / `traceId` / `spanId` 等）。
- **Metric** 为 Prometheus range 序列形态：`series[].metric` 为标签集（含
  `__name__`），数据点为 `[timestamp, "字符串值"]`（值需解析为数字）。
- 多数响应带 `partial`（数据是否不完整）与 `sourceStatus`（后端数据源状态）
  字段，插件原样透传展示。

### 约束和限制

| 约束 | 说明 |
|---|---|
| 列表条数 | `limit` 上限 100（默认 50），超出按 100 截断 |
| 日志条数 | `limit` 默认 100，插件实际请求 200 |
| 无分页遍历 | 响应含 `nextCursor`，插件当前未使用游标翻页 |
| 指标保留期 | Prometheus 指标保留 1 年；超期后 Metric 卡片显示「指标已过期」降级提示（不算查询失败），Trace / Log 仍可查询 |
| 请求超时 | 默认 20000ms（`timeoutMs` 可配置） |
| 详情聚合 | 一次详情加载并行调用 4 个接口（见「典型调用流程」），任一失败则整体失败 |

### 认证

当前契约**不含认证**：插件不发送任何凭据（无 cookie / token / 自定义头）。
如需保护查询服务，由部署侧承担（同源反代 + 网关认证，或网络层隔离）。

### 错误语义

| 情形 | 插件行为 |
|---|---|
| 非 2xx 响应 | 读取响应体 `message` / `error` / `detail` 字段展示：`HTTP <status>：<detail>` |
| 响应非合法 JSON | 报 `响应不是合法 JSON（HTTP <status>）` |
| 超时 / 取消 | 报 `请求超时或已取消`（AbortController，`timeoutMs` 控制） |
| 网络失败 / 证书错误 | 报 `无法连接查询服务：<原始错误>`（浏览器证书错误通常只给 `Failed to fetch`，页面另行给出排查建议） |

## 1. 健康检查接口

`GET <baseUrl>/api/observability/healthz`

探活接口，无请求参数。插件 HTTP 客户端内置该方法，当前界面未消费（契约保留）。

## 2. Workflow 列表接口

`POST <baseUrl>/api/v1/observability/workflows`

**请求体**（JSON，各字段均有默认值，插件默认仅覆盖 `limit`）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `status` | string | `"all"` | 状态筛选 |
| `sort` | string | `"startedAt"` | 排序字段 |
| `order` | string | `"desc"` | 排序方向 |
| `limit` | number | `50` | 返回条数（1–100） |
| `from` / `to` | string | — | 时间范围过滤（`startedAt` 闭区间，字符串比较须同为 UTC 带 Z 的 ISO 8601）；插件在 token 基线取数时按窗口翻页拉全 |
| `cursor` | string | — | 游标翻页：传上一页最后一项的 `runId`，返回其后的条目（`nextCursor` 非空即有下一页） |
| `workflowType` | string | — | 按工作流类型精确过滤 |
| `keyword` | string | — | 关键词过滤（小写子串匹配） |

**响应**：

```json
{
  "items": [ { "runId": "…", "workflowId": "…", "workflowType": "…", "name": "…",
               "status": "…", "startedAt": "…", "durationMs": 2993,
               "spanCount": 33, "traceId": "…" } ],
  "nextCursor": null,
  "aggregates": { "total": 3, "success": 3, "error": 0, "successRate": 1, "avgDurationMs": 2993 },
  "facets": { "workflowTypes": [ { "value": "…", "count": 3 } ] },
  "meta": { "dataset": "…", "source": "…", "generatedAt": null },
  "partial": false,
  "sourceStatus": { }
}
```

| 字段 | 说明 |
|---|---|
| `items` | 运行摘要数组，字段同详情摘要（见接口 3），另含 `traceId`（详情加载的标识）与可选的 `stepCount` / `steps`（本次执行实际执行的步骤数与步骤清单，来自运行报告；步骤数列优先显示 `stepCount`） |
| `aggregates` | 列表页汇总卡片来源（任务总数 / 成功率 / 平均耗时） |
| `facets` | 按工作流类型的分面计数 |
| `meta` | 数据集标识与来源（列表页数据源徽标参考） |

## 3. Workflow 详情接口

`GET <baseUrl>/api/v1/observability/workflows/{runId}`

路径参数 `runId` 需 URL 编码。**响应**为运行摘要 + `psop` 工作流结构：

```json
{
  "runId": "…", "workflowId": "…", "workflowType": "…", "name": "…",
  "status": "…", "startedAt": "…", "durationMs": 2728, "spanCount": 33,
  "traceId": "…",
  "psop": { "sessionId": "…", "name": "…", "description": "…", "steps": [ … ] }
}
```

`psop.steps` 为工作流步骤定义（步骤名、负责智能体、自动化标记等）；Token 用量从 Trace span 上的 `gen_ai.usage.*` 属性与 Metric 接口的 `gen_ai_client_inference_usage_*_tokens_total` 信号合计（附录 B）。

## 4. Trace 查询接口

`POST <baseUrl>/api/v1/observability/workflows/{runId}/trace`

**请求体**（JSON）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `includeAttributes` | boolean | `true` | 返回 span 属性 |
| `includeEvents` | boolean | `true` | 返回 span 事件 |
| `includeLinks` | boolean | `true` | 返回 span 链接 |

**响应**：

```json
{
  "resourceSpans": [ {
    "resource": { … },
    "scopeSpans": [ { "scope": { … }, "spans": [ … ] } ]
  } ],
  "partial": false,
  "sourceStatus": { }
}
```

span 字段（实测）：`traceId` / `spanId` / `flags` / `name` / `kind` /
`startTimeUnixNano` / `endTimeUnixNano` / `attributes` / `status`。
**注意：实测返回无 `parentSpanId`**——span 层级由适配层按时间区间推导（附录 B）。

## 5. Log 查询接口

`POST <baseUrl>/api/v1/observability/workflows/{runId}/logs`

**请求体**（JSON）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `limit` | number | `100` | 返回条数（插件实际传 200） |

**响应**：

```json
{
  "items": [ { "timeUnixNano": "…", "observedTimestampUnixNano": "…",
               "severityText": "", "severityNumber": 9,
               "body": "…", "attributes": [ … ], "traceId": "…", "spanId": "…",
               "eventName": "…" } ],
  "nextCursor": null,
  "total": 128,
  "partial": false,
  "sourceStatus": { }
}
```

**实测注意**：`timeUnixNano` 可能为 `"0"`、`severityText` 可能为空——日志时间按
所属 span 对齐，级别按 `severityNumber` 判定；类别按 `eventName` 精确匹配五个
标准事件（`message` / `workflow` / `step` / `substep` / `agent.lcm`），未匹配的
（模拟器事件、系统 / 第三方输出、无事件名的历史数据）一律归原生日志
（附录 B）。

## 6. Metric 查询接口

`POST <baseUrl>/api/v1/observability/workflows/{runId}/metrics`

**请求体**（JSON）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `windowMin` | number | `5` | 查询窗口（分钟） |
| `step` | string | `"15s"` | 采样步长 |

**响应**：

```json
{
  "runId": "…", "workflowId": "…",
  "collection": { "from": "…", "to": "…" },
  "summary": { "workflowCount": 1, "workflowDuration": { "avg": 2728, "p95": null, "unit": "ms" }, "spanCount": 33 },
  "signals": [ {
    "name": "workflowCount", "metric": "gen_ai_agent_a2at_workflow_count_total",
    "unit": "count",
    "series": [ { "metric": { "__name__": "…", "…": "标签" }, "values": [ [ 1749, "1" ] ] } ]
  } ],
  "charts": { },
  "partial": false,
  "sourceStatus": { }
}
```

| 字段 | 说明 |
|---|---|
| `collection` | 采集窗口（Metric 页顶部「采集信息」行来源） |
| `summary` | 汇总统计（工作流计数 / 时长均值与 P95 / span 数） |
| `signals` | Prometheus range 序列数组，信号名对应附录 A 的 Prometheus 序列名 |
| `charts` | 实测可能为 `null`——图表由前端从 `series` 生成（附录 B） |

## 7. 服务级指标窗口查询接口

`POST <baseUrl>/api/v1/observability/metrics/window`

服务级窗口统计（跨 run：Counter / native Histogram 的窗口增量），窗口边界
`(from, to]`。单次窗口不超过 24h 时直接查询；更长时服务端按天切片后合并（最多
366 片即一年）。服务端向前最多回看约 1h 作为基线。插件在两处消费（`obs-api.js` 的
`getMetricWindow` 方法）：① 详情页工作流卡的「周期内」区块（耗时卡的耗时分布
直方图、次数卡的类型 × 状态热力图），窗口取列表页当前选中的周期（日 / 周 / 月等，
默认日；已过去的周期取完整周期，当前周期截到当下），缓存键带周期键，同一
(service, type, 周期) 的根卡共享请求；② 异常识别的耗时基线，窗口按本次执行锚定
（`[startedAt-24h, startedAt)`，本次执行不进自己的基线），缓存键带锚点时刻。
两处均为 60s TTL 缓存、失败清键重试。

**请求体**（JSON）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `service` | string | 否 | 选填：服务名，精确匹配 Prometheus `service_name` 标签（≤200 字符）；**缺省 = 跨全部服务查询**（`dimensions` 会含 `service_name`） |
| `metric` | string | 是 | 内置别名（插件用 `workflowDuration` / `workflowCount`）或 Prom 实际指标名 |
| `type` | string | 按情况 | 用实际指标名时必填：`counter` / `histogram` / `gauge` |
| `from` / `to` | string | 是 | 带时区 ISO 8601；周期区块传选中周期的起止时间，耗时基线传本次 run 的 `startedAt` 往前 24h（run 锚定） |

**响应**（histogram 形态，2026-12-10 实测）：

```json
{
  "scope": "service",
  "window": { "from": "…", "to": "…", "bounds": "(from,to]" },
  "metric": "workflowDuration", "type": "histogram",
  "groups": [ {
    "dimensions": { "gen_ai_agent_a2at_workflow_type": "…", "gen_ai_agent_a2at_workflow_status": "…", "…": "…" },
    "count": 2.0, "unit": "ms", "sum": 6183.0, "average": 3091.5,
    "buckets": [ { "lower": "3065.76…", "upper": "3074.07…", "boundary": 0, "count": 1.0 } ],
    "quality": { "status": "…", "reasons": [ "…" ] }
  } ],
  "partial": true,
  "sourceStatus": { }
}
```

| 字段 | 说明 |
|---|---|
| `groups` | 按保留标签分组；histogram 组的 `count` / `sum` 为窗口增量（插件不用服务端算好的 `average`） |
| `buckets` | **实测可为非 `null`**：`{lower, upper, boundary, count}` 对象数组，`lower` / `upper` 为全精度**字符串数值**；窗口桶差值未覆盖该组时为 `null` |
| `quality` / `partial` | 服务端交付质量信息（交付证据、采样边界等）；插件当前不消费 |

插件消费约定（`src/services/prom-query.js` 窗口 fetcher，均为实测行为）：

- duration 区块：groups 按根卡的 `gen_ai_agent_a2at_workflow_type` 过滤同类型组，
  跨组求和 `count` / `sum`、桶按 `lower|upper` 键归并计数；`buckets` 为 `null`
  或空时降级为「n 次 / 均值」统计行（不算查询失败）；
- count 区块：按 `workflowCount` 全服务查询，groups 按 (type, status) 聚合，
  `value` 为 `null` 的组（`overlapping_lifecycles` 等无效组）跳过；
- 数值与桶边界均经 `Number()` 收敛（字符串数值 → number），非有限值丢弃；
- 错误体 `{error: {code, message}}` 解包：优先取 `message`，缺省取 `code`。

## 附录 A：数据信号字典

观测 SDK 暴露的 **17 个 Metric 指标**（来源：信号目录 `a2at.yaml` / `workflow.yaml` /
`agent.yaml`），按详情页维度分组：A2A-T 消息 9 / 协作工作流 4 / Agent 4。

表中「查询服务基名」为接口实际返回的序列名基干：**histogram 型返回
`<基名>_count` / `<基名>_sum` / `<基名>_bucket` 三件套**（均值 =
`Σsum / Σcount`，按标签对齐后由前端计算）；**counter 型基名本身即序列名**
（多以 `_total` 结尾）。基名由 OTel 名推导（`.`→`_`；单位 ms 加
`_milliseconds`、s 加 `_seconds`，注记单位与空单位不加后缀；counter 加
`_total`），推导规则实现在 `scripts/gen-catalog.mjs`，产物
`src/metric-catalog.generated.js` 的 `prom` 字段即基名；
`src/services/metric-map.js` 的 `NAME_TO_BASE` 为同名映射（供测试与可用性
检查使用）。

### A.1 A2A-T 消息（9 个）

#### gen_ai.client.operation.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_client_operation_duration_seconds` |
| 类型 / 单位 | histogram / s |

A2A 协议操作耗时：一次 A2A 协议操作（SendMessage 发送消息、GetTask 查询任务等）
从发起到响应完成的耗时，反映智能体间协作通信的效率。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `operation.name` | `gen_ai.agent.a2a.operation.name` | string | 是 | |
| `gen_ai.system` | `gen_ai.system` | string | 否 | `A2A` |
| `error.type` | `error.type` | string | 否 | |

#### gen_ai.agent.a2a.streaming.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2a_streaming_duration_seconds` |
| 类型 / 单位 | histogram / s |

A2A 流式传输耗时：流式消息（SendStreamingMessage）从开始到结束的持续时长，
反映流式回传的及时性与连续性。属性同上（`operation.name` / `gen_ai.system` /
`error.type`）。

#### gen_ai.agent.a2at.task.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_task_duration_milliseconds` |
| 类型 / 单位 | histogram / ms |

协作任务时长：一个 A2A-T 协作任务（task-t）从创建到完成的端到端处理时长，是
衡量多智能体协作效率的核心指标。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `task.type` | `gen_ai.agent.a2at.task.type` | string | 是 | |
| `task.object` | `gen_ai.agent.a2at.task.object` | string | 否 | |
| `task.status` | `gen_ai.agent.a2at.task.status` | string | 否 | `completed` / `failed` / `cancelled` |

#### gen_ai.agent.a2at.task.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_task_count_total` |
| 类型 / 单位 | counter / — |

协作任务计数：累计处理的协作任务数量，按任务类型与任务对象（runId）维度累计，
反映协作吞吐量。属性同上（`task.type` / `task.object` / `task.status`）。

#### gen_ai.agent.a2at.negotiation.rounds

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_negotiation_rounds` |
| 类型 / 单位 | histogram / {round} |

谈判轮次：一次多智能体协商（negotiation-t）达成结果所经历的轮次数，轮次越多
说明达成一致的代价越高。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `negotiation.id` | `gen_ai.agent.a2at.negotiation.id` | string | 否 | |
| `negotiation.result` | `gen_ai.agent.a2at.negotiation.result` | string | 否 | |

#### gen_ai.agent.a2at.negotiation.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_negotiation_count_total` |
| 类型 / 单位 | counter / — |

谈判计数：累计发生的协商数量，按协商结果（accepted 达成 / rejected 拒绝等）
统计，反映协商成败分布。属性：`negotiation.result`（`gen_ai.agent.a2at.negotiation.result`，
string，选填）。

#### gen_ai.agent.a2at.notification.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_notification_count_total` |
| 类型 / 单位 | counter / — |

通知次数：协作过程中通过 notification-t 扩展发出的通知数量，按通知主题
（fault-alert 告警、progress-report 进度等）累计，反映对外通告的频率。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `notification.topic` | `gen_ai.agent.a2at.notification.topic` | string | 否 | |
| `notification.result` | `gen_ai.agent.a2at.notification.result` | string | 否 | `sent` / `failed` |

#### gen_ai.agent.a2at.authorization.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_authorization_count_total` |
| 类型 / 单位 | counter / — |

授权次数：Authorization-T 各阶段的授权次数累计，必填 `authorization.stage`
（如 `preauthorize` / `execute`）区分预授权与授权执行，按策略操作类型
（新增 / 修改 / 删除）统计，反映安全管控强度。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `authorization.stage` | `gen_ai.agent.a2at.authorization.stage` | string | 是 | 如 `preauthorize` / `execute` |
| `authorization.policy.operation.type` | `gen_ai.agent.a2at.authorization.policy.operation.type` | string | 否 | |
| `authorization.result` | `gen_ai.agent.a2at.authorization.result` | string | 否 | `allowed` / `denied` / `error` |

#### gen_ai.agent.a2at.authorization.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_authorization_duration_milliseconds` |
| 类型 / 单位 | histogram / ms |

授权耗时：单次授权的处理时长分布，按 `authorization.stage` 区分各授权阶段，
反映授权链路对操作时延的额外开销。属性同上（`authorization.stage` /
`authorization.policy.operation.type` / `authorization.result`）。

### A.2 协作工作流（4 个）

#### gen_ai.agent.a2at.workflow.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_workflow_duration_milliseconds` |
| 类型 / 单位 | histogram / ms |

工作流时长：一条工作流从启动到结束的总时长，按工作流类型与状态
（completed / failed）统计，反映流程级执行效率。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `workflow.type` | `gen_ai.agent.a2at.workflow.type` | string | 是 | |
| `workflow.status` | `gen_ai.agent.a2at.workflow.status` | string | 是 | |

#### gen_ai.agent.a2at.workflow.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_workflow_count_total` |
| 类型 / 单位 | counter / — |

工作流计数：累计执行的工作流数量，按类型与状态统计，反映工作流吞吐与成败分布。
属性同上（`workflow.type` / `workflow.status`）。

#### gen_ai.agent.a2at.step.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_step_duration_milliseconds` |
| 类型 / 单位 | histogram / ms |

工作流步骤耗时：工作流内单个步骤由负责智能体完成的耗时，用于横向对比各步骤、
定位慢步骤。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `workflow.step.status` | `gen_ai.agent.a2at.workflow.step.status` | string | 是 | |
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | 是 | |

#### gen_ai.agent.a2at.step.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_step_count_total` |
| 类型 / 单位 | counter / — |

工作流步骤终态次数，按 Agent 和执行状态统计。属性同上
（`workflow.step.status` / `gen_ai.agent.name`）。

### A.3 Agent（4 个）

#### gen_ai.agent.a2at.substep.duration

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_substep_duration_milliseconds` |
| 类型 / 单位 | histogram / ms |

子步骤耗时：智能体内部子步骤（substep）的处理时长，按智能体与执行状态
（success / failed）统计，用于细粒度定位智能体内部的性能瓶颈。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | 是 | |
| `substep.status` | `gen_ai.agent.a2at.substep.status` | string | 是 | |

#### gen_ai.agent.a2at.substep.count

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_agent_a2at_substep_count_total` |
| 类型 / 单位 | counter / — |

Agent 子步骤终态次数，按 Agent 和执行状态统计。属性同上
（`gen_ai.agent.name` / `substep.status`）。

#### gen_ai.client.inference.usage.input_tokens

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_client_inference_usage_input_tokens_total` |
| 类型 / 单位 | counter / token |

模型调用输入 token 数；仅真实模型返回用量时记录。

| 属性名 | OTel 全名 | 类型 | 必填 | 取值 |
|---|---|---|---|---|
| `gen_ai.operation.name` | `gen_ai.operation.name` | string | 是 | |
| `gen_ai.provider.name` | `gen_ai.provider.name` | string | 是 | |
| `gen_ai.token.modality` | `gen_ai.token.modality` | string | 是 | |
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | 否 | |
| `gen_ai.request.model` | `gen_ai.request.model` | string | 否 | |

#### gen_ai.client.inference.usage.output_tokens

| 项 | 值 |
|---|---|
| 查询服务基名 | `gen_ai_client_inference_usage_output_tokens_total` |
| 类型 / 单位 | counter / token |

模型调用输出 token 数；仅真实模型返回用量时记录。属性同上
（`gen_ai.operation.name` / `gen_ai.provider.name` / `gen_ai.token.modality` /
`gen_ai.agent.name` / `gen_ai.request.model`）。

## 附录 B：适配层对真实响应的实测约定

以下特征**以实测为准**（查询服务接口文档未写明），适配层
（`src/services/obs-adapter.js`）据此转换视图模型：

1. **Span 没有 `parentSpanId`**：层级按时间区间推导——同一 service 可有两个
   `a2at.workflow`（外层编排 + 内层 PSOP 执行），被委托的子流程（另一 service）
   在时间上被主流程的某个步骤完整包住；
2. **日志没有类别 / 可用时间戳 / 级别文本**：`timeUnixNano` 为 `"0"`、
   `severityText` 为空，只有 `severityNumber`；类别按 `eventName` 精确匹配
   五个标准事件（`message` / `workflow` / `step` / `substep` / `agent.lcm`），
   未匹配的一律归原生日志（不再按属性猜测），时间按所属 span 对齐；
3. **指标 `type` 为 `null`、`charts` 为 `null`**：类型从 Prometheus 名称后缀
   推导（`_total` → counter 等），图表由前端从 `series` 生成；
4. **数据点是 `[timestamp, "字符串值"]`**：Prometheus range 形态，值需解析为
   数字；
5. **`*.duration` 对应 histogram 三件套**：均值 = `Σsum / Σcount`（按标签对齐）；
6. **禁用 PromQL `rate` / `increase` / `histogram_quantile`**：采集端每个 run 启动
   新 JVM，累计值首样本即终值，rate 类函数结果恒为 0 或空（已实测）；跨 run
   隔离依靠服务端按 run 推导的查询窗口，而非 `run_id` 标签；
7. **指标保留 1 年**：超期卡片显示「指标已过期」降级提示（不算查询失败），
   Trace / Log 持久保留；
8. **任务 / 步骤的自动化标记不在列表与详情接口中**：任务级取自 Trace 各
   workflow span 的 `gen_ai.agent.a2at.workflow.automated`（合并全部上报值，
   任一 `false` 即含人工），步骤级取自对应 step span 的
   `gen_ai.agent.a2at.workflow.step.automated`；未上报显示「未上报」。

## 典型调用流程

列表页只调 1 个接口；用户选中某个运行后，详情按 `traceId` 并行调用 4 个接口：

```text
进入 /observation
  └─ POST /api/v1/observability/workflows        { limit: 50 }        → 列表 + 汇总卡片

点开任务（按 traceId）
  ├─ GET  /api/v1/observability/workflows/{id}                        → 摘要 + psop
  ├─ POST /api/v1/observability/workflows/{id}/trace
  │        { includeAttributes: true, includeEvents: true, includeLinks: true }
  ├─ POST /api/v1/observability/workflows/{id}/logs   { limit: 200 }
  └─ POST /api/v1/observability/workflows/{id}/metrics { windowMin: 5, step: "15s" }
```

四个接口全部成功后由适配层组装为完整任务视图；
任一失败则详情页显示错误与排查建议。

**Metric 页签的指标取数另走 run 级快照**（API 模式下 17 张指标卡共享）：

```text
进入 Metric 页签
  └─ POST /api/v1/observability/workflows/{id}/metrics { windowMin: 0 }
       → run 级快照（60s TTL 缓存；windowMin: 0 触发服务端按 run 时间窗取数：
         startedAt-15s ~ startedAt+duration+30s）
```

详情加载时的 `getMetrics`（`windowMin: 5`）用于图表兜底；
Token 总数 = Trace span 上 `gen_ai.usage.*` 属性之和 + Metric 信号中 `gen_ai_client_inference_usage_*_tokens_total` 最后采样值之和（`tokens.metricTokens`）；
Metric 页签挂载后改用快照请求（整页 1 个请求取代每卡 1 个，页签切换 / 重选
同一 run 命中缓存零请求；失败不缓存，重新挂载即重试）。

**详情页 workflow 卡的「周期内」区块另走服务级窗口查询**（跨 run 统计，
窗口为列表页选中的周期）：

```text
详情页 workflow 卡挂载
  ├─ POST /api/v1/observability/metrics/window
  │        { service, metric: "workflowDuration", from: 周期起点, to: 周期终点 }
  │        → duration 卡：同类型直方图（buckets）或次数/均值统计行（降级）
  └─ POST /api/v1/observability/metrics/window
           { metric: "workflowCount", from: 周期起点, to: 周期终点 }
           → count 卡：类型 × 状态热力图
```

两类窗口查询各自 60s TTL 缓存（run 窗口快照之外的第二条取数链路）；
失败显示错误行，不静默清零。异常识别的耗时基线也走该接口，窗口按本次执行锚定、
不带 service：`{ metric: "workflowDuration", from: startedAt-24h, to: startedAt }`。

## 前端内部路由清单

插件向门户注册的菜单与路由（`plugin.manifest.json`，门户 `bundled-plugins.json`
预置注册）：

| 路由 | menuId | 菜单（labelKey） | order | 说明 |
|---|---|---|---|---|
| `/observation` | `metrics-observation` | `Observability Center`（可观测中心） | 7 | 列表 + 详情 |
| `/observation/third-party` | `third-party-observability` | `Third-party Observability`（三方可观测） | 8 | 三方组件卡片（`componentExport: ThirdPartyObservability`） |

两个菜单项通过 `group: "Observability Center"` 折叠为门户 Header 的一个父菜单；
bundle 加载时把中英文文案注册进门户 i18n。
