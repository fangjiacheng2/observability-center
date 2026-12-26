# Observability Workflow Query Service

面向 OpenAN Portal 的统一只读查询服务。它把 Prometheus、Jaeger 和 OpenSearch 的各自查询协议收敛为 Workflow 视图；Trace 与 Log 响应保持 OTLP 结构，Portal 不直接访问三类存储，也不保存其账号或地址。

## 第一阶段范围

- 以 `runId` 为 Workflow 资源主键，返回 Workflow 列表、详情、Trace、Log 和 Metric；
- 详情返回 PSOP 原始结构；
- Trace 返回 OTLP `ExportTraceServiceRequest`；
- Log 返回 OTLP `LogRecord`；
- Metric 返回白名单聚合后的 Workflow 指标；
- 故障时返回分数据源状态，避免把“部分数据暂不可用”显示成“任务不存在”。

不包含写入、删除、原始 PromQL / DSL 透传、跨租户聚合和鉴权对接；这些需要 Portal 的身份与租户模型明确后再加入。

## 服务边界

```mermaid
flowchart LR
Portal[OpenAN Portal 插件] -->|POST /api/v1/observability/workflows| Query[Observability Workflow Query Service]
  Query -->|PromQL 白名单| Prometheus[Prometheus / Thanos]
  Query -->|Trace API| Jaeger[Jaeger]
  Query -->|DSL 模板| OpenSearch[OpenSearch]
  Query -->|task dataset| Portal
```

## 接口

完整定义见 [openapi.yaml](openapi.yaml)。首批接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/healthz` | 服务及三类数据源连通性 |
| `POST` | `/api/v1/observability/workflows` | 查询 Workflow 列表 |
| `GET` | `/api/v1/observability/workflows/{runId}` | 查询 Workflow 详情，`steps` 为 PSOP 结构 |
| `POST` | `/api/v1/observability/workflows/{runId}/trace` | 查询 OTLP Trace |
| `POST` | `/api/v1/observability/workflows/{runId}/logs` | 查询 OTLP Log |
| `POST` | `/api/v1/observability/workflows/{runId}/metrics` | 查询 Workflow Metric |
| `POST` | `/api/v1/observability/metrics/window` | 查询服务级累计指标的时间窗口 |

服务级接口示例：

```json
{"service":"complaint-waimo","metric":"workflowCount","from":"2026-12-08T01:00:00Z","to":"2026-12-08T02:00:00Z"}
```

`service` 可省略，此时查询所有服务的同一个指标，并在返回的 `dimensions` 中保留 `service_name`；缺少该标签的序列单独分组且不包含此字段。填写 `service` 时继续精确匹配，返回格式不变。跨服务查询可能增加 Prometheus 查询负载，并扩大可访问数据范围。

`metric` 可以使用现有目录中的 Counter 名称，或 Histogram 前缀，例如 `workflowDuration`。也可以填写 Prometheus 指标名，并增加 `type: "counter"`、`"histogram"` 或 `"gauge"`；Counter 名称以 `_total` 结尾，Histogram 使用 Prometheus native Histogram 的基础名称，服务将名称原样查询。通用查询需要 Collector 提供类型和单位标签，缺失或冲突时不会计算为完整数值。

通用查询使用 Prometheus 中的实际名称；OTLP 写入时可能按单位添加后缀，例如 Gauge `queue_depth` 的单位为 `1` 时，本地 Prometheus 3.7.3 将其转换为 `queue_depth_ratio`。

窗口为 `(from,to]`。不超过 24 小时的窗口单片直查；更长跨度按 24 小时切片（片与片首尾相接、总片数最多 366，约一年）分别查询后按 dimensions 合并：Counter 对各片 value 求和，Histogram 合并各片 count、sum 与桶计数，Gauge 取观测时间最新的一片。每片最多回看一小时寻找基线。Counter 和 Histogram 按业务标签分组并分别计算每个实例和累计周期；native Histogram 返回 `count`、`sum` 和 `average`，`buckets` 返回非累计桶的下界、上界、边界类型及窗口计数（边界类型沿用 Prometheus 的 0/1/2/3 编码）。Gauge 按实例返回窗口内最后一个样本及其时间，不自动对实例求和，也不保证该值仍然是当前值。缺失身份、起点或基线、重置或样本无效时，受影响组的值为 `null`。空结果不会被转换成零。非单调 Sum、Delta、经典 Histogram 窗口查询尚未实现。Histogram 的 count 须为非负且不下降；sum 可以随负值观测下降。

`quality.status` 当前始终为 `incomplete`：服务端无法证明进程最后的指标已成功送达。即使结果有数值，也只是已观测样本的贡献；`sampled_boundary` 表示窗口边界按采样估算。旧数据缺少 `instance` 或 `otel_start_ns` 时也无法计算完整值。数据源查询失败时返回 `sourceStatus.metric.status=unavailable`。窗口查询不会改变现有 run 接口或 Portal。

查询假设 Prometheus 使用 `service_name` 标签，且 SDK 自动设置实例身份，Collector 以保留字段 `otel_start_ns`、`otel_metric_kind` 和 `otel_metric_unit` 写入累计起点、类型及单位。Java SDK local-storage 的 `compose.metrics-window.yaml` 提供隔离验证配置。调用方必须在可信环境中使用此接口；它不提供租户隔离或鉴权。一次查询限制 20,000 条序列及 200,000 个样本，超过限制返回 400；这些限制在读取 Prometheus 响应后检查，不是存储端内存保护。

详情响应保留 `sourceStatus` 字段：`ready`、`empty`、`unavailable` 或 `partial`。只有三类查询均成功且数据完整时，Workflow 详情的 `partial` 为 `false`。

Demo 报告可标记 `timeMode=simulated`：Trace 和日志使用模拟时间，指标样本仍在实际采集时间写入，指标值代表模拟耗时。指定 `windowMin` 时，该模式从执行结束附近取样，避免只查到模拟时间线的开头。物理和模拟模式均优先使用报告中的 `isolatedMetricRunId` 按 `demo_run_id` 精确过滤指标。旧报告缺少该字段时使用报告或 Trace 中的服务实例 ID，缺少实例身份时退回服务级查询。无论哪种范围，指标完整性仍标记为 partial。

## 本地启动

后端是独立的 Python 工程，与前端 npm 工具链分离，使用 uv 或 pip 启动：

```powershell
# 方式一：uv（推荐，自动管理虚拟环境）
cd observability-query-service
uv run observability-query-service

# 方式二：pip
pip install -e observability-query-service
observability-query-service
```

默认监听 `127.0.0.1:8787`，并读取 `complaint-observability-demo/artifacts` 中的 Demo 运行报告。容器或集群部署时可设置 `HOST=0.0.0.0`，让 Pod 网络和反向代理访问服务；可用 `PORT` 调整端口。先运行 Demo 并保留报告，列表和详情才能找到对应运行；仅有存储数据时不会自动发现运行，报告目录不存在时列表为空、详情返回 404。通过反向代理访问时，请在代理侧配置访问控制。

Trace ID 优先来自对应的 `.storage.json` 报告，否则通过 OpenSearch 中精确匹配 `run_id` 的日志查找。缺少关联数据时 Trace 返回空；不会按时间猜测。PSOP 按 workflow ID 从 Demo 的 scenario 文件查找，找不到时返回 `null` 并标记 `partial`。

指标使用报告中的服务名和运行时间窗口查询 Prometheus。窗口按该执行轨迹的时间取（`startedAt-15s ~ startedAt+duration+30s`，这是构造保证）；但"值 = 本 run 全量"是部署事实而非查询保证：four-jvm / run.ps1 每次执行启动新 JVM、计数器随进程归零，窗口内的累计值实测即本 run 全量（两次 run 产生相同观测、本体 count 不叠加，已验证）；HostMain 长驻进程连跑多个 run 时为跨 run 累计值，并发 run 亦然。查询优先按报告或 Trace 中的实例身份过滤，缺少身份时回退服务级范围；`collection.scope` 分别返回 `instance` 或 `service`。指标响应维持 `partial`，因为不能据此证明上报完整。日志和 Trace 也依赖 Demo 已上报对应的关联字段。

列表和详情从本次 Trace 读取根工作流的 `automated`，并按父子关系统计自身 `stepCount` 与包含嵌套工作流的 `totalStepCount`。缺少 Trace 或父子关系时返回 `null` 和对应的 `summaryStatus`。列表聚合的 `automationRate` 使用筛选后的全部执行作为分母，未上报状态计入 `automationUnknownCount`；分母为零时返回 `null`。

`tokens` 按 CLIENT、SERVER 分别汇总主 A2A 操作 Span 的输入和输出属性，排除流事件及结束 Span。两侧可能代表不同模型调用，也可能反映同一调用；数据无法区分时不合并去重，也不推测缺失用量。该值始终标记 `partial`，Demo 的模型用量属于模拟估算，不能作为账单或完整执行消耗。当 Prometheus 有 `gen_ai_client_inference_usage_*_tokens_total` 采样数据时，`tokens.metricTokens` 写入该 run 窗口内 LLM 推理 token（输入+输出）的总和；前端 `tokenTotal` = trace 两侧之和 + `metricTokens`。`metricTokens` 在 Prometheus 不可用或无数据时不写入。

没有 `.storage.json` 时，服务会根据已确认的 Trace ID 读取 Jaeger Span 的起止时间与数量。为适应短时运行的指标采集，默认窗口在 Trace 开始前扩展 15 秒、结束后扩展 30 秒；窗口内可能有其他运行的服务级样本。查询目录覆盖 SDK 的 17 类指标；流式及 token 指标仅在对应真实活动发生并产生样本时有值。

日志查询匹配运行 ID，并在能够可靠确定 Trace ID 时同时匹配同一 Trace 的日志；一条日志即使同时满足两个条件也只返回一次。存储端未提供事件时间时 `timeUnixNano` 为 `0`，可使用 `observedTimestampUnixNano`；级别文本缺失时根据 OTLP 数字级别补充。默认最多返回 200 条，结果超过限制时 `partial` 为 `true`；当前尚不支持翻页。

四进程的 Agent 启动、就绪与停止日志属于进程生命周期，发生时不一定有运行 Trace 或运行 ID，不能保证出现在单次运行的日志查询中；可以在 OpenSearch 按服务名和时间查询。

列表、详情和 `/healthz` 会检查各数据源连通性。日志、Trace、指标接口在对应数据源不可用时返回 `partial` 和 `sourceStatus`。HTTPS 使用系统证书验证；使用私有 CA 时需要将 CA 加入运行环境的信任库。

## 工作流存储（可选）

配置数据库连接后（见下方“指定数据库”），查询服务把每次运行的摘要写入 PostgreSQL 或 MySQL，列表接口改为按时间范围查库，trace 过期的运行因此仍能出现在列表里。不配置时行为不变。

- 建库、建表：配置的数据库不存在时，服务启动时自动创建它（与 orchestration-center 一致），随后自动创建 `observability_workflow_run` 表。连接串或配置文件里的账号因此需要建库权限（PostgreSQL 为 CREATEDB，MySQL 为对应数据库的 CREATE 权限）和目标库中的建表权限，自动创建的库归该账号所有。账号没有建库权限而库又不存在时，服务照常启动并回退为实时读取，日志会说明原因；建好库后重启服务即可。建议为观测数据单独建库和账号，不要使用平台库的超级用户。
- 同步：后台线程每 `OBS_SYNC_INTERVAL_SECONDS` 秒（默认 60）同步一次，设为 `0` 关闭。只有新出现的运行、摘要未完成的运行（开始后 72 小时内）和最近 10 分钟内开始的运行会重新读取 trace，其余运行不再访问 Jaeger。主机进程和 Pod 读取同一份报告目录时，只在一个进程里开启同步。
- 查询：列表接口的 `from` 包含起点，`to` 不包含终点，相邻周期不会重复统计同一次运行；`aggregates` 和 `facets` 覆盖筛选出的全部运行。`from` 和 `to` 可以是 ISO 时间戳，也可以是日期（如 `2026-12-14`）；日期表示该时区当天的零点，时区由 `timeZoneOffset`（如 `+08:00`）给出，不传时按 UTC。不传 `limit` 时一次返回全部运行。响应的 `meta.window` 带回实际查询的区间（UTC，未设置的边界为 `null`）。时间参数或请求体不合法时返回 400。`meta.source` 标明列表来自哪个数据库（`postgresql` 或 `mysql`）。
- 降级：数据库不可用时，列表回退为实时读取，并把 `sourceStatus` 中的 `storage` 标为 `unavailable`。trace 已过期的运行，详情接口使用库内保存的摘要。
- 驱动：`psycopg2-binary` 和 `PyMySQL` 是可选依赖，运行查询服务的每个 Python 环境都需要安装所用数据库的驱动：`pip install observability-query-service[postgresql]` 或 `pip install observability-query-service[mysql]`。

本地没有数据库时，单元测试照常运行。设置 `OBS_TEST_PG_DSN`（PostgreSQL 连接串）或 `OBS_TEST_MYSQL_DSN`（`mysql://user:password@host:3306/scratch`）指向一个测试库后，会额外运行连接真实数据库的集成测试；测试会清空该库中的 `observability_workflow_run` 表，建库相关的测试还会在同一台数据库上创建并删除一个测试库：

```powershell
$env:OBS_TEST_PG_DSN = "postgresql://user:password@localhost:5432/scratch"
$env:OBS_TEST_MYSQL_DSN = "mysql://user:password@localhost:3306/scratch"
python -m unittest discover -s observability-query-service/tests
```

### 指定数据库

连接配置与 orchestration-center 的数据库配置方式一致。服务目录指 `observability-query-service/`，即 `pyproject.toml` 所在的目录。

把 `etc/conf/db/postgresql.json.template`（或 `mysql.json.template`）复制为 `etc/conf/db/postgresql.json`（或 `mysql.json`）并填写账号：

```json
{
  "host": "127.0.0.1",
  "port": 5432,
  "database": "observability",
  "user": "observability",
  "password_env": "OBS_PG_PASSWORD",
  "connect_timeout": 5
}
```

密码不写进文件：`password_env` 指向保存密码的环境变量，该变量可以放在进程环境里，也可以放在服务目录的 `.env` 中。`postgresql.json`、`mysql.json` 和 `.env` 都已加入 `.gitignore`，模板可以入库。

每个字段都可以用环境变量覆盖，优先级从高到低为：进程环境变量 > 服务目录下的 `.env` > 配置文件 > 默认值。两种数据库的字段相同，默认端口分别为 `5432` 和 `3306`：

| 字段 | 环境变量 | 默认值 |
| --- | --- | --- |
| `host` | `OBS_PG_HOST` / `OBS_MYSQL_HOST`、`DB_HOST` | `127.0.0.1` |
| `port` | `OBS_PG_PORT` / `OBS_MYSQL_PORT`、`DB_PORT` | `5432` / `3306` |
| `database` | `OBS_PG_DATABASE` / `OBS_MYSQL_DATABASE`、`DB_NAME` | `observability` |
| `user` | `OBS_PG_USER` / `OBS_MYSQL_USER`、`DB_USERNAME` | 必填 |
| 密码 | `OBS_PG_PASSWORD` / `OBS_MYSQL_PASSWORD`、`DB_PASSWORD`，或 `password_env` 指定的变量 | 必填，可以为空 |
| `connect_timeout` | `OBS_PG_CONNECT_TIMEOUT` / `OBS_MYSQL_CONNECT_TIMEOUT` | `5` |

- 不建文件也能启用：直接设置 `OBS_DB_PROFILE` 以及对应的 `OBS_*_USER`、`OBS_*_PASSWORD` 等变量，未设置的字段使用默认值。`OBS_DB_PROFILE` 默认为 `postgresql`，使用 MySQL 时需要显式设为 `mysql`。
- 连接串：`OBS_PG_DSN`（PostgreSQL）和 `OBS_MYSQL_DSN`（`mysql://user:password@host:3306/database`）仍然可用。设置后以连接串为准，不再读取配置文件；两者不能同时设置。
- `OBS_DB_CONFIG_DIR` 可以把配置目录改到其他位置，填绝对路径或相对服务目录的路径。
- 文件里有未知字段、明文密码、超出范围的端口，或者缺少账号、密码时，服务在启动时报出字段名并退出，错误信息不包含配置的值。
- 修改后需要重启服务。启动时日志会打印实际使用的数据库地址，不包含账号和密码。

## 指数直方图

当前工作流指标查询按 Prometheus native Histogram 的基础名称读取原始 `histograms`；
窗口查询按实例和累计周期计算 count、sum 和平均值，支持边界兼容的桶汇聚；桶缺失、计数无效或边界重叠时 `buckets` 为 `null` 并在质量原因中说明。SDK、Collector 和
Prometheus 必须启用并支持相应 native Histogram 路径；生命周期标签需由支持
exponential Histogram 的 Collector 配置提供。经典 Histogram 数据不能直接用于当前窗口查询。

## 代码结构

```text
pyproject.toml                包定义、入口命令（uv / pip 通用）
observability_query_service/  Python 包
  server.py                   HTTP 路由和请求响应处理
  service.py                  查询编排、过滤、分页和排序
  repository.py               运行报告读取及三类存储查询
  storage.py                  运行摘要的数据库存储（PostgreSQL / MySQL，可选）
  dbconfig.py                 工作流存储的连接配置（配置文件、环境变量、连接串）
  sync.py                     定时把运行摘要写入存储
  models/                     响应模型
    workflow.py               Workflow 摘要、详情、PSOP 和聚合
    trace.py                  OTLP ExportTraceServiceRequest
    log.py                    OTLP LogRecord
    metric.py                 Metric、信号和图表
```

## 数据源配置

服务从环境变量读取地址和认证信息；密钥不进入前端包和 Git：

```text
OBS_PROMETHEUS_URL=http://prometheus:9090
OBS_JAEGER_URL=http://jaeger-query:16686
OBS_OPENSEARCH_URL=https://opensearch:9200
OBS_OPENSEARCH_INDEX=a2at-logs-v2
OBS_QUERY_TIMEOUT_MS=5000
OBS_ARTIFACT_DIR=../complaint-observability-demo/artifacts
```

默认地址为本机 Demo 的端口：Prometheus `19090`、Jaeger `16686`、OpenSearch `19200`。当前实现面向本地 Demo，无内置存储认证配置；需认证的数据源可通过受控的本地代理接入。Trace 的 include 选项、日志的 category、时间偏移和 cursor，以及指标的 dim 和 includeCharts 尚未实现；日志最多返回前 200 条。

## Linux 部署与 Win-WSL 验证

Linux 单节点 K3s 部署脚本和 Win-WSL 公网接口校验脚本见[部署与排查手册](docs/LINUX_QUERY_SERVICE_DEPLOYMENT.md)。脚本支持覆盖服务端口、存储地址和 Kubernetes 资源名，适用于同类 Linux 部署环境。
