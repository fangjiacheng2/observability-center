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

# OpenAN Portal 插件：观测中心（Observation Center）

<p align="center">
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/react-18-blue.svg" alt="React"></a>
  <a href="https://vitejs.dev/"><img src="https://img.shields.io/badge/vite-5-green.svg" alt="Vite"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-orange.svg" alt="License"></a>
</p>

<p align="center">
  <strong>OpenAN Portal 的多智能体协作观测插件：协作任务轨迹 × Metric / Trace / Log 三维度观测。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a>
</p>

---

## 概述

观测中心是 OpenAN Portal 的可观测插件，以**协作任务轨迹**为主线观测多智能体协作过程：

- **任务轨迹**：协作任务列表（汇总卡片 / 搜索 / 状态筛选）→ 任务详情（左侧协作拓扑图 + 右侧
  Metric / Trace / Log / 数据信号字典四个页签）；
- **三维度观测**：A2A-T 消息 / 协作工作流 / Agent 三个维度区块贯穿各信号页签，覆盖
  **41 个观测信号**（Metric 17 / Trace 19 / Log 5）；
- **三方组件入口**：Langfuse（v4）/ Grafana / Prometheus 自部署站点卡片。

通过部署期配置文件接入 **Observability Workflow Query Service** 实时数据；未配置时自动
回退到内置模拟数据——换环境只改配置文件，**代码与构建产物都不变**。

## 菜单与路由

| 菜单 | 路由 | 内容 |
|---|---|---|
| 可观测中心（order 7） | `/observation` | 协作任务轨迹列表（默认视图）→ 任务详情 |
| 三方可观测（order 8） | `/observation/third-party` | Langfuse / Grafana / Prometheus 三张组件卡片 |

两个菜单项通过 `group: "Observation Center"` 折叠为门户 Header 的一个父菜单；插件 bundle
加载时把中英文文案注册进门户 i18n（zh：可观测中心 / 三方可观测）。

## 特性

| 类别 | 能力 |
|---|---|
| 协作任务轨迹 | 周期看板（KPI 环比 / 类型聚合 / 趋势图）+ 执行列表（状态 / 自动化筛选）→ 详情：拓扑 + 三维度指标 |
| 业务观测 | E2E KPI（时长 / 步骤成功率 / 转人工 / token）+ Workflow / A2A-T / Agent 执行三个页签；步骤时间线带智能体拓扑与自动化徽章 |
| 协作拓扑图 | SVG 拓扑（协调智能体 → 参与智能体），边按 Trace Span 聚合：消息流、流式回传（虚线）、轮询，回边（回调/通知）用弧线绘制；异常节点/边标红 |
| 三维度指标 | A2A-T 消息 / 协作工作流 / Agent 维度区块，17 个 metric 信号卡片（按类目柱状图，失败段堆叠，悬停分计） |
| Span 挂接树 | 按 parentSpanID 父子嵌套（缺失时按时间区间推导），节点带类别徽章、信号 ID 芯片、可展开关联日志 |
| 双数据源 | 查询服务实时数据（OTLP + Prometheus range）或内置模拟数据（未配置时自动回退） |
| 运行时配置 | 地址零硬编码，5 级配置优先级（URL 参数 / 全局变量 / 部署期配置文件 / 旧全局 / 默认） |
| 中英双语 | 全部界面文案、图表标签、信号名称和属性说明均中英双语；菜单文案在 bundle 加载时注册到门户 i18n |
| 三方组件入口 | 三张卡片点击在新标签页打开自部署站点；卡片底部「了解组件」链接官网 |

## 快速开始

### 前置条件

| 组件 | 要求 |
|---|---|
| Node.js | 18+ |
| OpenAN Portal | 已部署；插件注册已在门户 `bundled-plugins.json` 预置 |

### 构建与部署

```bash
git clone <repo-url>
cd observability-center
npm install
npm run build:plugin
```

构建产物（`dist-plugin/`）：

| 文件 | 说明 |
|---|---|
| `index.js` | UMD bundle，挂载 `window.__OPENAN_PLUGIN__observation_center` |
| `index.css` | 插件样式 |
| `plugin.manifest.json` | 门户 bundle-loader 运行时元数据 |
| `mock-collab-tasks.json` | 内置模拟数据（`scripts/gen-mock-tasks.mjs` 构建时生成） |

将 `dist-plugin/` 全部文件复制到门户静态目录 `plugins/observation-center/`，刷新门户页面。
`react` / `react-dom` / `@openan/portal-sdk` 为构建 externals，由门户宿主提供，不打进 bundle。

### 验证

| 检查项 | 预期 |
|---|---|
| 插件加载 | 门户 Header 出现「可观测中心」父菜单 |
| 数据源 | 未配置查询服务时，工具栏徽标显示「模拟数据 · SDK 存储形态」 |
| 详情页 | 列表点开任一任务 → 左侧拓扑 + 右侧四页签正常渲染 |

## 架构

```mermaid
flowchart TB
    subgraph portal["OpenAN Portal（宿主）"]
        loader["bundle-loader<br/>读取 plugin.manifest.json → 加载 index.js"]
        host["门户提供 react / react-dom / OpenANPortalSDK<br/>（UMD externals）"]
    end

    subgraph plugin["observation-center 插件（UMD）"]
        views["views / ui：任务列表 · 详情（拓扑 + 四页签）· 三方卡片"]
        hook["hooks · useCollabTasks：数据源选择（API / 模拟）"]
        svc["services：obs-api → obs-adapter<br/>HTTP 客户端 + OTLP 解码 + 视图模型"]
    end

    loader --> plugin
    host -.-> plugin
    views --> hook
    hook --> svc

    svc -->|"runtime-config.json 未配置"| mock[("mock-collab-tasks.json<br/>内置模拟数据")]
    svc -->|"配置 baseUrl<br/>/api/v1/observability/*"| qs["Observability Workflow<br/>Query Service"]
    qs --> jaeger[("Jaeger · Trace")]
    qs --> prom[("Prometheus · Metric")]
    qs --> os[("OpenSearch · Log")]

    views -.->|"点击卡片 · 新标签页"| third["Langfuse v4 / Grafana / Prometheus<br/>自部署站点"]
```

## 数据源与运行时配置

| 数据源 | 触发条件 | 数据形态 |
|---|---|---|
| Observability Workflow Query Service | 配置了 `baseUrl` | 浏览器直连 `/api/v1/observability/*`（OTLP `resourceSpans` / `LogRecord` + Prometheus range 序列） |
| 内置模拟数据 | 未配置（配置文件缺失 / 省略 / 纯空白） | `mock-collab-tasks.json` |

配置优先级（高 → 低）：

1. URL 查询参数：`?obsApi=<host>&obsInsecure=1&obsLimit=<n>`（临时联调）
2. 全局变量：`window.__OPENAN_OBS_API__ = { baseUrl, timeoutMs, limit }`
3. 部署期配置文件：`plugins/observation-center/runtime-config.json`（**换环境的标准方式**，
   不打进 bundle、真实配置不提交仓库，模板见 `runtime-config.template.json`）
4. 旧全局变量：`window.__OPENAN_OBS_DATA_URL__`（非 `.json` 地址视作 baseUrl）
5. 内置默认值（未启用 → 模拟数据）

`baseUrl` 为空字符串表示与门户同源（走门户反代）；非空表示直连。浏览器直连要求服务端
**证书有效**且 **CORS 放行门户来源**——证书问题只能由服务端解决，前端无法绕过。
详细语义与排错见[用户指南](docs/zh/用户指南.md)。

### 三方组件地址

| 组件 | 内置默认 | 覆盖方式 |
|---|---|---|
| Langfuse（v4） | `http://1.92.124.203/langfuse/` | `window.__OPENAN_OBSERVATION_LANGFUSE_URL__` |
| Grafana | `http://1.92.124.203/grafana/` | `window.__OPENAN_OBSERVATION_GRAFANA_URL__` |
| Prometheus | `http://1.92.124.203/prometheus/` | `window.__OPENAN_OBSERVATION_PROMETHEUS_URL__` |

点击卡片在新标签页打开对应自部署站点；卡片底部「了解组件 ↗」链接组件官网。

## 文档

| 文档 | 说明 |
|---|---|
| [总体设计](docs/DESIGN.md) | 系统架构、数据流与关键设计决策 |
| [用户指南](docs/zh/用户指南.md) | 功能特性、启动服务、运行时配置、操作步骤、FAQ |
| [API 参考](docs/zh/观测中心API参考.md) | 查询服务接口契约、响应格式、17 个 Metric 信号字典附录 |
| [开发指南](docs/zh/开发指南.md) | 代码分层结构、适配层实测特征、模拟数据与测试 |
| [构建与部署](docs/zh/插件构建与部署.md) | 构建产物、门户集成、换环境部署、排错 |
| [MAINTAINERS.md](MAINTAINERS.md) | 维护者名单 |

> 英文版：[README.md](README.md) 与 [docs/en/](docs/en/)（与中文版一一镜像；
> 总体设计 `docs/DESIGN.md` 仅中文）。

## 许可证

本项目基于 **Apache License 2.0** 发布，详见 [LICENSE](LICENSE)。
