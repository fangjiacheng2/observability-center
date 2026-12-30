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

# Observability Center Build and Deployment

## 1. Scope and Artifacts

This document covers the plugin's build artifacts, portal integration,
environment switching, and troubleshooting. Every target environment (local
integration / portal server) uses the same artifacts and the same steps — the
only per-environment difference is `runtime-config.json`.

```bash
npm run build:plugin
```

Build = UMD bundling (`vite.bundle.config.js`) + mock data generation
(`scripts/gen-mock-tasks.mjs`). Artifacts land in `dist-plugin/`:

| File | Description |
|---|---|
| `index.js` | UMD bundle, mounts `window.__OPENAN_PLUGIN__observation_center` |
| `index.css` | Plugin styles |
| `plugin.manifest.json` | Portal bundle-loader metadata (id / menu / routes / entry) |
| `mock-collab-tasks.json` | Built-in mock data (fallback data source when the query service is not integrated) |

**The deployment-time configuration file is not part of the build output**:
copy `runtime-config.template.json` to `runtime-config.json`, fill it in per
environment, and deploy it alongside the artifacts into the plugin directory.
It is not bundled, and real values are never committed.

## 2. Portal Integration

### 2.1 Deploying the Artifacts

Copy every file from `dist-plugin/` into the portal's static directory:

```text
<portal static root>/plugins/observation-center/
  ├─ index.js
  ├─ index.css
  ├─ plugin.manifest.json
  ├─ mock-collab-tasks.json
  └─ runtime-config.json      ← fill in per environment (may be omitted = not integrated, mock data)
```

For local integration this is the openan-portal project's
`portal/public/plugins/observation-center/`; a portal server works the same
way in its own static directory.

**`runtime-config.json` must sit next to `index.js`**: the plugin derives the
config file location from its own script's address (no hardcoded `/plugins/`
prefix), so when the directory name changes the config file simply follows.

### 2.2 Registration

The portal's `bundled-plugins.json` presets the `observation-center`
registration (`mode: bundle`, `entry: /plugins/observation-center`). When
deploying into a fresh portal environment, verify that the entry exists; no
plugin file needs changing.

### 2.3 Verification

| Check | Expected |
|---|---|
| Menu | The portal header shows the "Observability Center" parent menu (order 7) with "Observability Center" and "Third-party Observability" children |
| Data-source badge | Configured → "查询服务 · 实时" (query service · live); not configured → "模拟数据 · SDK 存储形态" (mock data · SDK storage shape) |
| List page | Task list and summary cards render |
| Third-party observability | Three cards (Langfuse / Grafana / Prometheus), all "ready" |

## 3. Environment Switching

Switching environments (changing the query service address, moving from demo
to production) **only changes `runtime-config.json` — neither code nor build
artifacts change**:

```json
{
  "obsApi": {
    "baseUrl": "https://<query-service-host>",
    "timeoutMs": 20000,
    "limit": 50
  }
}
```

| `baseUrl` value | Behavior |
|---|---|
| `"https://<host>"` | Browser connects directly to the query service (requires a valid certificate + CORS allowing the portal origin) |
| `""` (empty string) | Same origin with the portal, via the portal reverse proxy |
| Omitted / whitespace / file missing | Not integrated; falls back to built-in mock data |

Ad-hoc overrides need no file change: URL parameters (`?obsApi=<host>`) or a
portal-injected global (`window.__OPENAN_OBS_API__`) take higher priority —
see [User Guide](./Observability%20Center%20User%20Guide.md) 2.3.

## 4. Troubleshooting

| Symptom | Investigation |
|---|---|
| No "Observability Center" menu in the portal | Were the artifacts copied to `plugins/observation-center/`? Does the portal's `bundled-plugins.json` contain the registration? Any plugin loading errors in the browser console (404 / UMD execution error)? |
| Badge shows mock data but integration is expected | Is `runtime-config.json` next to `index.js`? Is `obsApi.baseUrl` omitted / whitespace? Is the file valid JSON (parse failures count as not integrated)? |
| Badge shows "查询服务 · 连接失败" (connection failed) | Hover the badge for the reason; invalid certificates (`ERR_CERT_DATE_INVALID` etc.) can only be fixed by renewing server-side; CORS blocks require the query service to allow the portal origin; unreachable network means checking the service and firewalls |
| List has data but metric cards say expired | Prometheus metrics are retained for 1 year; expiry is the expected degraded state (Trace / Log remain queryable); run a task again to refresh metrics |
| List has data but the detail opens empty | That run has no traceId (storage-transient); no fallback by design |
| Third-party cards won't open / wrong address | Default addresses are listed in [User Guide](./Observability%20Center%20User%20Guide.md) 2.3; verify an override with the matching `window.__OPENAN_OBSERVATION_*_URL__` global |
