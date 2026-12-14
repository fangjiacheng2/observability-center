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
 *    distributed under the License is distributed on an AS IS BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 #>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RunId,
    [ValidateSet('success', 'authorization-denied', 'diagnosis-failed')]
    [string]$Case = 'success',
    [ValidateSet('complaint', 'mobile-fault', 'broadband-assurance', 'ig1501', 'ig1501b', 'ig1501c', 'ig1502a', 'ig1503a', 'ig1503d', 'ig1504a', 'ig1504b', 'ig1505g', 'ig1521c', 'ig1523a', 'ig1523b', 'ig1523d', 'ig1523e', 'ig1524b', 'ig1525e', 'ig1526a')]
    [string]$Scenario = 'complaint'
)

$ErrorActionPreference = 'Stop'
$demoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$reportPath = Join-Path $demoRoot "artifacts\$RunId.json"
$failures = [System.Collections.Generic.List[string]]::new()
if (-not (Test-Path -LiteralPath $reportPath)) {
    throw "Report not found: $reportPath"
}
$report = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
$history = @($report.history)
$rootUrls = @($report.agentUrls)
$roleNames = @('west', 'east', 'transport', 'waimo')
$roleReports = @()
$allRecords = @()

if ([string]$report.transportMode -ne 'multi-http') { $failures.Add("expected multi-http, got $($report.transportMode)") }
$workflowIds = @{ complaint = '1d4c367d-9f0c-4400-85d2-caaf21ee37af-waimo'; 'mobile-fault' = '72315c94-a1f3-451b-9244-59fe761616cc'; 'broadband-assurance' = '437c6d55-6069-4b42-95d8-7d217c44612b' }
if (-not $workflowIds.ContainsKey($Scenario)) { $workflowIds[$Scenario] = (Get-Content -Raw (Join-Path $demoRoot "src/main/resources/scenario/$Scenario.json") | ConvertFrom-Json).id }
if ([string]$report.workflowId -ne $workflowIds[$Scenario]) { $failures.Add('workflowId does not match the scenario') }
if ($rootUrls.Count -ne 4) { $failures.Add("expected four root AgentCard URLs, got $($rootUrls.Count)") }

foreach ($role in $roleNames) {
    $path = Join-Path $demoRoot "artifacts\$RunId.$role.json"
    if (-not (Test-Path -LiteralPath $path)) {
        $failures.Add("missing role report: $path")
        continue
    }
    $roleReport = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $roleReports += $roleReport
    if ([string]$roleReport.role -ne $role) { $failures.Add("role report mismatch: expected $role") }
    if ([string]::IsNullOrWhiteSpace([string]$roleReport.roleUrl)) { $failures.Add("$role did not record roleUrl") }
    $allRecords += @($roleReport.agentRecords)
}

$transportRecords = @($roleReports | Where-Object { $_.role -eq 'transport' } | ForEach-Object { $_.agentRecords })
$westRecords = @($roleReports | Where-Object { $_.role -eq 'west' } | ForEach-Object { $_.agentRecords })
$eastRecords = @($roleReports | Where-Object { $_.role -eq 'east' } | ForEach-Object { $_.agentRecords })
$waimoRecords = @($roleReports | Where-Object { $_.role -eq 'waimo' } | ForEach-Object { $_.agentRecords })
if ($Scenario -eq 'complaint' -and (@($transportRecords | Where-Object { $_.skill -eq 'Information Negotiation' -and $_.status -eq 'completed' }).Count -ne 1 -or $transportRecords.Count -ne 1)) {
    $failures.Add('Transport did not receive exactly one information negotiation request')
}

if ($Scenario -ne 'complaint') {
    if (-not $report.success) { $failures.Add('scenario did not complete') }
    if ($Scenario -in @("mobile-fault", "broadband-assurance") -and $history.Count -ne 5) { $failures.Add("expected 5 tasks, got $($history.Count)") }
    if ($Scenario -like 'ig*') {
        $tasks = @((Get-Content -Raw (Join-Path $demoRoot "src/main/resources/scenario/$Scenario.json") | ConvertFrom-Json).steps | ForEach-Object { $_.subtasks })
        if ($history.Count -ne $tasks.Count) { $failures.Add('task count mismatch') }
        foreach ($task in $tasks) {
            if (@($history | Where-Object { $_.agent -eq $task.agent -and $_.task -eq $task.description -and $_.status -eq 'success' }).Count -lt 1) {
                $failures.Add("missing completed task: $($task.agent) / $($task.description)")
            }
        }
    }
    if ($Scenario -in @('mobile-fault', 'broadband-assurance') -and @($allRecords | Where-Object { $_.kind -eq 'workflow-task' -and $_.status -eq 'completed' }).Count -lt 2) { $failures.Add('expected completed HTTP agent records') }
} elseif ($Case -eq 'success') {
    if (-not $report.success) { $failures.Add('success case did not complete') }
    if ($history.Count -ne 6) { $failures.Add("expected 6 WAIMO history entries, got $($history.Count)") }
    foreach ($step in @('投诉受理', '投诉识别', '定界定位', '检索传输智能体', '投诉报结')) {
        if (@($history | Where-Object { $_.step -eq $step -and $_.agent -eq 'WAIMO Complaint Agent' -and $_.status -eq 'success' }).Count -ne 1) {
            $failures.Add("WAIMO local PSOP substep did not complete: $step")
        }
    }
    if (-not ($history.step -contains '投诉报结')) { $failures.Add('WAIMO closure step is missing') }
    foreach ($skill in @('Restoration Result Reply')) {
        if (@($waimoRecords | Where-Object { $_.skill -eq $skill -and $_.status -eq 'completed' }).Count -ne 1) { $failures.Add("WAIMO notification missing: $skill") }
    }
    $streamStages = @($report.events | Where-Object { $_.type -eq 'agent_artifact_update' -and $_.data.artifact_id -in @('restoration-plan', 'restoration-result') } | ForEach-Object { $_.data.artifact_id })
    if ($streamStages.Count -ne 2 -or $streamStages[0] -ne 'restoration-plan' -or $streamStages[1] -ne 'restoration-result') { $failures.Add('Restoration SSE plan/result events missing or out of order') }
    if (@($westRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'completed' }).Count -ne 1) {
        $failures.Add('West OMC diagnosis record is missing')
    }
    if (@($eastRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'completed' }).Count -ne 1) {
        $failures.Add('East OMC diagnosis record is missing')
    }
    foreach ($step in @('授权校验', '动网操作授权', '抢通执行')) {
        if (@($westRecords | Where-Object { $_.step -eq $step -and $_.status -eq 'completed' }).Count -ne 1) {
            $failures.Add("Selected OMC step did not complete: $step")
        }
    }
} elseif ($Case -eq 'authorization-denied') {
    if ($report.success) { $failures.Add('authorization-denied case unexpectedly succeeded') }
    if ($history.Count -ne 5) { $failures.Add("expected 5 history entries, got $($history.Count)") }
    if (-not ($history.step -contains '投诉诊断处置')) { $failures.Add('failed dispatch step is missing') }
    if ($history.step -contains '投诉报结' -or $history.step -contains '人工修复') { $failures.Add('downstream steps ran after authorization denial') }
    if (@($westRecords | Where-Object { $_.step -eq '动网操作授权' -and $_.status -eq 'failed' -and $_.errorCode -eq 'authorization.denied' }).Count -ne 1) {
        $failures.Add('Selected OMC authorization denial record is missing')
    }
} else {
    if ($report.success -or $history.Count -ne 5 -or $history.step -contains '投诉报结') { $failures.Add('diagnosis-failed workflow state invalid') }
    if (@($westRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'failed' -and $_.errorCode -eq 'diagnosis.unavailable' }).Count -ne 1) { $failures.Add('West diagnosis failure record missing') }
    if (@($westRecords | Where-Object { $_.step -eq '授权校验' -or $_.step -eq '抢通执行' }).Count -gt 0) { $failures.Add('Authorization or repair ran after diagnosis failed') }
}

$summary = [ordered]@{
    runId = $RunId
    case = $Case
    success = [bool]$report.success
    historyCount = $history.Count
    roleCount = $roleReports.Count
    recordCount = $allRecords.Count
    failureCount = $failures.Count
    report = $reportPath
}
$summary | ConvertTo-Json
if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ }
    exit 1
}
