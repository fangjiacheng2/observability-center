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

# OpenAN Portal Plugin: Observation Center

<p align="center">
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/react-18-blue.svg" alt="React"></a>
  <a href="https://vitejs.dev/"><img src="https://img.shields.io/badge/vite-5-green.svg" alt="Vite"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-orange.svg" alt="License"></a>
</p>

<p align="center">
  <strong>Observability plugin for the OpenAN Portal: collaboration task traces × Metric / Trace / Log observation.</strong>
</p>

<p align="center">
  <a href="./README_zh.md">中文</a>
</p>

---

## Overview

The Observation Center is the OpenAN Portal's observability plugin. It observes
multi-agent collaboration through **collaboration task traces**:

- **Task traces**: collaboration task list (summary cards / search / status
  filtering) → task detail (collaboration topology on the left; Metric / Trace /
  Log / Signal Dictionary tabs on the right);
- **Three observation dimensions**: A2A-T Messages / Collaborative Workflow /
  Agent dimension blocks run through the signal tabs, covering **41 observation
  signals** (Metric 17 / Trace 19 / Log 5);
- **Third-party component entry cards**: self-hosted Langfuse (v4) / Grafana /
  Prometheus sites.

Real-time data is fetched from the **Observability Workflow Query Service**
through a deployment-time configuration file; when unconfigured, the plugin
falls back to built-in mock data — switching environments only replaces the
config file, **neither code nor build artifacts change**.

## Menus and Routes

| Menu | Route | Content |
|---|---|---|
| Observation Center (order 7) | `/observation` | Collaboration task trace list (default view) → task detail |
| Third-party Observability (order 8) | `/observation/third-party` | Three component cards: Langfuse / Grafana / Prometheus |

The two menu items collapse into one parent menu in the portal header via
`group: "Observation Center"`; the plugin bundle registers both Chinese and
English labels into the portal i18n at load time.

## Features

| Category | Capability |
|---|---|
| Collaboration task traces | Period dashboard (KPI deltas / type aggregation / trend charts) + execution list (status / automation filters) → detail: topology + three-dimension metrics |
| Collaboration topology | SVG topology (coordinator agent → participating agents); edges aggregate per Trace Span: message flows, streaming callbacks (dashed), polling, back-edges as arcs; errors in red |
| Three-dimension metrics | A2A-T Messages / Collaborative Workflow / Agent dimension blocks; 17 Metric signal cards (per-category column charts with stacked failure segments and hover breakdowns) |
| Business view | E2E KPI (duration / step success rate / human-handoff / token) + Workflow / A2A-T / Agent execution tabs; step timeline with agent topology and automation badges |
| Span tree | Nested by parentSpanID (derived from time ranges when absent); nodes carry kind badges, signal-ID chips, and expandable associated logs |
| Dual data sources | Query-service live data (OTLP + Prometheus range) or built-in mock data (automatic fallback) |
| Runtime configuration | Zero hardcoded addresses; 5-level configuration priority (URL params / globals / deployment-time file / legacy global / defaults) |
| Bilingual (zh / en) | All UI text, chart labels, signal names, and attribute descriptions are bilingual; menu labels registered into the portal i18n at bundle load time |
| Third-party entry cards | Three cards open the self-hosted sites in a new tab; the "About ↗" footer link opens the component's official site |

## Quick Start

### Prerequisites

| Component | Requirement |
|---|---|
| Node.js | 18+ |
| OpenAN Portal | Deployed; plugin registration is preset in the portal's `bundled-plugins.json` |

### Build and Deploy

```bash
git clone <repo-url>
cd observability-center
npm install
npm run build:plugin
```

Build artifacts (`dist-plugin/`):

| File | Description |
|---|---|
| `index.js` | UMD bundle, mounts `window.__OPENAN_PLUGIN__observation_center` |
| `index.css` | Plugin styles |
| `plugin.manifest.json` | Runtime metadata for the portal bundle-loader |
| `mock-collab-tasks.json` | Built-in mock data (generated at build time by `scripts/gen-mock-tasks.mjs`) |

Copy every file from `dist-plugin/` to the portal's static directory
`plugins/observation-center/` and refresh the portal page.
`react` / `react-dom` / `@openan/portal-sdk` are build externals provided by the
portal host and are not bundled.

### Verify

| Check | Expected |
|---|---|
| Plugin loading | The "Observation Center" parent menu appears in the portal header |
| Data source | With no query service configured, the toolbar badge reads "模拟数据 · SDK 存储形态" (mock data · SDK storage shape) |
| Detail page | Opening any task renders the topology plus the four tabs |

## Architecture

```mermaid
flowchart TB
    subgraph portal["OpenAN Portal (host)"]
        loader["bundle-loader<br/>reads plugin.manifest.json → loads index.js"]
        host["Portal provides react / react-dom / OpenANPortalSDK<br/>(UMD externals)"]
    end

    subgraph plugin["observation-center plugin (UMD)"]
        views["views / ui: task list · detail (topology + four tabs) · third-party cards"]
        hook["hooks · useCollabTasks: data source selection (API / mock)"]
        svc["services: obs-api → obs-adapter<br/>HTTP client + OTLP decoding + view models"]
    end

    loader --> plugin
    host -.-> plugin
    views --> hook
    hook --> svc

    svc -->|"runtime-config.json absent"| mock[("mock-collab-tasks.json<br/>built-in mock data")]
    svc -->|"baseUrl configured<br/>/api/v1/observability/*"| qs["Observability Workflow<br/>Query Service"]
    qs --> jaeger[("Jaeger · Trace")]
    qs --> prom[("Prometheus · Metric")]
    qs --> os[("OpenSearch · Log")]

    views -.->|"card click · new tab"| third["Langfuse v4 / Grafana / Prometheus<br/>self-hosted sites"]
```

## Data Source and Runtime Configuration

| Data source | Trigger | Shape |
|---|---|---|
| Observability Workflow Query Service | `baseUrl` configured | Browser connects directly to `/api/v1/observability/*` (OTLP `resourceSpans` / `LogRecord` + Prometheus range series) |
| Built-in mock data | Not configured (file missing / omitted / blank) | `mock-collab-tasks.json` |

Configuration priority (high → low):

1. URL query parameters: `?obsApi=<host>&obsInsecure=1&obsLimit=<n>` (ad-hoc debugging)
2. Global variable: `window.__OPENAN_OBS_API__ = { baseUrl, timeoutMs, limit }`
3. Deployment-time configuration file: `plugins/observation-center/runtime-config.json` (**the standard way to switch environments**; not bundled, real values never committed; see `runtime-config.template.json` for the template)
4. Legacy global variable: `window.__OPENAN_OBS_DATA_URL__` (non-`.json` addresses are treated as baseUrl)
5. Built-in defaults (disabled → mock data)

An empty-string `baseUrl` means same-origin with the portal (via the portal
reverse proxy); a non-empty value means a direct connection. A direct browser
connection requires a **valid server certificate** and **CORS allowing the
portal origin** — certificate problems can only be fixed server-side; the
frontend cannot bypass them. See the
[User Guide](docs/en/Observation%20Center%20User%20Guide.md) for details.

### Third-party component addresses

| Component | Built-in default | Override |
|---|---|---|
| Langfuse (v4) | `http://1.92.124.203/langfuse/` | `window.__OPENAN_OBSERVATION_LANGFUSE_URL__` |
| Grafana | `http://1.92.124.203/grafana/` | `window.__OPENAN_OBSERVATION_GRAFANA_URL__` |
| Prometheus | `http://1.92.124.203/prometheus/` | `window.__OPENAN_OBSERVATION_PROMETHEUS_URL__` |

Clicking a card opens the corresponding self-hosted site in a new tab; the
"About ↗" footer link on each card opens the component's official site.

## Documentation

| Document | Description |
|---|---|
| [Overall Design (Chinese)](docs/DESIGN.md) | Architecture, data flow, and key design decisions |
| [User Guide](docs/en/Observation%20Center%20User%20Guide.md) | Features, startup, runtime configuration, operating steps, FAQ |
| [API Reference](docs/en/Observation%20Center%20API%20Reference.md) | Query-service interface contract, response formats, dictionary appendix of 17 Metric signals |
| [Development Guide](docs/en/Observation%20Center%20Development%20Guide.md) | Code layering, measured adapter conventions, mock data, tests |
| [Build and Deployment](docs/en/Observation%20Center%20Build%20and%20Deployment.md) | Build artifacts, portal integration, environment switching, troubleshooting |
| [MAINTAINERS.md](MAINTAINERS.md) | Maintainer list |

> Chinese documentation: [README_zh.md](README_zh.md) and [docs/zh/](docs/zh/).

## License

This project is licensed under the **Apache License 2.0**. See [LICENSE](LICENSE)
for details.
