# 投诉处理 Demo 信号覆盖与全量查询

本文以当前分层 PSOP 的四 JVM 运行方式为准。先启动本地存储并执行一次带遥测的成功案例：

```powershell
.\scripts\start.ps1
.\scripts\run-four-jvm.ps1 -Case success -RunId signal-check-001 -EnableTelemetry
.\scripts\verify-storage.ps1 -Case success -RunId signal-check-001 -ServiceName complaint-waimo
```

`success` 用于查看完整正常链路；`authorization-denied` 用于查看授权拒绝、workflow failed 和 step failed 的信号。

## 当前已覆盖的信号

### Trace

| 信号 | 当前产生位置 | 成功案例中的情况 |
| --- | --- | --- |
| `workflow` | WAIMO 与 Transport 各自执行 workflow | 两个 workflow 位于同一 Trace 中 |
| `step.<step>` | Workflow Engine 执行的每个实际步骤 | WAIMO 6 个步骤，Transport 10 个实际步骤 |
| `SendMessage` CLIENT / SERVER | WAIMO → Transport、Transport → OMC、OMC 内部任务调用 | 带扩展、任务、步骤、业务工单/电路、故事消息索引和 `context_id` 等属性 |

WAIMO 发往 Transport、Transport 发往 OMC 的 HTTP 请求都传递 `traceparent`。因此可在 Jaeger 的同一个 Trace 里展开 workflow、step 和 A2A span 的父子关系。

### Metric

本表按最新 SDK 的维度定义整理；短生命周期 Demo 的指标由 Collector 汇聚，计数值按进程和时间序列观察，不应当作单个 run 的唯一标识。

下表的“Prometheus 名称”是实际查询名。Histogram 会额外生成 `_bucket`、`_count`、`_sum` 三条时间序列。

| 逻辑指标 | Prometheus 名称 | 覆盖情况 | 主要维度 |
| --- | --- | --- | --- |
| workflow 次数 | `gen_ai_agent_a2at_workflow_count_total` | WAIMO、Transport 的成功和失败工作流 | `gen_ai_agent_a2at_workflow_type`、`gen_ai_agent_a2at_workflow_status`、`service_name` |
| workflow 耗时 | `gen_ai_agent_a2at_workflow_duration_milliseconds_{bucket,count,sum}` | 同上 | `gen_ai_agent_a2at_workflow_type`、`gen_ai_agent_a2at_workflow_status`、`service_name` |
| step 耗时 | `gen_ai_agent_a2at_step_duration_milliseconds_{bucket,count,sum}` | 所有实际执行的 PSOP step | `gen_ai_agent_a2at_workflow_step_status`、`gen_ai_agent_name`、`service_name` |
| step 次数 | `gen_ai_agent_a2at_step_count_total` | 每个实际执行的 PSOP step | `gen_ai_agent_a2at_workflow_step_status`、`gen_ai_agent_name`、`service_name` |
| substep 次数 | `gen_ai_agent_a2at_substep_count_total` | Agent 实际执行的子步骤 | `gen_ai_agent_a2at_substep_status`、`gen_ai_agent_name`、`service_name` |
| Task-T 次数 | `gen_ai_agent_a2at_task_count_total` | 工作流任务与区域诊断/修复子任务 | `gen_ai_agent_a2at_task_type`、`gen_ai_agent_a2at_task_object`、`gen_ai_agent_a2at_task_status`、`service_name` |
| Task-T 耗时 | `gen_ai_agent_a2at_task_duration_milliseconds_{bucket,count,sum}` | 同上 | `gen_ai_agent_a2at_task_type`、`gen_ai_agent_a2at_task_object`、`gen_ai_agent_a2at_task_status`、`service_name` |
| Agent 子步骤耗时 | `gen_ai_agent_a2at_substep_duration_milliseconds_{bucket,count,sum}` | 每一次 MockAgent 任务 | `gen_ai_agent_name`、`gen_ai_agent_a2at_substep_status`、`service_name` |
| A2A 客户端调用耗时 | `gen_ai_client_operation_duration_seconds_{bucket,count,sum}` | 跨 JVM 的 A2A `SendMessage` 调用 | `gen_ai_agent_a2a_operation_name`、`service_name` |
| 授权次数 | `gen_ai_agent_a2at_authorization_count_total` | 网络操作授权 | `gen_ai_agent_a2at_authorization_stage`、`gen_ai_agent_a2at_authorization_policy_operation_type`、`gen_ai_agent_a2at_authorization_result`、`service_name` |
| 授权耗时 | `gen_ai_agent_a2at_authorization_duration_milliseconds` | 网络操作授权 | `gen_ai_agent_a2at_authorization_stage`、`gen_ai_agent_a2at_authorization_policy_operation_type`、`gen_ai_agent_a2at_authorization_result`、`service_name` |
| 通知次数 | `gen_ai_agent_a2at_notification_count_total` | 恢复流中的方案/结果上报，以及验证结果回复 | `gen_ai_agent_a2at_notification_topic`、`gen_ai_agent_a2at_notification_result`、`service_name` |

### Log

OpenSearch 索引 `a2at-logs-v2` 中当前覆盖三类日志：

| 日志 | 来源 | 可观察内容 |
| --- | --- | --- |
| workflow 生命周期 | Workflow Engine | `workflow started`、`workflow completed`、`workflow failed`，以及 workflow ID、类型、状态 |
| step 生命周期 | Workflow Engine | `step started`、`step completed`、`step failed`，以及 step、序号、owner agent、状态 |
| A2A-T 任务消息 | MockAgent Router | 固定业务响应正文或错误文本，带扩展、Task-T 字段、故事索引和业务工单/电路 |
| 业务任务记录 | MockAgent Router 与本地任务处理器 | event name 为 `demo.task`，带 `run_id`、`workflow.task_id`、`step`、`skill`、`agent`、业务标识及 `status` |

日志中的 `traceId` 与 `spanId` 可直接用于跳转或调用 Jaeger Trace API；`attributes.run_id` 用于把单次 demo 运行报告和任务日志关联起来。

四进程的 A2A 客户端采集由 `ObservedClientTransport` 完成，Demo 的属性提取器补充 A2A-T 扩展和业务已知信息。请求对象会去除 `demo.*` 内部元数据后序列化，响应使用实际返回的 A2A 对象；SDK 会执行现有脱敏和长度限制，因此它们不保证包含超长消息的全部内容。传输异常使用低基数的 `error.type` 标记；历史 Span 不会自动补齐新属性。

## 异步及模拟模型信号

抢通任务产生 `gen_ai_agent_a2a_streaming_duration_seconds_{bucket,count,sum}`，以及 `SendStreamingMessage`、`SendStreamingMessage-event` 和 `SendStreamingMessage-end` Span；事件及结束 Span 是各自 CLIENT 或 SERVER 调用 Span 的子节点。诊断结果经 Demo 配置的 webhook 发送 A2A `TaskStatusUpdateEvent`，发送侧产生带故事消息 #10 和业务标识的 `SendPushNotification` Span；接收侧的 `demo.webhook.received` 日志关联发送 Span。方案和执行报告的 OMC 原始消息是本地 fixture；转发给 WAIMO 的 #14/#16 由恢复任务的 A2A 流以 `TaskArtifactUpdateEvent` 承载。

Token 指标 `gen_ai_client_inference_usage_input_tokens_total` 和 `gen_ai_client_inference_usage_output_tokens_total` 由四进程中的模拟模型调用产生。每次调用根据请求消息、JSON Schema 和响应文本估算用量：汉字按一个 token、其他字符按每四个字符约一个 token 计数。`gen_ai.provider.name=demo.mock` 和 `gen_ai.request.model=demo-static-model` 标识模拟来源。这是演示用的近似值，不代表实际模型分词或计费；指标按服务和时间窗口查询，不能视为单次 workflow 的精确用量。

A2A Span 的 `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens` 只记录可归属且能够在 Span 生命周期内取得的模拟调用：CLIENT 可记录发出消息前为该消息生成提示词的累计估算；SERVER 可记录其仍处于活动状态时完成的 Task-T 校验。诊断任务以异步方式受理时，SERVER Span 可能在后台校验完成前结束，因此不能保证每个 SERVER Span 都包含该阶段用量；模型指标仍由实际模拟调用产生。两侧代表不同模型调用，不应视作同一笔用量的重复记录。并非所有调用都执行模型操作：例如抢通流复用已有提示词，CLIENT 侧没有新的提示词生成，因此不填 Token 值。`demo-static-model` 和 `demo.mock` 表示估算数据来源。

诊断 webhook 的 `SendPushNotification` Span 除任务 ID、上下文 ID、事件类型和传输方式外，还记录实际发送方 Agent 名称、版本、操作名、脱敏后的状态更新 JSON 和 HTTP 响应状态摘要。状态更新携带模拟诊断结果及 Task-T 输出内容。未注册的推送配置、未产生的消息 ID 与模型用量不会编造。

推送 Span 的 `gen_ai.agent.a2a.operation.name` 表示关联任务的发起操作，由接收诊断任务的上下文传入；本场景为 `SendMessage`，不表示 webhook HTTP POST 本身调用了 A2A `SendMessage` 方法。来源操作未知时省略此属性。

当前 demo 覆盖 workflow、step、Task-T、A2A 时延、通知计数、授权预校验、模拟 token 用量和多类日志。故事消息与协议路径的逐项对应见 [STORYLINE_PROTOCOL_COVERAGE.md](STORYLINE_PROTOCOL_COVERAGE.md)；Demo 使用固定的业务和 OMC 结果数据。

## 查询全部已入库信号

如果只希望使用 demo 自带 Web 页面，请先阅读 [LOCAL_STORAGE_VIEWING.md 的“只使用自带 Web 页面查看”](LOCAL_STORAGE_VIEWING.md#只使用自带-web-页面查看)。其中包含 Prometheus/Thanos 的全量 Metric 查询和 Jaeger 的全量 Trace 查看步骤。默认栈未包含 OpenSearch Dashboards，因此 Log 没有对应的内置浏览页面。

### 1. 列出所有 Metric 名称和时间序列

Prometheus 的 Graph 页面适合交互式筛选：<http://127.0.0.1:19090/graph>。

PowerShell 直接列出当前库中所有 demo Metric 名称：

```powershell
$names = (Invoke-RestMethod 'http://127.0.0.1:19090/api/v1/label/__name__/values').data
$names | Where-Object { $_ -like 'gen_ai_*' } | Sort-Object
```

查看最近一天内每个 Metric 的完整 label 组合：

```powershell
$matcher = [uri]::EscapeDataString('{__name__=~"gen_ai_.*"}')
$start = [uri]::EscapeDataString([DateTimeOffset]::UtcNow.AddDays(-1).ToString('o'))
$end = [uri]::EscapeDataString([DateTimeOffset]::UtcNow.ToString('o'))
Invoke-RestMethod "http://127.0.0.1:19090/api/v1/series?match[]=$matcher&start=$start&end=$end"
```

若要查看某个 Metric 在时间窗口内的样本值，改用 `query_range`：

```powershell
$query = [uri]::EscapeDataString('gen_ai_agent_a2at_workflow_count_total')
$start = [uri]::EscapeDataString([DateTimeOffset]::UtcNow.AddDays(-1).ToString('o'))
$end = [uri]::EscapeDataString([DateTimeOffset]::UtcNow.ToString('o'))
Invoke-RestMethod "http://127.0.0.1:19090/api/v1/query_range?query=$query&start=$start&end=$end&step=60"
```

若只查看一类 Histogram 的调用次数，请使用 `_count` 后缀，例如：

```promql
gen_ai_agent_a2at_task_duration_milliseconds_count
```

### 2. 查看全部 Trace 和 Span

打开 <http://127.0.0.1:16686/>，依次选择四个服务：`complaint-waimo`、`complaint-transport`、`complaint-west`、`complaint-east`，Operation 保持 All，然后点击 Find Traces。打开 WAIMO 的 `workflow` Trace 即可看到整个跨 Agent 调用树。

从日志或验证产物取得 Trace ID 后，可获取完整 Trace JSON：

```powershell
Invoke-RestMethod 'http://127.0.0.1:16686/api/v3/traces/<traceId>'
```

验证脚本已将本次关联到的 Trace ID 保存到：

```text
artifacts/<run_id>.storage.json
```

### 3. 列出全部 Log，并按运行筛选

当前默认栈没有 OpenSearch Dashboards，因此使用 OpenSearch REST API。下面查询按 `observedTimestamp` 排序；不要使用不存在的 `@timestamp` 字段。

```powershell
$body = @{
  size = 1000
  sort = @(@{ observedTimestamp = @{ order = 'asc' } })
  query = @{ match_all = @{} }
} | ConvertTo-Json -Depth 8

Invoke-RestMethod `
  -Uri 'http://127.0.0.1:19200/a2at-logs-v2/_search' `
  -Method Post `
  -ContentType 'application/json' `
  -Body $body
```

按单次运行筛选，并保留 Trace 关联字段：

```powershell
$runId = 'signal-check-001'
$body = @{
  size = 1000
  sort = @(@{ observedTimestamp = @{ order = 'asc' } })
  _source = @('observedTimestamp', 'body', 'severityNumber', 'traceId', 'spanId', 'attributes', 'resource.attributes')
  query = @{ match = @{ 'attributes.run_id' = $runId } }
} | ConvertTo-Json -Depth 8

Invoke-RestMethod `
  -Uri 'http://127.0.0.1:19200/a2at-logs-v2/_search' `
  -Method Post `
  -ContentType 'application/json' `
  -Body $body
```

索引结构与文档总量：

```powershell
Invoke-RestMethod 'http://127.0.0.1:19200/a2at-logs-v2/_mapping'
Invoke-RestMethod 'http://127.0.0.1:19200/a2at-logs-v2/_count'
```

### 自动化状态与事件名称

成功完成的四进程模拟场景没有人工介入：workflow 结束时标记 `workflow.automated=true`，已完成的 step 和 substep 标记对应的 `automated=true`。失败并不等于转人工，Demo 对失败或未知状态不填写该字段；如果业务真实发生人工介入，应由业务侧提供 `false`。只有 workflow 自动化状态作为 workflow 指标维度，step 和 substep 状态仅用于 Trace 和日志。

日志事件名使用 OpenTelemetry LogRecord 的 `EventName`，Data Prepper 2.17.0 将其存为 OpenSearch 顶层 `eventName`；查询服务继续兼容旧日志的 `attributes.event.name`。升级采集组件前不要部署移除了重复属性的 SDK。
