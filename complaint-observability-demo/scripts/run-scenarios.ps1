<#
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the "License"); you may
 *    not use this file except in compliance with the License. You may obtain
 *    a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 #>

[CmdletBinding()]
param(
    [string]$RunId = "scenarios-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())",
    [switch]$EnableTelemetry,
    [string]$OtelEndpoint = 'http://127.0.0.1:14317',
    [string]$WorkflowEngineVersion = '',
    [string]$ObservabilityVersion = '',
    [string]$ObservabilityIntegrationVersion = ''
)
$ErrorActionPreference = 'Stop'
foreach ($scenario in @('complaint', 'mobile-fault', 'broadband-assurance', 'ig1501', 'ig1501b', 'ig1501c', 'ig1502a', 'ig1503a', 'ig1503d', 'ig1504a', 'ig1504b', 'ig1505g', 'ig1521c', 'ig1523a', 'ig1523b', 'ig1523d', 'ig1523e', 'ig1524b', 'ig1525e', 'ig1526a')) {
    & (Join-Path $PSScriptRoot 'run-four-jvm.ps1') -Scenario $scenario -RunId "$RunId-$scenario" -EnableTelemetry:$EnableTelemetry -OtelEndpoint $OtelEndpoint -WorkflowEngineVersion $WorkflowEngineVersion -ObservabilityVersion $ObservabilityVersion -ObservabilityIntegrationVersion $ObservabilityIntegrationVersion
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
