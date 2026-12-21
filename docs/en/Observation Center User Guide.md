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

# Observation Center User Guide

## 1. Feature Introduction

### 1.1 Application Scenarios

The Observation Center targets **runtime observation of multi-agent
collaboration systems** and answers four kinds of questions:

- **What happened in this collaboration task**: which agents participated, which
  steps executed, how long each step took, which step failed;
- **What happened at the protocol layer**: latency and error distribution of
  A2A protocol operations (message sending, task queries, streaming callbacks);
- **What each agent is doing internally**: substep latency, model token usage,
  points of human intervention;
- **What the business outcome is**: end-to-end duration, step success rate,
  manual-handoff steps, negotiations and notifications.

Intended audience: platform operators (troubleshooting failed or slow
collaboration tasks), agent developers (locating a specific agent's substep
bottleneck), business operations (checking step success rates and manual
intervention).

### 1.2 Capability Scope

The Observation Center is **observation only (read-only)**:

- It displays Trace / Log / Metric data returned by the query service plus
  derived statistics;
- It provides the dictionary of the 17 Metric signals (Signal Dictionary tab).

It does **not**:

- **collect data** — collection is done by the observability SDK and the
  observability stack;
- **store or aggregate** — storage and querying are done by the query service
  and its backing components (Jaeger / Prometheus / OpenSearch);
- **alert** — display only, no alerting actions;
- **modify workflows or tasks** — no write operations of any kind.

### 1.3 Feature Overview

| Feature | Description |
|---|---|
| Collaboration task list | Period dashboard (day / week / month / quarter / year): KPI deltas (executions / success rate / automation rate / p95 / tokens) + per-type aggregation table + in-period trend charts + execution list (status / automation filters); each row offers two entry points: "原始信号" (raw signals) and "业务观测" (business observation) |
| Collaboration topology | Layered DAG (layers derived from cross-service span parent chains); edges aggregate cross-service calls (count / average latency / errors / protocol extension); errors in red |
| Anomaly summary bar | Summary bar at the top of the detail page with three states (amber anomaly / neutral no-anomaly / not-evaluated, not rendered): structural integrity (terminal step never executed) and resource baseline (duration above p95 / tokens above 3× peer mean); the baseline window is the 24h before this run, and the current run is excluded from its own baseline; locate action dispatches per symptom (structure → business observation, resource → Metric tab) |
| Raw-signal detail | Four top-level tabs: Metric / Trace / Log / Signal Dictionary; each tab lays out Collaborative Workflow → A2A-T Messages → Agent dimension blocks |
| Business observation | E2E KPIs (duration / step success rate / manual handoff / tokens) + three tabs: Workflow / A2A-T / Agent Execution |
| Dual data sources | Query-service live data; automatic fallback to built-in mock data when unconfigured |
| Runtime configuration | 5-level configuration priority, zero hardcoded addresses, no rebuild when switching environments |
| Third-party entry cards | Self-hosted Langfuse (v4) / Grafana / Prometheus site cards, opened in a new tab |

### 1.4 Implementation Principles

The plugin is a UMD bundle loaded by the portal bundle-loader as preregistered;
`react` / `react-dom` / `@openan/portal-sdk` are provided by the portal host
(build externals). Data flow:

```text
portal loads the plugin
  → reads the deployment-time runtime-config.json
     ├─ baseUrl configured → browser connects directly to the query service /api/v1/observability/*
     │    (OTLP resourceSpans / LogRecord + Prometheus range series)
     └─ unconfigured       → loads the built-in mock-collab-tasks.json
                            (a static sample generated at build time)
  → frontend adapter layer converts data into view models
    (span hierarchy, log categorization, metric aggregation)
  → renders list / topology / three-dimension views
```

See the [Overall Design (Chinese)](../DESIGN.md) for architecture and design
decisions.

### 1.5 Relationship with Related Features

| Related system | Relationship |
|---|---|
| OpenAN Portal | Host: navigation, i18n, React runtime, plugin loading |
| Observability Workflow Query Service | Data source: the plugin connects directly per the interface contract (browser → query service) |
| Langfuse / Grafana / Prometheus | Third-party observability entries: clicking a card opens the self-hosted site in a new tab |
| Orchestration Center / agents | Data producers: the executors of collaboration tasks; no direct interaction with the plugin |

## 2. Starting the Service

### 2.1 Prerequisites

| Component | Requirement |
|---|---|
| Node.js | 18+ |
| OpenAN Portal | Deployed; plugin registration preset in the portal's `bundled-plugins.json` |
| Query service (optional) | Deployed with a reachable address; otherwise the plugin uses built-in mock data |

### 2.2 Build and Deploy

```bash
cd observability-center
npm install
npm run build:plugin
```

Build artifacts go to `dist-plugin/` (4 files: `index.js` / `index.css` /
`plugin.manifest.json` / `mock-collab-tasks.json`). Copy all of them to the
portal's static directory `plugins/observation-center/` (for local integration
testing, the openan-portal project's
`portal/public/plugins/observation-center/`), start the portal dev server, and
open the portal address in a browser.

Verification: the "Observation Center" parent menu appears in the top
navigation, with "Observation Center" and "Third-party Observability" as child
entries.

### 2.3 Runtime Configuration

The data source is decided at runtime; **no service address is hardcoded in
the code**. Configuration priority from high to low:

| Level | Source | Usage | Typical scenario |
|---|---|---|---|
| 1 | URL query parameters | `/observation?obsApi=https://<host>&obsInsecure=1&obsLimit=50` | Ad-hoc switching, debugging |
| 2 | Global variable | `window.__OPENAN_OBS_API__ = { baseUrl, insecure, timeoutMs, limit }` | Injected by the portal; overrides the file |
| 3 | Deployment-time configuration file | `plugins/observation-center/runtime-config.json` with `{ "obsApi": {...} }` | **The standard way to switch environments** |
| 4 | Legacy global variable | `window.__OPENAN_OBS_DATA_URL__` (non-`.json` addresses are treated as baseUrl) | Backward compatibility |
| 5 | Built-in defaults | Disabled → mock data | Demos / first experience |

The deployment-time file is deployed alongside the plugin artifacts but is
**not bundled and never committed** (template: `runtime-config.template.json`):

```json
{
  "obsApi": {
    "baseUrl": "https://<query-service-host>",
    "timeoutMs": 20000,
    "limit": 50
  }
}
```

`baseUrl` semantics:

| Value | Meaning |
|---|---|
| `"https://<host>"` | Direct connection to the query service (browser → query service, not proxied by the portal) |
| Empty string `""` | Same origin as the portal (via the portal reverse proxy; proxy rules required on the portal side) |
| Omitted / whitespace only | Not integrated; falls back to built-in mock data |

A missing file (404) also counts as not integrated. Optional parameters:
`timeoutMs` (request timeout, default 20000), `limit` (list size, 1–100,
default 50), `insecure` (advisory parameter, see the end of 2.3).

**Data source badge** (right side of the toolbar):

| Badge | Meaning |
|---|---|
| 正在连接数据源… (connecting) | Configuration file still loading |
| 查询服务 · 实时 (query service · live) | Integrated; data queried live |
| 查询服务 · 连接失败 (query service · failed) | Integrated but requests failed (hover the badge for the reason; the detail page shows troubleshooting hints) |
| 模拟数据 · SDK 存储形态 (mock data · SDK storage shape) | Not integrated; built-in sample data |

**Prerequisites for direct browser connections (cannot be bypassed by the
frontend)**: the server certificate must be valid (not expired or
self-signed) and CORS must allow the portal origin. On an invalid certificate
the browser refuses the connection outright (e.g. `ERR_CERT_DATE_INVALID`);
the page shows the specific reason and troubleshooting suggestions.
Certificate problems can only be fixed by renewing the certificate
server-side. The `insecure` parameter only makes the UI honestly report that
"skip-verification is configured" — the browser cannot actually skip
certificate validation.

**Third-party component addresses** (cards on the Third-party Observability
page, opened in a new tab):

| Component | Built-in default | Override |
|---|---|---|
| Langfuse (v4) | `http://1.92.124.203/langfuse/` | `window.__OPENAN_OBSERVATION_LANGFUSE_URL__` |
| Grafana | `http://1.92.124.203/grafana/` | `window.__OPENAN_OBSERVATION_GRAFANA_URL__` |
| Prometheus | `http://1.92.124.203/prometheus/` | `window.__OPENAN_OBSERVATION_PROMETHEUS_URL__` |

The "About ↗" footer link on each card opens the component's official site.

## 3. Usage

### 3.1 Prerequisites

- The portal has loaded the plugin (2.2);
- To see real data, the query service is configured and reachable (2.3);
  otherwise built-in mock data is shown.

### 3.2 Background Information

Observation data spans three dimensions that run through the Metric / Trace /
Log tabs:

| Dimension | Observed objects | Signals |
|---|---|---|
| Collaborative Workflow | Workflow and step execution (workflow / step) | 4 |
| A2A-T Messages | A2A protocol operations and the task-t / negotiation-t / notification-t / authorization-t extensions | 9 |
| Agent | Agent substeps and model token usage | 4 |

17 Metric signals in total; the definition of each signal (OTel name,
Prometheus series base name, type, unit, meaning, attribute details) is
available in the detail page's Signal Dictionary tab or in
[Appendix A of the API Reference](./Observation%20Center%20API%20Reference.md).

### 3.3 Usage Limitations

- **Runs without a traceId show no detail**: details are loaded by traceId;
  runs in the list without a traceId (storage-transient) render an empty state
  by design — no fallback;
- **The browser cannot bypass certificate validation**: direct connections
  require a valid certificate + CORS (see 2.3);
- **Metric data is retained for 48 hours**: expired runs show an
  "metrics expired" hint on the Metric cards (Trace / Log are unaffected and
  retained persistently);
- **No pagination on the list**: only `limit` (1–100) entries are fetched;
  anything beyond is not loaded;
- **Dashboard statistics are not exhaustive**: the list page's KPIs / deltas /
  trend charts are computed frontend-side from the fetched list (clamped by
  `limit`), not from server-side full statistics;
- **Mock data is a static sample**: generated at build time, shape-aligned with
  query-service responses, for demonstration only — values represent no real
  system.

### 3.4 Operating Steps

#### Step 1: Enter the Observation Center

Top navigation → "Observation Center" parent menu → "Observation Center" child
menu (route `/observation`), landing on the collaboration task trace list.

#### Step 2: Collaboration task list (period dashboard + execution list)

The list page is a period-organized observability dashboard:

- **Period tool row**: day / week / month / quarter / year switching + period
  dropdown (in-progress periods marked), showing the current period's range and
  progress (deltas compare against the same span of the previous period);
- **KPI row** (each with a period-over-period delta): workflow executions,
  business success rate, automation rate, E2E duration p95, tokens per workflow;
- **Per-workflow-type table**: executions / success rate / automation rate /
  E2E p95 / token cost per type (with deltas); clicking a row filters the
  execution list below by that type;
- **In-period trend charts**: four line charts — business success rate (with an
  SLO threshold line), automation rate, E2E p95, executions — comparing the
  current and previous periods;
- **Execution list**: status filter (all / success / failed / cancelled) and
  automation filter (all / fully automated / contains manual steps); columns
  are workflow name, type, status, start time, duration, step count,
  automation, tokens, actions; column widths are adjustable (drag column
  borders; the reset button clears saved widths); the step count prefers the
  query service's `stepCount`;
- **Entry points**: clicking anywhere on a row (or the "原始信号" raw-signals
  button) opens the raw-signal detail; the "业务观测" (business observation)
  button opens the business observation view.

#### Step 3: Raw-signal detail (topology + four tabs)

Page layout: collaboration topology on the left, signal tab area on the right.

**Left · collaboration topology** (collapsed to a narrow rail by default;
click "»" to expand to about 1/4 width):

- Nodes = participating services (layers derived from cross-service span
  parent chains; short names displayed, full names and statistics on hover:
  token usage, owned steps, error markers);
- Edges = aggregated cross-service calls (count, average latency, error count,
  protocol extension type; hover to inspect);
  back-edges (callbacks, notifications) are drawn as arcs and excluded from
  layering (to prevent non-convergence when cycles exist);
- Nodes are freely draggable (positions are not persisted); error nodes /
  edges are red.

**Right · top-level tabs** (each tab lays out Collaborative Workflow → A2A-T
Messages → Agent dimension blocks vertically):

1. **Metric**: a collection-info row at the top (interval / retention / data
   source), followed by the 17 Metric signal cards (9 message / 4 workflow / 4 agent,
   grouped by dimension block). Each card shows the metric name / type /
   meaning plus a per-category column chart: duration-shaped cards plot the
   average, count-shaped cards plot grouped totals (failed segments stacked in
   red at the bar base), and sum / value shapes read the final value directly;
   hovering a bar shows the non-category label values, status splits, and
   count / sum. With mock data, cards show sampled values plus cumulative le
   buckets.
   client.operation.duration and a2a.streaming.duration are in seconds (s);
   other duration metrics are in milliseconds (ms). Token usage captured at
   streaming-end is included in the corresponding agent's token totals.
   The two workflow cards (duration / count) each carry a "last 24h" block
   (a cross-run service-level window statistic, complementing the per-run
   values above): the duration card shows a same-type duration histogram,
   degrading to an "N executions · X ms average" stats line when the interface
   returns no distribution buckets; the count card shows a type × status
   heat map (row/column heads are raw metric values; hover for the full
   values). The current execution is marked in the highlights: the amber bar
   on the duration card = the bucket this run's duration falls into, and the
   blue headers on the count card = the type column / status row of this
   workflow.
2. **Trace**: the span tree (parent-child nesting + guide lines). Nodes carry
   kind badges (Client / Server / Internal…), inline time bars, duration /
   status, a highlighted spanID badge (click to copy and select the row), and
   attached signal-ID chips (blue highlight, click to copy). Click a span row
   or its "属性" (attributes) button to view all tags; each span's associated
   logs expand by default and can jump to the Log tab filtered by spanID. The
    same trace spans all three dimensions.
    Streaming call (SendStreamingMessage) sub-spans (events, end) are grouped
    under the initiating span; cross-trace linked stream spans are attached to
    the same parent by link identity, and stream events are grouped by source
    span.
3. **Log**: logs laid out by dimension block (A2A-T messages / workflow /
   agent / native logs, four groups); the log list and the right-side
   attribute viewer are split into two independently scrolling panes; click a
   log row or its "属性" (attributes) button to view log_attributes chips.
4. **Signal Dictionary**: definitions and attribute details of all 17 Metric signals
   (OTel name + Prometheus series base name, type / unit, meaning, attribute
   name / OTel full name / type / required / values), grouped by dimension;
   sampled values and charts are on the Metric tab.

#### Step 4: Business observation (the "业务观测" button on a list row)

A business and management perspective — the same data reorganized:

- **KPI row**: E2E duration, step count, step success rate, manual-handoff
  steps (names listed), A2A-T message count, participating agent count, token
  usage (input / output);
- **Workflow tab**: workflow step timeline (step name, owning agent, T+
  offset, duration bar, automatic / manual-handoff badge, status), sortable by
  occurrence time / descending / ascending;
- **A2A-T tab**: negotiations (count, rounds, result, tokens), notifications,
  A2A protocol operations (call count / average / max latency / error count /
  error rate), tokens by provider / model;
- **Agent Execution tab**: aggregated per agent (substep count / success rate
  / total duration / owned step count / A2A call count / tokens); each agent
  expands to substep duration and token details, participating A2A calls, and
  per-model token distribution.

The header badge marks the task's automation level (fully automated / contains
manual steps / not reported).

**UI font rule**: every text element in the observability UI (including chart
axes, legends, badges, attribute tables, and SVG text such as topology node
labels) is **≥ 12px** (the topology SVG compensates for render scaling so the
rendered font size is also ≥ 12px).

#### Step 5: Third-party observability

"Observation Center" parent menu → "Third-party Observability" child menu
(route `/observation/third-party`). Three component cards (Langfuse / Grafana
/ Prometheus, all "ready"): clicking a card opens the corresponding
self-hosted site **in a new tab** (default addresses and overrides in 2.3);
the "About ↗" footer link opens the component's official site.

## 4. FAQ

### 4.1 Why does the badge read "模拟数据 · SDK 存储形态" (mock data)?

The query service is not integrated: `runtime-config.json` is missing, omits
`obsApi.baseUrl`, or leaves it blank. Configure it per 2.3 and refresh.

### 4.2 What to do when the query-service connection fails?

Hover the toolbar badge for the error reason; opening any task detail shows
specific hints. Common causes:

- **Invalid certificate** (`ERR_CERT_DATE_INVALID` etc.): the browser refuses
  the connection; only a server-side certificate renewal fixes it — the
  frontend cannot bypass it;
- **CORS not allowing the origin**: the query service must allow cross-origin
  requests from the portal;
- **Network unreachable / service down**: check the query-service process and
  security groups / firewalls.

### 4.3 The "Observation Center" menu is missing in the portal?

Check in order: plugin artifacts copied to the portal's
`plugins/observation-center/`; the portal's `bundled-plugins.json` contains the
`observation-center` registration; the browser console shows plugin loading
errors.

### 4.4 A task in the list opens empty?

That run has no traceId (storage-transient): details load by traceId, and no
fallback is provided for missing ones — an empty state by design.

### 4.5 Which address do the Langfuse / Grafana / Prometheus cards open?

The built-in self-hosted addresses (see the table in 2.3); to point at another
site temporarily, inject the corresponding `window.__OPENAN_OBSERVATION_*_URL__`
global on the portal page and refresh.
