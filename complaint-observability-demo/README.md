# 可观测性 Demo：生成多场景运行数据

本 Demo 用 Java Workflow Engine 执行 PSOP，通过四个独立 JVM 和 A2A HTTP 调用模拟 Agent 协作，并可向 OTLP Collector 导出 Trace、Log 和 Metric。运行报告供 Observability Query Service 读取，Portal 再通过查询服务展示运行详情。

现有 20 个场景：企业专线投诉和 19 个 benchmark 场景。benchmark 场景各选取一条可结束的固定路径；业务任务、Agent、技能和工作流 ID 来自原 PSOP，处理结果和模型用量是模拟数据。超过四个业务角色时，部分角色共用进程，业务记录保留原角色名。它不操作真实网络，也不适合用来评估真实性能或模型费用。

企业专线投诉中的协商请求由接收端执行一次模拟模型判断，通知的提示词生成用量记录在发送端或本地流处理步骤，授权的提示词生成用量记录在发送端。Token 数根据模拟输入输出估算，不代表真实模型调用或计费。业务视图的扩展统计包含这些通知和授权用量；消息数仍按接收端协议 Span 统计。

协商请求 Span 保留发起时的 `in-progress`；结果写入发起方子步骤 Span，Portal 按协商 ID 汇总终态。未收到终态时显示 `in-progress`，不计入成功率。当前 demo 只模拟一轮协商。

```text
运行脚本 → 4 个 Java Agent / Workflow Engine → OTLP Collector → Trace / Log / Metric 存储
                   └→ artifacts/<run-id>.json → Query Service → Portal
```

## 运行前准备

以下命令均从本目录 `complaint-observability-demo` 执行。

1. 安装 JDK 21、Maven、Git；Linux 脚本还需要 Bash、Python 3 和 curl。Windows 脚本使用 PowerShell 7（`pwsh`）。
2. 准备已包含 `observability-sdk-a2a-java` 和官方 A2A 1.5.1 Span 适配的 Observability Java SDK，以及支持自动化状态回调的 Workflow Engine 源码。`sdk-lock.json` 固定的引擎提交按秒记录 workflow 和 step 时长；使用自备源码或已安装的 Maven 依赖时，也需要包含这一修复。旧版本可能将毫秒值标记为秒，导致指标比 Trace 大约 1000 倍。
3. 要在 Portal 查看 Trace、Log、Metric，需要启动 Collector、存储和查询服务。启用遥测时，四进程脚本默认设置 `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION=base2_exponential_bucket_histogram` 以匹配查询服务的 Native Histogram 指标查询；只检查业务执行时可不启动存储，但不会向 Collector 导出数据。
4. 四进程默认使用本机 `9101`–`9104` 端口，请确保端口空闲。每次使用新的 `RunId`：脚本根据报告文件是否存在判断运行完成，重复使用旧 ID 可能读到旧报告。

### Windows：安装 SDK 依赖

如果本机尚未安装兼容依赖，可指定源码目录，使用独立的 1.0.0 版本，避免影响其他版本：

```powershell
.\scripts\bootstrap.ps1 `
  -ObservabilitySource 'C:\path\to\observability-sdk-java' `
  -WorkflowSource 'C:\path\to\workflow-engine-sdk-java' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0' `
  -WorkflowEngineVersion '1.0.0' `
  -SkipAuxiliarySources
```

脚本会构建并安装指定的 SDK、A2A 采集模块和引擎，然后运行 Demo 单元测试。`-SkipAuxiliarySources` 跳过额外源码克隆；Maven 仍需解析 A2A-T SDK 等依赖。

下方 Windows 示例假设以上版本已安装；如果使用其他版本，请替换三个版本参数。`bootstrap.ps1` 在不指定源码时会按 `sdk-lock.json` 克隆和检出依赖，现有 `.vendor` 仓库有未提交修改时会停止。

### Linux：安装 SDK 依赖

Linux 运行脚本使用 Maven 本地仓库中已安装的依赖，不会执行 `bootstrap.ps1`。可在 SDK 和引擎源码目录分别执行以下命令，或使用环境中已安装的兼容版本：

```bash
# 在 observability-sdk-java 根目录执行
mvn -B -ntp install -Drevision=1.0.0 -DskipTests -Dcheckstyle.skip=true -Dmaven.javadoc.skip=true -Dmaven.source.skip=true

# 在 workflow-engine-sdk-java 根目录执行
mvn -B -ntp -pl workflow-engine -am install -Drevision=1.0.0 -Dobservability.sdk.version=1.0.0 -DskipTests -Dcheckstyle.skip=true -Dmaven.javadoc.skip=true -Dmaven.source.skip=true
```

运行 Demo 前回到 `complaint-observability-demo`，并指定安装时使用的版本：

```bash
export WORKFLOW_ENGINE_VERSION=1.0.0
export OBSERVABILITY_VERSION=1.0.0
export OBSERVABILITY_INTEGRATION_VERSION=1.0.0
```

### 启动本地存储（按需）

已有可用的 Collector 和存储时可直接复用，不必再次启动。否则需要 Docker Compose 和 Observability SDK 的 `deploy/local-storage` 目录。

```powershell
# Windows；未指定时脚本会按相对路径查找 SDK 存储目录
.\scripts\demo.ps1 storage start -StorageRoot 'C:\path\to\observability-sdk-java\deploy\local-storage'
```

```bash
# Linux
export OPENAN_STORAGE_ROOT=/path/to/observability-sdk-java/deploy/local-storage
bash scripts/linux/demo.sh storage start
```

Windows 脚本优先使用 Docker CLI，找不到时尝试 WSL 的 Ubuntu 发行版；可用 `-WslDistro` 指定其他发行版。默认 OTLP/gRPC 地址为 `http://127.0.0.1:14317`。存储入口与验证方法见 [本地存储查看指南](docs/LOCAL_STORAGE_VIEWING.md)。

如果查询端使用 native histogram，需要 SDK 和 Prometheus 均支持指数直方图。运行前可设置以下变量；使用不支持该配置的 SDK 时，仅设置变量不能改变导出格式：

```powershell
$env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION = 'base2_exponential_bucket_histogram'
```

```bash
export OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION=base2_exponential_bucket_histogram
```

### 模拟耗时

有两种生成方式：默认物理时间模式实际等待；模拟时间模式先快速执行工作流，再把本次 Trace、日志时间和耗时指标按同一比例映射到过去的时间线上。模拟模式中，企业专线等场景的根工作流为 30 分钟，`mobile-fault` 为 2 小时；结束时间为实际完成时间。

模拟时间是对快速执行轨迹的线性拉伸，并非逐个步骤的真实业务耗时；`mobile-fault` 的人工步骤不会固定显示为 90 分钟。指标的数值被缩放，Prometheus 样本采集时间保留实际导出时间，指数直方图的桶边界受桶精度影响有近似误差。不要把这些数据当作真实性能或计费数据，也不要与真实业务指标混合分析。

物理模式开启遥测后，Demo 通过本机代理实时转发，保留原始时间戳和耗时。两种模式均在指标数据点写入 `demo.run.id`，Prometheus 标签为 `demo_run_id`，值等于本次 RunId。每次运行应使用唯一的 RunId。Windows 使用 `start-roles` 时，请用同一 RunId 执行 `stop-roles` 关闭代理。

物理模式开启遥测和模拟模式均需要 Python 3、`grpcio` 和 `opentelemetry-proto`，以及接收本地 OTLP/gRPC 的 Collector 和支持 native histogram 的存储。模拟模式转发仅支持无 TLS 的 `http://host:port` gRPC Collector；若需要认证或 TLS，应通过本地 Collector 转发。模拟模式的采集数据先缓存在本机内存，全部角色结束后才转发；转发中途失败时可能已有部分数据入库，需更换 RunId 后重试。

```powershell
python -m pip install -r .\scripts\requirements-simulated.txt
.\scripts\demo.ps1 run -Scenario complaint -Simulated -RunId "sim-complaint-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" `
  -WorkflowEngineVersion '1.0.0' -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
# 全部 20 个场景按顺序生成
.\scripts\demo.ps1 run -Scenario all -Simulated -RunId "sim-batch-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" `
  -WorkflowEngineVersion '1.0.0' -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
```

```bash
python3 -m pip install -r scripts/requirements-simulated.txt
# 按上文设置 WORKFLOW_ENGINE_VERSION、OBSERVABILITY_VERSION 等变量
bash scripts/linux/demo.sh run --scenario complaint --simulated --run-id "sim-complaint-$(date +%s%3N)"
bash scripts/linux/demo.sh run --scenario all --simulated --run-id "sim-batch-$(date +%s%3N)"
```

每次必须使用新的 RunId；单次脚本使用 9101–9104 端口，请顺序运行。`OtelEndpoint`（Windows）或 `OTEL_ENDPOINT`（Linux）可指定 Collector 地址。查询服务使用报告里的实例信息隔离不同执行的指标；Trace、日志和指标仍需检查存储及查询服务的状态。

四进程默认模拟约 30 分钟的自动化业务处理；`mobile-fault` 场景的 `step4` 包含模拟人工处理，额外等待 90 分钟，整个工作流约 2 小时。业务等待按工作流步骤分配，企业专线投诉包含嵌套工作流，按其模拟执行路径估算；每次模拟内容生成默认另等待 10 秒。不同场景的并发、分支和任务数会影响实际总时长，失败场景也可能提前结束。等待发生在实际执行过程中，观测时间戳不会被修改；这些时长是演示假设，不能当作真实模型或业务性能数据。

可用 `DEMO_DURATION_SCALE` 将业务和人工等待按比例缩短（`0`–`1`），用 `DEMO_LLM_DELAY_MS` 调整每次内容生成等待（`0`–`30000` 毫秒）。两者都设置为 `0` 可快速回归。未通过四进程启动的程序默认不等待：

```powershell
$env:DEMO_DURATION_SCALE = '0'     # 快速回归；移除变量恢复默认业务等待
$env:DEMO_LLM_DELAY_MS = '0'       # 移除变量恢复默认模型等待
```

```bash
export DEMO_DURATION_SCALE=0 DEMO_LLM_DELAY_MS=0
```

四进程的任务通信超时为 9000 秒，脚本等待报告的默认超时为 10800 秒；Windows 单场景脚本可用 `-TimeoutSeconds` 覆盖，Linux 使用 `TIMEOUT_SECONDS`。批量运行会顺序执行所有场景，默认耗时较长。

## 生成数据

授权指标使用 `authorization.count` 和 `authorization.duration`，以 `authorization.stage` 区分 `preauthorize` 与 `execute`。运行时需要包含 observability-sdk-java PR #73 的 SDK；旧版 SDK 不识别这些指标名称。

### 单次运行一个场景

Windows 示例运行个人业务投诉场景 `ig1504a`，启用遥测并写入本地 Collector：

```powershell
.\scripts\demo.ps1 run -Scenario ig1504a -RunId 'demo-ig1504a-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
```

Linux 示例使用上面设置的版本变量：

```bash
bash scripts/linux/demo.sh run --scenario ig1504a --run-id demo-ig1504a-001 --telemetry
```

脚本构建应用、启动四个进程、等待 AgentCard、运行工作流、关闭进程并验证报告。Windows 成功摘要中的 `success: true` 和 `failureCount: 0`、Linux 输出中的同名字段表示执行和脚本校验通过；存储是否收到信号还需查询验证。

### 一次运行全部 20 个场景

```powershell
.\scripts\demo.ps1 run -Scenario all -RunId 'demo-batch-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
```

```bash
bash scripts/linux/demo.sh run --scenario all --run-id demo-batch-001 --telemetry
```

批量运行按顺序执行，实际 ID 是 `<批次ID>-<场景名>`，例如 `demo-batch-001-ig1504a`；中途失败时停止。每个运行都会启动并关闭四个进程，本地存储保持运行。要生成更多批次，换一个批次 ID 再运行。

不加 Windows 的 `-EnableTelemetry`，或不加 Linux 的 `--telemetry`（或 `ENABLE_TELEMETRY=true`），可只运行和检查报告。要使用其他 Collector，Windows 传 `-OtelEndpoint 'http://host:4317'`，Linux 设置 `OTEL_ENDPOINT=http://host:4317`；地址应是 OTLP/gRPC 入口。

### 构造失败记录

原企业专线投诉场景支持 8 种预设结果：`success`、`authorization-denied`、`diagnosis-failed`、`token-spike`、`duration-slow`、`negotiation-retry`、`negotiation-loop`、`negotiation-path`；其他 benchmark 场景目前只支持 `success`。

```powershell
.\scripts\demo.ps1 run -Scenario complaint -Case authorization-denied -RunId 'demo-denied-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
.\scripts\demo.ps1 run -Scenario complaint -Case diagnosis-failed -RunId 'demo-diagnosis-failed-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
.\scripts\demo.ps1 run -Scenario complaint -Case negotiation-retry -RunId 'demo-negotiation-retry-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
.\scripts\demo.ps1 run -Scenario complaint -Case negotiation-loop -RetryTimes 3 -RunId 'demo-negotiation-loop-001' -EnableTelemetry `
  -WorkflowEngineVersion '1.0.0' `
  -ObservabilityVersion '1.0.0' `
  -ObservabilityIntegrationVersion '1.0.0'
```

```bash
bash scripts/linux/demo.sh run --scenario complaint --case authorization-denied --run-id demo-denied-001 --telemetry
bash scripts/linux/demo.sh run --scenario complaint --case diagnosis-failed --run-id demo-diagnosis-failed-001 --telemetry
```

`authorization-denied` 模拟授权拒绝，`diagnosis-failed` 模拟 West 诊断不可用；执行结果预期为业务失败，脚本会核对对应的失败路径。

三个协商类的 case 模拟协商环节的异常，执行结果同样预期为业务失败；`-RetryTimes` 设置协商的次数，默认 3。

- `negotiation-retry`：向 Transport 发出 N 次内容相同的协商请求，全部失败，对应「无效重试」；
- `negotiation-loop`：Transport 对协商请求返回成功应答，但应答里没有 West 需要的信息，West 原样重发，共 N 次后放弃，对应「重复循环」中的单个调用重复；
- `negotiation-path`：每轮协商没有得到所需信息后，West 再向 East 查询一次，「协商 → 查询」共交替 N 遍后放弃，对应「重复循环」中的两个调用组成的片段重复。

「无效重试」的判定下限是 2 次，「重复循环」是 3 次；`-RetryTimes` 低于下限时，对应的检测项不会报出。

`token-spike` 和 `duration-slow` 的执行流程与 `success` 相同，分别使 run 级 token 用量达到同类型基线的数倍、把总耗时拉伸到同类型 24h 基线的尾部之外，对应「token 用量」和「耗时分布」两项；运行时把 `-Case` 换成对应的值即可。

`token-spike`、`duration-slow` 和三个协商类 case 目前只能通过 Windows 的 `demo.ps1` 运行，`scripts/linux/demo.sh` 的 case 白名单尚未包含它们。

### 场景列表

| 场景名 | 内容 | 场景名 | 内容 |
| --- | --- | --- | --- |
| `complaint` | 企业专线投诉处理 | `ig1501` | 故障管理 |
| `mobile-fault` | IG1501A 移动网络故障 | `ig1501b` | 核心网故障 |
| `ig1501c` | IP 网络故障 | `ig1502a` | 个人移动业务开通 |
| `ig1503a` | 个人业务保障 | `broadband-assurance` | IG1503B 家庭宽带保障 |
| `ig1503d` | 企业专线保障 | `ig1504a` | 个人业务投诉 |
| `ig1504b` | 家庭宽带投诉 | `ig1505g` | 算网故障 |
| `ig1521c` | 固网接入规划设计 | `ig1523a` | 无线网络故障 |
| `ig1523b` | 核心网故障 | `ig1523d` | 传输网络故障 |
| `ig1523e` | IP 网络故障 | `ig1524b` | 核心网变更 |
| `ig1525e` | IP 网络质量优化 | `ig1526a` | 无线网络节能优化 |

benchmark 的执行版定义位于 [`src/main/resources/scenario/`](src/main/resources/scenario/)。要定制工作流，可在理解引擎调度和 MockAgent 路由后修改对应 PSOP、任务和分支，并重新运行验证；修改 JSON 不会自动生成真实业务结果。企业专线投诉的模拟业务数据和分支由 Java 代码控制，详见 [运行机制](docs/DEMO_RUNTIME_GUIDE.md)。

## 查看结果

| 位置 | 内容 |
| --- | --- |
| `artifacts/<run-id>.json` | 运行结果、场景、工作流 ID、任务历史、事件及遥测 flush 状态 |
| `artifacts/<run-id>.<role>.json` | `waimo`、`transport`、`west`、`east` 各进程的 Agent 记录 |
| `artifacts/<run-id>.multiprocess.json` | Windows 四进程 PID、地址和日志路径 |
| `target/four-jvm-logs/` | 四进程的启动、执行和错误日志 |

在 Windows 快速检查报告：

```powershell
Get-Content .\artifacts\demo-ig1504a-001.json -Raw | ConvertFrom-Json |
  Select-Object runId, scenario, workflowId, success, observabilityEnabled, otelFlush
```

`otelFlush=true` 说明 SDK 在截止时间内完成 flush，不能单独证明后端已保存数据。查询服务默认从本仓库的 `complaint-observability-demo/artifacts` 发现运行记录；如果运行和查询服务不在同一目录，需配置 `OBS_ARTIFACT_DIR` 指向报告目录，并确保查询服务可访问对应的存储。启动与接口见 [Query Service README](../observability-query-service/README.md)。

生成数据后，在 Portal 刷新运行列表，以 `RunId` 查找；也可通过查询服务确认：

```powershell
# 默认 Query Service 地址；服务需单独启动
Invoke-RestMethod 'http://127.0.0.1:8787/api/v1/observability/workflows/demo-ig1504a-001'
Invoke-RestMethod 'http://127.0.0.1:8787/api/v1/observability/workflows/demo-ig1504a-001/trace' -Method Post -ContentType 'application/json' -Body '{}'
```

```bash
curl -fsS http://127.0.0.1:8787/api/v1/observability/workflows/demo-ig1504a-001
curl -fsS -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8787/api/v1/observability/workflows/demo-ig1504a-001/metrics
```

没有触发的行为不会产生对应指标，例如没有流式调用的场景可能没有流式指标；指标响应也可能标记 `partial`。如果列表没有记录，先检查报告目录；如果有记录但信号为空，检查是否启用遥测、Collector 地址、存储连通性和查询服务数据源配置。

模拟时间默认在场景基准耗时的 ±15% 范围内浮动，同一次运行的 Trace、日志和耗时指标使用相同的缩放比例。设置环境变量 `OPENAN_SIMULATED_SEED` 可复现偏移；设置 `OPENAN_SIMULATED_VARIATION=0` 可恢复固定耗时，也可设置 0 到 1 之间的其他浮动比例。报告中记录模拟耗时、浮动比例和种子。失败运行按照实际执行的步骤估算进度：以 PSOP 中各步骤等权计算，失败步骤默认按一半计入，存在子工作流时结合已完成和失败的子流程估算；报告的 `failureProgress` 记录估算比例。条件分支和步骤耗时差异会影响估算，模拟时间不代表真实执行性能。

## 脚本速查

| 脚本 | 用途 |
| --- | --- |
| `demo.ps1` | Windows 统一入口：`run`（单场景或 `-Scenario all` 批量，支持 `-Simulated` / `-EnableTelemetry`）、`storage start\|stop`、`start-roles`、`stop-roles`、`verify`。 |
| `linux/demo.sh` | Linux 统一入口：`run`（`--scenario <name\|all>`、`--case`、`--run-id`、`--simulated`、`--telemetry`）和 `storage start\|stop`。 |
| `bootstrap.ps1` | Windows 克隆或使用指定源码，安装 SDK 和引擎依赖并运行单元测试（同时供 `npm run gen:catalog` 同步 `.vendor`）。 |
| `simulated_telemetry.py` / `requirements-simulated.txt` | 物理模式实时转发、模拟模式捕获与回放及其 Python 依赖。 |
| `verify_telemetry.py` | 遥测校验工具：`collector-log` 检查 Collector debug 日志中的 A2A/跨 Trace 流式 Span Link/Webhook 关联；`stream-links` 检查本地 Jaeger 流式 Span Link。 |
| `verify-storage.ps1` | 对已启用遥测的原投诉运行检查本地 Trace、Log、Metric，并保存 `.storage.json`；使用 `-ServiceName complaint-waimo` 指定主服务名。 |

停止本 Demo 启动的本地存储时，使用启动时相同的存储目录：

```powershell
.\scripts\demo.ps1 storage stop -StorageRoot 'C:\path\to\observability-sdk-java\deploy\local-storage'
```

```bash
# OPENAN_STORAGE_ROOT 保持为启动时的值
bash scripts/linux/demo.sh storage stop
```

更多细节：[Demo 运行机制](docs/DEMO_RUNTIME_GUIDE.md)、[分层 PSOP 说明](docs/LAYERED_PSOP_REFACTOR_PLAN.md)、[本地存储查看指南](docs/LOCAL_STORAGE_VIEWING.md) 和 [Query Service](../observability-query-service/README.md)。


耗时指标使用秒。`sdk-lock.json` 暂时锁定已推送到 fork 的 SDK 提交；SDK 修改合入主仓后，将仓库地址切回主仓并重新生成指标目录。
