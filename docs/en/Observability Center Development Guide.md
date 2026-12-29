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

# Observability Center Development Guide

## 1. Feature Introduction

This guide targets engineers working on the Observability Center plugin. It
covers the code layering, data flow, extension points (runtime configuration,
metric cards, mock data), and testing. For the plugin's purpose and interface
contract see the [User Guide](./Observability%20Center%20User%20Guide.md) and
[API Reference](./Observability%20Center%20API%20Reference.md).

The three structural facts that most affect development:

- **UMD plugin form**: the artifact is a single-file UMD bundle; `react` /
  `react-dom` / `@openan/portal-sdk` come from the portal host (externals), so
  the plugin shares the portal's React runtime and PortalContext singleton;
- **Zero hardcoded addresses**: everything that varies by environment (query
  service, third-party components) is read from runtime configuration; neither
  code nor build artifacts contain environment information;
- **Dual data sources, one shape**: mock data keeps the same shape as
  query-service responses so the view layer is largely unaware of the source.

## 2. Constraints and Limitations

| Constraint | Description |
|---|---|
| JS / JSX, not TypeScript | No type declarations; rely on tests and snapshots when changing code |
| No lint / formatter config | Match the existing style (4-space indent, single quotes) |
| Frontend only | No backend, no build-time environment injection; all environment variation goes through runtime configuration |
| UMD singleton constraint | The plugin cannot bundle its own react copy (externals) and cannot use APIs that only exist in the portal's build chain |
| No test framework | Tests are Node-runnable assertion scripts (see 4.4) |

## 3. Environment Requirements

### 3.1 Setting Up the Environment

```bash
node -v              # 18+
cd observability-center
npm install
```

### 3.2 Verifying the Environment

```bash
npm run build:plugin
# Expected: dist-plugin/ yields index.js / index.css / plugin.manifest.json /
#           mock-collab-tasks.json (4 files)

node src/services/__tests__/obs-adapter.test.mjs
# Expected: all PASS (assertions against a real response snapshot; no network)
```

## 4. Usage Scenarios

### 4.1 Code Structure

```text
src/
├─ index.jsx                    Plugin entry: default-exported root component;
│                               two-state routing: list / raw signals
├─ views/
│  ├─ task-list.jsx             Period dashboard + execution list (KPI deltas / type aggregation / in-period trend charts / filters)
│  └─ task-detail.jsx           Raw-signal detail (topology + Metric/Trace/Log/Dictionary tabs)
├─ hooks/
│  ├─ useCollabTasks.js         Data-source hook: config load → API/mock selection → list & detail loading
│  └─ useResizableColumns.js    List column-width memory (drag / reset)
├─ services/
│  ├─ obs-api.js                Pure HTTP client: baseUrl only; OTLP AnyValue decoding, ApiError
│  ├─ obs-adapter.js            Pure functions: query-service responses → view models
│  │                            (span hierarchy, log categorization, metric aggregation)
│  ├─ metric-map.js             Catalog name → series base name mapping
│  │                            (NAME_TO_BASE) + chart data resolution; no longer
│  │                            consumed by the UI — serves tests and availability checks
│  ├─ prom-query.js             Metric tab run-level metric snapshot (60 s TTL / 1-year
│  │                            expiry) + fetch functions (fetchMetricHistograms /
│  │                            fetchMetricSeries / fetchWorkflowWindowHistogram /
│  │                            fetchWorkflowWindowCounts + countGrid / cascadePool
│  │                            dimension-aggregation utilities)
│  ├─ trace-metrics.js          Business metrics aggregated from Trace for a single run
│  │                            (A2A call stats, token summation, step success/failure)
│  └─ agent-topology.js         Collaboration topology layering (longest-path layering +
│  │                            back-edge detection); consumed by the topology component
├─ lib/
│  ├─ config.js                 Runtime configuration entry: 5-level priority,
│  │                            async runtime-config.json loading
│  ├─ constants.jsx             Constants: menus/labels, dimension tabs, third-party cards,
│  │                            agent/task-type display names
│  ├─ urls.js                   Third-party component address resolution (global override)
│  ├─ net-error.js              Network error explanations (detail-page troubleshooting hints)
│  ├─ attr-order.js             Attribute key sort comparator (catalog order first, others last)
│  └─ format.js / span.js / token-attrs.js   Formatting and span/attribute utilities
├─ metric-catalog.generated.js   dictionary of 17 Metric signals (@generated, committed to git):
│                                grouping / series base names / attribute details /
│                                bilingual meanings / card display spec
├─ metric-catalog.overlay.js     Display overlay: zh desc text + card deltas
│                                (category / caption / merge / order); wins over the
│                                defaults derived from yaml
├─ i18n/
│  ├─ index.js                  Lightweight i18n: t() / hasText() / locale detection / useLocale hook
│  ├─ zh.js                     Chinese text dictionary
│  ├─ en.js                     English text dictionary
│  └─ menu-labels.js            Menu label registration in zh/en (see 5.3)
├─ ui/                          Presentation components (charts / trace / logs / topology /
│                               inspector / log-tab / dict / metric / metric-views /
│                               third-party / …)
└─ brand-icons.js               Simple Icons brand icons (CC0)
scripts/gen-mock-tasks.mjs      Built-in mock data generation (runs at build time, see 4.3)
scripts/gen-catalog.mjs         Metric catalog generation (npm run gen:catalog, see 4.4)
vite.bundle.config.js           UMD build configuration (entry / externals / manifest output)
```

**Data flow** (one list load → detail):

```text
lib/config.js (configuration resolution; the only place that knows "where the address comes from")
  → hooks/useCollabTasks (data-source selection; API mode sets source='api')
     → services/obs-api (HTTP + OTLP decoding)
        → services/obs-adapter (view models: buildListTask / buildTask / buildCharts)
           → views / ui rendering

Metric tab (API mode): services/prom-query (run snapshot + fetchMetricHistograms /
  fetchMetricSeries / fetchWorkflowWindow* fetch functions)
  → ui/metric-views.jsx (three-category metric view: workflow single-value + histogram + count grid)

Detail Metric prefetch: entering a detail page merges into a single getMetrics
  request (windowMin: 0 overrides the default 5-min window, using the run
  window branch), 60s TTL cache (tab switching / re-selecting the same run
  hits cache with zero requests; failures are not cached, re-mount retries)

Stream span linking: cross-trace linked stream spans are attached to the
  initiating span by link identity; stream events are grouped by source span;
  A2A-T extension names are propagated to linked stream spans
```

Layer responsibilities (keep them when changing code):

| Layer | Boundary |
|---|---|
| `lib/config.js` | The only entry point for environment information; `getObsConfig()` recomputes on every call (easy to test, hot-updatable) |
| `services/obs-api.js` | Knows only baseUrl, no environment information; errors uniformly raise `ApiError` |
| `services/obs-adapter.js` | Pure functions; shape conversion only — no requests, no config access |
| `services/prom-query.js` | Run-level metric snapshot (60 s TTL); fetch functions consumed by metric-views, covering histogram / counter / count-grid shapes |
| `services/trace-metrics.js` | Pure functions; aggregates business metrics from Trace for a single run (A2A call stats, token summation, step success/failure) |
| `services/agent-topology.js` | Pure functions; collaboration topology layering (longest-path + back-edge detection), back-edges drawn as arcs and excluded from layering; agent attribution excludes remote service names, taking only the actual executor |
| `hooks/useCollabTasks.js` | Data-source arbitration; decides by the source the list actually loaded with (not the config's transient value), guaranteeing detail and list stay on the same source |

### 4.2 Extending Runtime Configuration

To add a configuration item (say `retry`):

1. Add the default in `lib/config.js`'s `DEFAULTS`;
2. Add parsing and validation in `normalize()` (invalid values are dropped
   silently, never thrown);
3. To expose it via URL parameters / global variables, read it in
   `readQueryOverrides()` / `readGlobalOverrides()` respectively; the
   deployment-time file works automatically (the whole `obsApi` object of
   `runtime-config.json` flows into normalize).

The merge order (later wins) is the priority table in
[User Guide](./Observability%20Center%20User%20Guide.md) 2.3; an empty-string
`baseUrl` means "same origin" only for sources with `allowEmptyBaseUrl` (query
parameters / global variables / the config file) — whitespace-only is invalid.
The full semantics are documented in `normalize()`'s comments.

### 4.3 Mock Data Generation

`scripts/gen-mock-tasks.mjs` runs automatically at the end of
`npm run build:plugin` and writes `dist-plugin/mock-collab-tasks.json`; it can
also be run standalone:

```bash
node scripts/gen-mock-tasks.mjs
```

The data shape mirrors the observability SDK storage stack (Jaeger span
naming, Prometheus metrics, LogRecords); every task carries `signals` (metric
sampled values) plus derived fields (steps /
tokens / substeps). Conditional signals (streaming / negotiation /
notification) are sampled only when the task triggered them — keeping all
views (raw signals / dictionary) consistent
between mock and API modes.

### 4.4 Metric Catalog Generation (gen:catalog)

`npm run gen:catalog` (`scripts/gen-catalog.mjs`) generates
`src/metric-catalog.generated.js`. It reads two sources (both read-only):

1. **SDK signal-catalog yaml**: the zh / en yaml pairs inside
   `complaint-observability-demo/.vendor/observability-sdk-java` (synced by
   `bootstrap.ps1` at the commit pinned in `sdk-lock.json`) — the source of
   the metric list, types, units, attributes, and bilingual meanings;
2. **`src/metric-catalog.overlay.js`**: the display overlay, holding only what
   yaml does not have (zh desc text and card deltas: category / caption /
   merge / order).

Display semantics absent from yaml get derived defaults: dim follows the
signal file (workflow.yaml → the workflow tab, etc.), series base names follow
the OTel name plus unit suffixes, shape splits into duration / count / sum /
value, and categories take the non-status required attributes plus
`service_name` as the fixed second position. The generator is fail-loud
(exit 1): `.vendor` missing or hand-modified, zh / en structural mismatch,
overlay referencing unknown metrics or invalid field names / types, or
conflicting prom series names.

The output is committed to git; its diff is the review. SDK upgrade flow:
`bootstrap.ps1` updates `.vendor` → rerun `npm run gen:catalog` → commit the
diff.

### 4.5 Metric Card Aggregation Rules

Metric cards are rendered by `src/ui/metric-views.jsx`. The four rules below are not
obvious from the code alone; read them before making changes. The rationale is in
[DESIGN.md](../DESIGN.md), decisions 10 and 11.

- **Root workflow detection** (`rootWorkflowSpans` in `src/lib/span.js`): a span carrying
  the `gen_ai.agent.a2at.workflow.name` or `gen_ai.agent.a2at.workflow.id` attribute is a
  workflow span. The match is by exact attribute name, never by name prefix, because step
  spans carry `workflow.step.name` and would be mistaken for workflow spans. Walk up the
  `parentSpanId` chain; a workflow span with no other workflow span among its ancestors is
  a root. A run may have several roots, and all of them are shown.
- **Workflow card value**: candidate series are selected by the root span's
  `workflow.type`. Duration is `Σsum / Σcount`; count is the sum of the raw values. When no
  candidate series exists, the root span's duration is used instead and the count is 1.
  The `workflow.status` on a span is a lifecycle value (for example `running`) and comes
  from a different source than the terminal status label on a series, so it must not be
  used to match series.
- **Histogram bucket merging** (`bucketGridCells` and `displayGrid` in
  `src/services/prom-query.js`): the cell width of the display grid is the largest
  `log2(upper / lower)` across all buckets. Each bucket goes into the cell
  `floor(log2(lower) / width)`, and counts within a cell are summed. Exponential bucket
  grids are nested, so a fine bucket falls entirely inside exactly one coarse cell and the
  step loses no data. When there are more than 10 columns, or two adjacent columns share a
  display label, the width is doubled and the buckets are merged again. Axis labels are
  rounded for display only; the data is unchanged.
- **Tabs on histogram and count cards**: one tab per dimension; when there are two or
  more dimensions, a "filter" tab is added at the end. On a histogram card, the x-axis of a
  dimension tab is always the value buckets, with one series per dimension value and the
  remaining dimensions summed together. The filter tab applies cascading filters across all
  dimensions and groups the filtered slice by the status dimension without further
  aggregation. On a count card, the x-axis of a dimension tab is that dimension's values
  and the bar height is the raw-value total with the remaining dimensions merged. The
  filter tab lets the user switch which dimension is on the x-axis (default: `views.row`
  from the catalog, otherwise the first dimension); the other dimensions are used as
  filters.

### 4.6 Testing

No test framework — all tests are Node-runnable assertion scripts (PASS / FAIL
output; a non-zero exit code means failure):

```bash
# Unit tests (assertions against the real response snapshot obs-api-sample.json; no network)
node src/services/__tests__/obs-adapter.test.mjs          # adapter: hierarchy derivation / log categorization / metric aggregation
node src/services/__tests__/sum-metric-tokens.test.mjs     # sumMetricTokens: Prometheus token summation
node src/services/__tests__/metric-availability.test.mjs  # catalog ↔ query-service signal availability
node src/services/__tests__/prom-rows.test.mjs            # fetchMetricRows: row structure and ordering for the 4 shapes
node src/services/__tests__/count-grid.test.mjs           # count views: cascade narrowing and row/column aggregation
node src/lib/__tests__/config.test.mjs                    # configuration priority and normalize semantics
node src/lib/__tests__/token-attrs.test.mjs               # span attribute utilities

# End-to-end (requires a live query service)
OBS_API_BASE=https://<query-service-host> node src/services/__tests__/obs-e2e.test.mjs
```

**Snapshot maintenance**:
`src/services/__fixtures__/obs-api-sample.json` is a captured snapshot of the
real interface — the source of truth for adapter unit tests and the API
documentation. When the query-service response shape changes, update the
snapshot first, then the adapter and tests (and sync the measured conventions
into Appendix B of the
[API Reference](./Observability%20Center%20API%20Reference.md)).

## 5. FAQ

### 5.1 Why are react / portal-sdk build externals?

The plugin shares the portal's React runtime and PortalContext singleton
(navigation requires it); the portal bundle-loader exposes the host SDK as
`window.OpenANPortalSDK` before plugin scripts load. Bundling react into the
plugin would create two React instances and break hooks.

### 5.2 How do I add a metric card?

1. Add the signal to the SDK signal catalog and sync `.vendor` (or wait for an
   SDK upgrade), then rerun `npm run gen:catalog` — the dictionary page and
   Metric grouping pick it up automatically, with no card code: a new metric
   without an overlay entry renders the generic card (`SpecMetricCard`) on
   derived defaults;
2. When it needs a finalized shape (category order / same-category merge /
   in-card caption), add that metric's `card` deltas in
   `src/metric-catalog.overlay.js` and regenerate.

### 5.3 Why are i18n labels registered at bundle load time?

The portal bundle-loader registers the manifest's labelKeys **after** the
plugin script executes, and skips keys that already exist (`i18n.exists`) —
first registration wins. `i18n/menu-labels.js` therefore registers the zh
labels synchronously at module load and retries on multiple delayed ticks
(`addResource` is idempotent) to cover late portal i18n initialization —
avoiding any patch to the portal main bundle.

### 5.4 What is `window.__OPENAN_OBS_DATA_URL__`?

A legacy global variable (it used to point at a static JSON address). Today,
if its value does not end in `.json` it is treated as the query-service
baseUrl (the legacy branch in `lib/config.js`); `.json` addresses still serve
as the mock data source (`resolveDataUrl` in `lib/urls.js`).

### 5.5 Why does the detail page sometimes show an empty state?

Details load by traceId; list entries without a traceId
(storage-transient) get no fallback. This is deliberate: it avoids disguising
"cannot query" as "normal but empty".

## 6. Security and TLS Configuration

| Topic | Fact |
|---|---|
| Certificate validation | Direct browser connections require a valid server certificate (not expired / self-signed); on failure the browser refuses the connection (`ERR_CERT_DATE_INVALID` etc.) — **the frontend cannot bypass it**; `insecure` only makes the UI report the configuration honestly |
| CORS | The query service must allow the portal origin, otherwise direct requests are blocked by the browser |
| Same-origin deployment | To avoid exposing the query service publicly, use `baseUrl: ""` (empty string) to go through the portal reverse proxy; the portal's proxy rules and gateway carry authentication |
| Credentials | The plugin sends no credentials (no cookies / tokens / custom headers); the contract has no authentication fields |
