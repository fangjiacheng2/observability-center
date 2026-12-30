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

# Observability Center API Reference

## Before You Begin

### Introduction

This reference describes the HTTP contract of the **Observability Workflow
Query Service** from the plugin's (consumer's) perspective: URL construction
rules, request parameters, response shapes, error semantics, and the measured
adapter conventions (Appendix B). Deploying and implementing the query service
itself is out of scope.

How it is called: directly from the browser. `baseUrl` contains only the
scheme and host (no path); the plugin appends the paths below. An empty-string
`baseUrl` means same origin with the portal (via the portal reverse proxy).
Configuration methods and priority are covered in
[User Guide](./Observability%20Center%20User%20Guide.md) 2.3.

### Response Format

- All interfaces return JSON; POST bodies are `application/json`.
- **Trace** uses the OTLP `resourceSpans` shape: `resource → scopeSpans →
  spans`; span attributes are OTLP KeyValue with AnyValue-encoded values
  (`stringValue` / `intValue` / `doubleValue` / `boolValue` / `arrayValue` /
  `kvlistValue`).
- **Log** is an array of OTLP LogRecords (`timeUnixNano` / `severityNumber` /
  `body` / `attributes` / `traceId` / `spanId`, …).
- **Metric** uses the Prometheus range shape: `series[].metric` is the label
  set (including `__name__`); data points are `[timestamp, "string value"]`
  (values must be parsed as numbers).
- Most responses carry `partial` (whether the data is incomplete) and
  `sourceStatus` (backend data-source status) fields, which the plugin
  displays as-is.

### Constraints and Limitations

| Constraint | Description |
|---|---|
| List size | `limit` capped at 100 (default 50); values above are clamped to 100 |
| Log size | `limit` defaults to 100; the plugin requests 200 |
| No pagination traversal | Responses include `nextCursor`; the plugin currently does not use the cursor |
| Request timeout | 20000 ms by default (configurable via `timeoutMs`) |
| Detail aggregation | One detail load calls 4 interfaces in parallel (see "Typical Calling Flow"); any failure fails the whole load |
| Metric retention | Prometheus metrics are retained for 1 year; past that the Metric cards show an "metrics expired" degraded hint (not counted as a query failure) — Trace / Log remain queryable |

### Authentication

The current contract **has no authentication**: the plugin sends no
credentials (no cookies / tokens / custom headers). Protecting the query
service, if required, is the deployment's responsibility (same-origin reverse
proxy + gateway authentication, or network-layer isolation).

### Error Semantics

| Situation | Plugin behavior |
|---|---|
| Non-2xx response | Reads the response body's `message` / `error` / `detail` field and displays `HTTP <status>: <detail>` |
| Response is not valid JSON | Reports `响应不是合法 JSON（HTTP <status>）` (response is not valid JSON) |
| Timeout / cancellation | Reports `请求超时或已取消` (request timed out or was cancelled) via AbortController, controlled by `timeoutMs` |
| Network failure / certificate error | Reports `无法连接查询服务：<original error>` (cannot reach the query service); browser certificate errors usually only surface as `Failed to fetch`, and the page adds troubleshooting hints |

## 1. Health Check Interface

`GET <baseUrl>/api/observability/healthz`

Liveness probe, no request parameters. The plugin's HTTP client includes this
method; the UI currently does not consume it (contract reserved).

## 2. Workflow List Interface

`POST <baseUrl>/api/v1/observability/workflows`

**Request body** (JSON; every field has a default, the plugin only overrides
`limit` by default):

| Field | Type | Default | Description |
|---|---|---|---|
| `status` | string | `"all"` | Status filter |
| `sort` | string | `"startedAt"` | Sort field |
| `order` | string | `"desc"` | Sort direction |
| `limit` | number | `50` | Number of entries (1–100) |
| `from` / `to` | string | — | Time-range filter on `startedAt` (inclusive, string comparison requires UTC ISO 8601 with `Z` on both sides); the plugin pages through the full window when fetching token baselines |
| `cursor` | string | — | Cursor pagination: pass the `runId` of the last item on the previous page; a non-null `nextCursor` means more pages |
| `workflowType` | string | — | Exact workflow type filter |
| `keyword` | string | — | Keyword filter (lowercase substring match) |

**Response**:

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

| Field | Description |
|---|---|
| `items` | Array of run summaries, fields as in the detail interface (see interface 3), plus `traceId` (the identifier for detail loading) and the optional `stepCount` / `steps` (the number of steps actually executed in this run and the step list, from the run report; the step-count column prefers `stepCount`) |
| `aggregates` | Source of the list page's summary cards (total / success rate / average duration) |
| `facets` | Facet counts by workflow type |
| `meta` | Dataset identity and source (referenced by the list page's data-source badge) |

## 3. Workflow Detail Interface

`GET <baseUrl>/api/v1/observability/workflows/{runId}`

The path parameter `runId` must be URL-encoded. **Response** = run summary +
the `psop` workflow structure:

```json
{
  "runId": "…", "workflowId": "…", "workflowType": "…", "name": "…",
  "status": "…", "startedAt": "…", "durationMs": 2728, "spanCount": 33,
  "traceId": "…",
  "psop": { "sessionId": "…", "name": "…", "description": "…", "steps": [ … ] }
}
```

`psop.steps` holds the workflow step definitions (step name, owning agent,
automation flags, …); token usage is derived from both Trace span `gen_ai.usage.*`
attributes and the Metric interface's `gen_ai_client_inference_usage_*_tokens_total`
signals (Appendix B).

## 4. Trace Query Interface

`POST <baseUrl>/api/v1/observability/workflows/{runId}/trace`

**Request body** (JSON):

| Field | Type | Default | Description |
|---|---|---|---|
| `includeAttributes` | boolean | `true` | Return span attributes |
| `includeEvents` | boolean | `true` | Return span events |
| `includeLinks` | boolean | `true` | Return span links |

**Response**:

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

Span fields (measured): `traceId` / `spanId` / `flags` / `name` / `kind` /
`startTimeUnixNano` / `endTimeUnixNano` / `attributes` / `status`.
**Note: the measured responses have no `parentSpanId`** — the span hierarchy is
derived by the adapter from time ranges (Appendix B).

## 5. Log Query Interface

`POST <baseUrl>/api/v1/observability/workflows/{runId}/logs`

**Request body** (JSON):

| Field | Type | Default | Description |
|---|---|---|---|
| `limit` | number | `100` | Number of entries (the plugin passes 200) |

**Response**:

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

**Measured caveats**: `timeUnixNano` may be `"0"` and `severityText` may be
empty — log times are aligned to the owning span and severity is derived from
`severityNumber`; the category is matched exactly by `eventName` against the
five standard events (`message` / `workflow` / `step` / `substep` /
`agent.lcm`), and anything unmatched (simulator events, system / third-party
output, historical data without an event name) goes to native logs
(Appendix B).

## 6. Metric Query Interface

`POST <baseUrl>/api/v1/observability/workflows/{runId}/metrics`

**Request body** (JSON):

| Field | Type | Default | Description |
|---|---|---|---|
| `windowMin` | number | `5` | Query window in minutes |
| `step` | string | `"15s"` | Sampling step |

**Response**:

```json
{
  "runId": "…", "workflowId": "…",
  "collection": { "from": "…", "to": "…" },
  "summary": { "workflowCount": 1, "workflowDuration": { "avg": 2728, "p95": null, "unit": "ms" }, "spanCount": 33 },
  "signals": [ {
    "name": "workflowCount", "metric": "gen_ai_agent_a2at_workflow_count_total",
    "unit": "count",
    "series": [ { "metric": { "__name__": "…", "…": "label" }, "values": [ [ 1749, "1" ] ] } ]
  } ],
  "charts": { },
  "partial": false,
  "sourceStatus": { }
}
```

| Field | Description |
|---|---|
| `collection` | Collection window (source of the Metric tab's collection-info row) |
| `summary` | Summary statistics (workflow count / duration average and P95 / span count) |
| `signals` | Prometheus range series array; signal names correspond to Appendix A's series base names |
| `charts` | Measured as possibly `null` — charts are generated frontend-side from `series` (Appendix B) |

## 7. Service-Level Metric Window Query Interface

`POST <baseUrl>/api/v1/observability/metrics/window`

Service-level window statistics (cross-run: window deltas for Counter / native
Histogram), window bounds `(from, to]`. A window of up to 24h is queried
directly; longer windows are split into daily slices server-side and merged (at
most 366 slices). The server looks back up to about 1h as a baseline. The plugin
consumes it in two places (the `getMetricWindow` method of `obs-api.js`):
(1) the "In period" block on the detail-page workflow cards (duration histogram
on the duration card, type × status heat map on the count card), whose window is
the period currently selected on the list page (day / week / month, default day;
a past period is taken in full, the current one up to now), keyed by period so
that per-root cards share the request for the same (service, type, period);
(2) the duration baseline of anomaly detection, anchored to the current run
(`[startedAt-24h, startedAt)`, the run itself excluded), keyed by the anchor.
Both use a 60s TTL cache and evict failed lookups (retry on remount).

**Request body** (JSON):

| Field | Type | Required | Description |
|---|---|---|---|
| `service` | string | no | Optional: service name, exact match against the Prometheus `service_name` label (≤200 chars); **omitted = query across all services** (`dimensions` then carries `service_name`) |
| `metric` | string | yes | Built-in alias (the plugin uses `workflowDuration` / `workflowCount`) or a raw Prometheus metric name |
| `type` | string | conditional | Required with a raw metric name: `counter` / `histogram` / `gauge` |
| `from` / `to` | string | yes | Timezone-qualified ISO 8601; the period block sends the bounds of the selected period; the duration baseline sends the current run's `startedAt` minus 24h (run-anchored) |

**Response** (histogram shape, measured 2026-12-10):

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

| Field | Description |
|---|---|
| `groups` | Grouped by retained labels; a histogram group's `count` / `sum` are window deltas (the plugin does not use the server-side `average`) |
| `buckets` | **Measured as possibly non-`null`**: an array of `{lower, upper, boundary, count}` objects where `lower` / `upper` are full-precision **string numerics**; `null` when window bucket deltas do not cover the group |
| `quality` / `partial` | Server-side delivery-quality information; not consumed by the plugin currently |

Plugin consumption conventions (`src/services/prom-query.js` window fetchers, all
measured behavior):

- Duration block: groups filtered to the root card's
  `gen_ai_agent_a2at_workflow_type`, `count` / `sum` summed across groups and
  buckets merged by the `lower|upper` key; a `null` or empty `buckets` degrades
  to a count/average stats line (not treated as a query failure);
- Count block: service-wide query on `workflowCount`, groups aggregated by
  (type, status); groups with a `null` `value` (e.g. `overlapping_lifecycles`)
  are skipped;
- Numerics and bucket bounds are coerced via `Number()` (string numerics →
  number); non-finite values are dropped;
- Error bodies `{error: {code, message}}` are unwrapped: prefer `message`, fall
  back to `code`.

## Appendix A: Data Signal Dictionary

The 17 Metric signals exposed by the observability SDK (source: the signal
catalogs `a2at.yaml` / `workflow.yaml` / `agent.yaml`), grouped by detail-page
dimension: A2A-T messages 9 / collaborative workflow 4 / agent 4.

The "query-service base name" column is the stem of the series name actually
returned by the interface: **histogram types return the three-piece set
`<base>_count` / `<base>_sum` / `<base>_bucket`** (average = `Σsum / Σcount`,
computed frontend-side after aligning by labels); **counter base names are the
series names themselves** (mostly ending in `_total`). Base names are derived
from the OTel name (`.`→`_`; units ms add `_milliseconds` and s adds
`_seconds`, annotation units and empty units get no suffix; counters add
`_total`). The derivation rules live in `scripts/gen-catalog.mjs`; the `prom`
field of its output `src/metric-catalog.generated.js` is the base name. The
`NAME_TO_BASE` table in `src/services/metric-map.js` holds the same mapping
(used by tests and availability checks).

### A.1 A2A-T Messages (9)

#### gen_ai.client.operation.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_client_operation_duration_seconds` |
| Type / unit | histogram / s |

Latency of an A2A protocol operation: the elapsed time from initiation to
response completion of one A2A protocol operation (SendMessage to send a
message, GetTask to query a task, etc.), reflecting the efficiency of
inter-agent collaboration communication.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `operation.name` | `gen_ai.agent.a2a.operation.name` | string | yes | |
| `gen_ai.system` | `gen_ai.system` | string | no | `A2A` |
| `error.type` | `error.type` | string | no | |

#### gen_ai.agent.a2a.streaming.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2a_streaming_duration_seconds` |
| Type / unit | histogram / s |

A2A streaming duration: how long a streaming message (SendStreamingMessage)
lasts from start to end, reflecting the promptness and continuity of streamed
responses. Attributes as above (`operation.name` / `gen_ai.system` /
`error.type`).

#### gen_ai.agent.a2at.task.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_task_duration_milliseconds` |
| Type / unit | histogram / ms |

Collaboration task duration: the end-to-end processing time of an A2A-T
collaboration task (task-t) from creation to completion — the core metric of
multi-agent collaboration efficiency.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `task.type` | `gen_ai.agent.a2at.task.type` | string | yes | |
| `task.object` | `gen_ai.agent.a2at.task.object` | string | no | |
| `task.status` | `gen_ai.agent.a2at.task.status` | string | no | `completed` / `failed` / `cancelled` |

#### gen_ai.agent.a2at.task.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_task_count_total` |
| Type / unit | counter / — |

Collaboration task count: cumulative number of collaboration tasks processed,
accumulated by task type and task object (runId), reflecting collaboration
throughput. Attributes as above (`task.type` / `task.object` / `task.status`).

#### gen_ai.agent.a2at.negotiation.rounds

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_negotiation_rounds` |
| Type / unit | histogram / {round} |

Negotiation rounds: how many rounds a multi-agent negotiation (negotiation-t)
went through to reach a result — more rounds mean a higher cost of reaching
agreement.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `negotiation.id` | `gen_ai.agent.a2at.negotiation.id` | string | no | |
| `negotiation.result` | `gen_ai.agent.a2at.negotiation.result` | string | no | |

#### gen_ai.agent.a2at.negotiation.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_negotiation_count_total` |
| Type / unit | counter / — |

Negotiation count: cumulative number of negotiations, accumulated by result
(accepted / rejected, …), reflecting the success distribution of negotiations.
Attribute: `negotiation.result`
(`gen_ai.agent.a2at.negotiation.result`, string, optional).

#### gen_ai.agent.a2at.notification.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_notification_count_total` |
| Type / unit | counter / — |

Notification count: number of notifications emitted through the notification-t
extension during collaboration, accumulated by topic (fault-alert alarms,
progress-report updates, …), reflecting how often the collaboration announces
outward.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `notification.topic` | `gen_ai.agent.a2at.notification.topic` | string | no | |
| `notification.result` | `gen_ai.agent.a2at.notification.result` | string | no | `sent` / `failed` |

#### gen_ai.agent.a2at.authorization.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_authorization_count_total` |
| Type / unit | counter / — |

Authorization count: cumulative authorization count across Authorization-T
stages; the required `authorization.stage` (e.g. `preauthorize` / `execute`)
separates pre-authorization from authorization execution, accumulated by
policy operation type (create / modify / delete), reflecting the intensity of
security control.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `authorization.stage` | `gen_ai.agent.a2at.authorization.stage` | string | yes | e.g. `preauthorize` / `execute` |
| `authorization.policy.operation.type` | `gen_ai.agent.a2at.authorization.policy.operation.type` | string | no | |
| `authorization.result` | `gen_ai.agent.a2at.authorization.result` | string | no | `allowed` / `denied` / `error` |

#### gen_ai.agent.a2at.authorization.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_authorization_duration_milliseconds` |
| Type / unit | histogram / ms |

Authorization latency: the processing-time distribution of a single
authorization, split by `authorization.stage`, reflecting the extra latency
the authorization chain adds to operations. Attributes as above
(`authorization.stage` / `authorization.policy.operation.type` /
`authorization.result`).

### A.2 Collaborative Workflow (4)

#### gen_ai.agent.a2at.workflow.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_workflow_duration_milliseconds` |
| Type / unit | histogram / ms |

Workflow duration: the total time a workflow runs from start to end,
accumulated by workflow type and status (completed / failed), reflecting
process-level execution efficiency.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `workflow.type` | `gen_ai.agent.a2at.workflow.type` | string | yes | |
| `workflow.status` | `gen_ai.agent.a2at.workflow.status` | string | yes | |

#### gen_ai.agent.a2at.workflow.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_workflow_count_total` |
| Type / unit | counter / — |

Workflow count: cumulative number of workflows executed, accumulated by type
and status, reflecting workflow throughput and success distribution.
Attributes as above (`workflow.type` / `workflow.status`).

#### gen_ai.agent.a2at.step.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_step_duration_milliseconds` |
| Type / unit | histogram / ms |

Workflow step latency: the time for a single workflow step completed by its
owning agent, used to compare steps side by side and locate slow steps.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `workflow.step.status` | `gen_ai.agent.a2at.workflow.step.status` | string | yes | |
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | yes | |

#### gen_ai.agent.a2at.step.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_step_count_total` |
| Type / unit | counter / — |

Workflow step terminal-state count, accumulated by agent and execution status.
Attributes as above (`workflow.step.status` / `gen_ai.agent.name`).

### A.3 Agent (4)

#### gen_ai.agent.a2at.substep.duration

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_substep_duration_milliseconds` |
| Type / unit | histogram / ms |

Substep latency: the processing time of an agent-internal substep, accumulated
by agent and execution status (success / failed), for fine-grained localization
of performance bottlenecks inside an agent.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | yes | |
| `substep.status` | `gen_ai.agent.a2at.substep.status` | string | yes | |

#### gen_ai.agent.a2at.substep.count

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_agent_a2at_substep_count_total` |
| Type / unit | counter / — |

Agent substep terminal-state count, accumulated by agent and execution status.
Attributes as above (`gen_ai.agent.name` / `substep.status`).

#### gen_ai.client.inference.usage.input_tokens

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_client_inference_usage_input_tokens_total` |
| Type / unit | counter / token |

Input token count of model invocations; recorded only when the model actually
returns usage.

| Attribute | OTel full name | Type | Required | Values |
|---|---|---|---|---|
| `gen_ai.operation.name` | `gen_ai.operation.name` | string | yes | |
| `gen_ai.provider.name` | `gen_ai.provider.name` | string | yes | |
| `gen_ai.token.modality` | `gen_ai.token.modality` | string | yes | |
| `gen_ai.agent.name` | `gen_ai.agent.name` | string | no | |
| `gen_ai.request.model` | `gen_ai.request.model` | string | no | |

#### gen_ai.client.inference.usage.output_tokens

| Item | Value |
|---|---|
| Query-service base name | `gen_ai_client_inference_usage_output_tokens_total` |
| Type / unit | counter / token |

Output token count of model invocations; recorded only when the model actually
returns usage. Attributes as above (`gen_ai.operation.name` /
`gen_ai.provider.name` / `gen_ai.token.modality` / `gen_ai.agent.name` /
`gen_ai.request.model`).

## Appendix B: Measured Adapter Conventions

The following characteristics are **measured behavior** (the query service's
interface documentation does not state them); the adapter layer
(`src/services/obs-adapter.js`) converts responses accordingly:

1. **Spans have no `parentSpanId`**: the hierarchy is derived from time ranges
   — the same service may have two `a2at.workflow` spans (outer orchestration
   + inner PSOP execution), and a delegated sub-flow (another service) is
   temporally enclosed by one step of the main flow;
2. **Logs have no category / usable timestamp / severity text**:
   `timeUnixNano` is `"0"`, `severityText` is empty, only `severityNumber`
   exists; the category is matched exactly by `eventName` against the five
   standard events (`message` / `workflow` / `step` / `substep` / `agent.lcm`),
   and anything unmatched goes to native logs (no attribute-based guessing);
   times are aligned to the owning span;
3. **Metric `type` is `null` and `charts` is `null`**: types are inferred from
   the Prometheus name suffix (`_total` → counter, etc.), and charts are
   generated frontend-side from `series`;
4. **Data points are `[timestamp, "string value"]`**: Prometheus range shape;
   values must be parsed as numbers;
5. **`*.duration` maps to the histogram three-piece set**: average =
   `Σsum / Σcount` (aligned by labels);
6. **PromQL `rate` / `increase` / `histogram_quantile` are disabled**: the
   collector starts a new JVM per run, cumulative values reach their final
   value at the first sample, and rate-family functions always return 0 or
   empty (measured); cross-run isolation relies on the server-side per-run
   query window, not a `run_id` label;
7. **Metrics are retained for 1 year**: expired runs show an "metrics
   expired" degraded hint (not a query failure); Trace / Log are retained
   persistently;
8. **Task / step automation flags are not in the list or detail interfaces**:
   the task-level flag comes from the `gen_ai.agent.a2at.workflow.automated`
   attribute on the workflow spans in the Trace (all reported values merged —
   any `false` counts as containing manual steps), the step-level flag from the
   matching step span's `gen_ai.agent.a2at.workflow.step.automated`; unreported
   values display as "not reported".

## Typical Calling Flow

The list page makes a single call; after the user selects a run, the detail
loads 4 interfaces in parallel by `traceId`:

```text
enter /observation
  └─ POST /api/v1/observability/workflows        { limit: 50 }        → list + summary cards

open a task (by traceId)
  ├─ GET  /api/v1/observability/workflows/{id}                        → summary + psop
  ├─ POST /api/v1/observability/workflows/{id}/trace
  │        { includeAttributes: true, includeEvents: true, includeLinks: true }
  ├─ POST /api/v1/observability/workflows/{id}/logs   { limit: 200 }
  └─ POST /api/v1/observability/workflows/{id}/metrics { windowMin: 5, step: "15s" }
```

Once all four succeed, the adapter assembles the full task view (token total =
Trace `gen_ai.usage.*` sum + Metric `gen_ai_client_inference_usage_*_tokens_total`
sum via `tokens.metricTokens`); any failure shows the
error and troubleshooting hints on the detail page.

**The Metric tab fetches metrics through a separate run-level snapshot**
(shared by the 17 Metric signal cards in API mode):

```text
enter the Metric tab
  └─ POST /api/v1/observability/workflows/{id}/metrics { windowMin: 0 }
       → run-level snapshot (60 s TTL cache; windowMin: 0 triggers the
         server-side per-run window: startedAt-15s ~ startedAt+duration+30s)
```

The detail load's `getMetrics` (`windowMin: 5`) feeds the
chart fallback; once the Metric tab mounts it uses the
snapshot request instead (one request for the whole page instead of one per
card; tab switches / re-selecting the same run hit the cache with zero
requests; failures are not cached — remounting retries).

**The "In period" block on the workflow cards uses the service-level
window query** (cross-run statistics, window = the period selected on the list page):

```text
workflow card mounts on the detail page
  ├─ POST /api/v1/observability/metrics/window
  │        { service, metric: "workflowDuration", from: period start, to: period end }
  │        → duration card: same-type histogram (buckets) or stats line (fallback)
  └─ POST /api/v1/observability/metrics/window
           { metric: "workflowCount", from: period start, to: period end }
           → count card: type × status heat map
```

Both window queries use a 60s TTL cache each (a second fetch path alongside
the run-window snapshot); failures show an error row, never a silent zero. The
duration baseline of anomaly detection uses the same endpoint, run-anchored and
without `service`: `{ metric: "workflowDuration", from: startedAt-24h, to: startedAt }`.

## Frontend Internal Route Inventory

Menus and routes the plugin registers with the portal (`plugin.manifest.json`;
the portal's `bundled-plugins.json` holds the preset registration):

| Route | menuId | Menu (labelKey) | order | Description |
|---|---|---|---|---|
| `/observation` | `metrics-observation` | `Observability Center` | 7 | List + detail |
| `/observation/third-party` | `third-party-observability` | `Third-party Observability` | 8 | Third-party component cards (`componentExport: ThirdPartyObservability`) |

The two menu items collapse into one parent menu in the portal header via
`group: "Observability Center"`; the bundle registers both Chinese and English
labels into the portal i18n at load time.
