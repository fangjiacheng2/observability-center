<#
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the License); you may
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
    [Parameter(Position = 0)]
    [ValidateSet('run', 'storage', 'start-roles', 'stop-roles', 'verify')]
    [string]$Command = 'run',
    [Parameter(Position = 1)]
    [string]$Action = '',
    [ValidateSet('complaint', 'mobile-fault', 'broadband-assurance', 'ig1501', 'ig1501b', 'ig1501c', 'ig1502a', 'ig1503a', 'ig1503d', 'ig1504a', 'ig1504b', 'ig1505g', 'ig1521c', 'ig1523a', 'ig1523b', 'ig1523d', 'ig1523e', 'ig1524b', 'ig1525e', 'ig1526a', 'all')]
    [string]$Scenario = 'complaint',
    [ValidateSet('success', 'authorization-denied', 'diagnosis-failed', 'token-spike', 'duration-slow', 'negotiation-retry', 'negotiation-loop', 'negotiation-path')]
    [string]$Case = 'success',
    [int]$RetryTimes = 3,
    [string]$RunId = '',
    [switch]$Simulated,
    [switch]$EnableTelemetry,
    [string]$OtelEndpoint = 'http://127.0.0.1:14317',
    [ValidateSet('grpc', 'http/protobuf')]
    [string]$OtelProtocol = 'grpc',
    [string]$WorkflowEngineVersion = '',
    [string]$ObservabilityVersion = '',
    [string]$ObservabilityIntegrationVersion = '',
    [int]$TimeoutSeconds = 10800,
    [int]$StopTimeoutSeconds = 30,
    [int]$WestPort = 9101,
    [int]$EastPort = 9102,
    [int]$TransportPort = 9103,
    [int]$WaimoPort = 9104,
    [string]$WslDistro = 'Ubuntu',
    [string]$StorageRoot = $env:OPENAN_STORAGE_ROOT,
    [ValidateRange(60, 86400)]
    [int]$WslKeepAliveSeconds = 86400,
    [ValidateRange(30, 300)]
    [int]$StorageTimeoutSeconds = 120
)

$ErrorActionPreference = 'Stop'
$demoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$artifactRoot = Join-Path $demoRoot 'artifacts'
$logRoot = Join-Path $demoRoot 'target\four-jvm-logs'
$allScenarios = @('complaint', 'mobile-fault', 'broadband-assurance', 'ig1501', 'ig1501b', 'ig1501c', 'ig1502a', 'ig1503a', 'ig1503d', 'ig1504a', 'ig1504b', 'ig1505g', 'ig1521c', 'ig1523a', 'ig1523b', 'ig1523d', 'ig1523e', 'ig1524b', 'ig1525e', 'ig1526a')

function Set-JsonProperty($Target, [string]$Name, $Value) {
    $Target | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force
}

function Save-Report($Report, [string]$Path) {
    $temporary = "$Path.simulated.tmp"
    $Report | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $temporary -Encoding utf8
    Move-Item -LiteralPath $temporary -Destination $Path -Force
}

function Resolve-StorageRoot {
    $candidates = if ($StorageRoot) { @($StorageRoot) } else { @(
        (Join-Path $demoRoot '..\observability-sdk-java\deploy\local-storage'),
        (Join-Path $demoRoot '..\..\observability-sdk-java-collection\deploy\local-storage'),
        (Join-Path $demoRoot '..\..\observability-sdk-java\deploy\local-storage')
    ) }
    $found = $candidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'compose.yaml') -PathType Leaf } | Select-Object -First 1
    if ($null -eq $found) {
        throw "Cannot locate observability-sdk-java local-storage. Checked: $($candidates -join ', ')"
    }
    return (Resolve-Path -LiteralPath $found).Path
}

function ConvertTo-WslPath([string]$WindowsPath) {
    if ($WindowsPath -notmatch '^(?<drive>[A-Za-z]):(?<rest>.*)$') {
        throw "Expected an absolute Windows path: $WindowsPath"
    }
    return "/mnt/$($Matches.drive.ToLower())$($Matches.rest.Replace('\', '/'))"
}

function Stop-PreviousWslKeepAlive([string]$KeepAlivePath) {
    if (-not (Test-Path -LiteralPath $KeepAlivePath)) { return }
    $previousPid = [int](Get-Content -LiteralPath $KeepAlivePath -Raw).Trim()
    $previous = Get-Process -Id $previousPid -ErrorAction SilentlyContinue
    if ($null -ne $previous -and $previous.ProcessName -eq 'wsl') {
        Stop-Process -Id $previousPid -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $KeepAlivePath -Force -ErrorAction SilentlyContinue
}

function Wait-HttpEndpoint([string]$Uri) {
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($StorageTimeoutSeconds)
    do {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri $Uri -Method Get -TimeoutSec 3
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 500) { return }
        } catch { }
        Start-Sleep -Seconds 2
    } while ([DateTimeOffset]::UtcNow -lt $deadline)
    throw "Local storage endpoint did not become ready: $Uri"
}

function Invoke-StorageCommand([string]$StorageAction) {
    if ($StorageAction -notin @('start', 'stop')) {
        throw "Usage: demo.ps1 storage <start|stop> [-StorageRoot <path>]"
    }
    $resolvedRoot = Resolve-StorageRoot
    Write-Output "LOCAL_STORAGE_ROOT=$resolvedRoot"
    $composePath = Join-Path $resolvedRoot 'compose.yaml'
    $docker = Get-Command docker -ErrorAction SilentlyContinue
    $wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
    $keepAlivePath = Join-Path $demoRoot 'target\local-storage-wsl.pid'

    if ($StorageAction -eq 'stop') {
        if ($null -ne $docker) {
            & docker compose --project-name openan-complaint-demo -f $composePath down
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } else {
            if ($null -eq $wsl) { throw 'Neither Docker CLI nor wsl.exe is available.' }
            if (Test-Path -LiteralPath $composePath) {
                $wslComposePath = ConvertTo-WslPath $composePath
                & wsl.exe -d $WslDistro -u root -- docker compose --project-name openan-complaint-demo -f $wslComposePath down
                if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            }
        }
        Stop-PreviousWslKeepAlive $keepAlivePath
        return
    }

    if ($null -ne $docker) {
        Stop-PreviousWslKeepAlive $keepAlivePath
        & docker compose --project-name openan-complaint-demo -f $composePath up -d
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Wait-HttpEndpoint 'http://127.0.0.1:19200/'
        & docker compose --project-name openan-complaint-demo -f $composePath up -d data-prepper jaeger collector
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Wait-HttpEndpoint 'http://127.0.0.1:16686/'
        Write-Output 'LOCAL_STORAGE_RUNTIME=windows-docker'
        return
    }

    if ($null -eq $wsl) { throw 'Neither Docker CLI nor wsl.exe is available.' }
    Stop-PreviousWslKeepAlive $keepAlivePath
    & wsl.exe -d $WslDistro -u root -- docker info | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "WSL Docker daemon is unavailable in distro $WslDistro." }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $keepAlivePath) | Out-Null
    $keepAlive = Start-Process -FilePath 'wsl.exe' -ArgumentList @(
        '-d', $WslDistro, '-u', 'root', '--', 'sleep', "$WslKeepAliveSeconds") -WindowStyle Hidden -PassThru
    $keepAlive.Id | Set-Content -LiteralPath $keepAlivePath -Encoding ascii
    $wslComposePath = ConvertTo-WslPath $composePath
    try {
        & wsl.exe -d $WslDistro -u root -- docker compose --project-name openan-complaint-demo -f $wslComposePath up -d
        if ($LASTEXITCODE -ne 0) { throw "WSL Docker Compose failed with exit code $LASTEXITCODE." }
        Wait-HttpEndpoint 'http://127.0.0.1:19200/'
        & wsl.exe -d $WslDistro -u root -- docker compose --project-name openan-complaint-demo -f $wslComposePath up -d data-prepper jaeger collector
        if ($LASTEXITCODE -ne 0) { throw "WSL Docker Compose dependency restart failed with exit code $LASTEXITCODE." }
        Wait-HttpEndpoint 'http://127.0.0.1:16686/'
        Write-Output "LOCAL_STORAGE_RUNTIME=wsl:$WslDistro"
    } catch {
        Stop-PreviousWslKeepAlive $keepAlivePath
        throw
    }
}

function Wait-AgentCard([string]$Url, [int]$WaitSeconds = 45) {
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($WaitSeconds)
    do {
        try {
            $response = Invoke-RestMethod -Uri ($Url.TrimEnd('/') + '/.well-known/agent-card.json') -Method Get -TimeoutSec 3
            if ($null -ne $response.name) { return }
        } catch { }
        Start-Sleep -Milliseconds 250
    } while ([DateTimeOffset]::UtcNow -lt $deadline)
    throw "AgentCard did not become ready: $Url"
}

function Start-DemoRoles([string]$TargetScenario, [string]$TargetCase, [string]$TargetRunId, [bool]$TelemetryEnabled, [string]$Endpoint, [string]$Protocol, [string]$ProxyId) {
    if ($TargetScenario -ne 'complaint' -and $TargetCase -ne 'success') { throw 'New scenarios only support the success case.' }
    $statePath = Join-Path $artifactRoot "$TargetRunId.multiprocess.json"
    $otelEnabled = if ($TelemetryEnabled) { 'true' } else { 'false' }
    Push-Location $demoRoot
    try {
        New-Item -ItemType Directory -Force -Path $artifactRoot, $logRoot | Out-Null
        $mavenOverrides = @()
        if ($WorkflowEngineVersion) { $mavenOverrides += "-Dworkflow.engine.version=$WorkflowEngineVersion" }
        if ($ObservabilityVersion) { $mavenOverrides += "-Dobservability.version=$ObservabilityVersion" }
        if ($ObservabilityIntegrationVersion) { $mavenOverrides += "-Dobservability.integration.version=$ObservabilityIntegrationVersion" }
        & mvn -B -ntp package '-DskipTests' @mavenOverrides
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & mvn -B -ntp dependency:build-classpath "-Dmdep.outputFile=$demoRoot\target\classpath.txt" '-Dmdep.includeScope=runtime' '-Dmdep.regenerateFile=true' @mavenOverrides
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $classPath = ((Join-Path $demoRoot 'target\classes') + ';' + (Get-Content (Join-Path $demoRoot 'target\classpath.txt') -Raw).Trim())
        $javaExe = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin\java.exe' } else { 'java' }

        $roles = @(
            [ordered]@{ role = 'west'; port = $WestPort; url = "http://127.0.0.1:$WestPort"; service = 'complaint-west' },
            [ordered]@{ role = 'east'; port = $EastPort; url = "http://127.0.0.1:$EastPort"; service = 'complaint-east' },
            [ordered]@{ role = 'transport'; port = $TransportPort; url = "http://127.0.0.1:$TransportPort"; service = 'complaint-transport' },
            [ordered]@{ role = 'waimo'; port = $WaimoPort; url = "http://127.0.0.1:$WaimoPort"; service = 'complaint-waimo' }
        )
        $processes = [System.Collections.Generic.List[object]]::new()
        $oldProtocol = $env:OTEL_EXPORTER_OTLP_PROTOCOL
        $oldEndpoint = $env:OTEL_EXPORTER_OTLP_ENDPOINT
        $oldHistogram = $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION
        try {
            if ($TelemetryEnabled) {
                $env:OTEL_EXPORTER_OTLP_PROTOCOL = $Protocol
                $env:OTEL_EXPORTER_OTLP_ENDPOINT = $Endpoint
                if ([string]::IsNullOrWhiteSpace($env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION)) {
                    $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION = 'base2_exponential_bucket_histogram'
                }
            }
            foreach ($role in $roles) {
                $arguments = @(
                    '-cp', $classPath,
                    "-Ddemo.role=$($role.role)",
                    "-Ddemo.case=$TargetCase",
                    "-Ddemo.retry.times=$RetryTimes",
                    "-Ddemo.scenario=$TargetScenario",
                    "-Ddemo.run.id=$TargetRunId",
                    "-Ddemo.metrics.isolated=$TelemetryEnabled",
                    "-Ddemo.simulated=$Simulated",
                    "-Ddemo.port=$($role.port)",
                    '-Dopenan.workflow.business.domain=telecommunications',
                    $(if ($TargetScenario -eq 'complaint') { '-Dopenan.workflow.business.customer=enterprise-customer' } else { '-Dopenan.workflow.business.customer=demo-customer' }),
                    "-Ddemo.public.url=$($role.url)",
                    "-Ddemo.service.name=$($role.service)",
                    "-Ddemo.otel.enabled=$otelEnabled",
                    "-Ddemo.west.url=$($roles[0].url)",
                    "-Ddemo.east.url=$($roles[1].url)",
                    "-Ddemo.transport.url=$($roles[2].url)",
                    "-Ddemo.waimo.url=$($roles[3].url)",
                    'net.openan.demo.complaint.RoleMain'
                )
                $stdout = Join-Path $logRoot "$TargetRunId.$($role.role).out.log"
                $stderr = Join-Path $logRoot "$TargetRunId.$($role.role).err.log"
                $process = Start-Process -FilePath $javaExe -ArgumentList $arguments -WorkingDirectory $demoRoot -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru
                $processes.Add([pscustomobject]@{
                    role = $role.role; pid = $process.Id; url = $role.url; serviceName = $role.service; stdout = $stdout; stderr = $stderr
                })
                Wait-AgentCard $role.url
            }
            $state = [ordered]@{
                runId = $TargetRunId; case = $TargetCase; transportMode = 'multi-http'
                otelEnabled = $TelemetryEnabled; otelEndpoint = $Endpoint
                startedAtUtc = [DateTimeOffset]::UtcNow.ToString('O'); roles = $processes
            }
            if ($ProxyId) { $state.proxyId = $ProxyId }
            $state | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $statePath -Encoding utf8
            $state | ConvertTo-Json -Depth 10
        } catch {
            foreach ($item in $processes) {
                try { Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($item.url + '/admin/shutdown') -TimeoutSec 2 | Out-Null } catch { }
            }
            throw
        } finally {
            if ($null -eq $oldProtocol) { Remove-Item Env:OTEL_EXPORTER_OTLP_PROTOCOL -ErrorAction SilentlyContinue } else { $env:OTEL_EXPORTER_OTLP_PROTOCOL = $oldProtocol }
            if ($null -eq $oldEndpoint) { Remove-Item Env:OTEL_EXPORTER_OTLP_ENDPOINT -ErrorAction SilentlyContinue } else { $env:OTEL_EXPORTER_OTLP_ENDPOINT = $oldEndpoint }
            if ($null -eq $oldHistogram) { Remove-Item Env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION -ErrorAction SilentlyContinue } else { $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION = $oldHistogram }
        }
    } finally {
        Pop-Location
    }
}

function Stop-DemoRoles([string]$TargetRunId) {
    $statePath = Join-Path $artifactRoot "$TargetRunId.multiprocess.json"
    if (-not (Test-Path -LiteralPath $statePath)) { throw "Multi-process state not found: $statePath" }
    $state = Get-Content -LiteralPath $statePath -Raw -Encoding utf8 | ConvertFrom-Json
    $items = @($state.roles)
    foreach ($item in ($items | Sort-Object role -Descending)) {
        try {
            Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($item.url.TrimEnd('/') + '/admin/shutdown') -TimeoutSec 3 | Out-Null
        } catch {
            Write-Verbose "Shutdown request failed for $($item.role): $($_.Exception.Message)"
        }
    }
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($StopTimeoutSeconds)
    foreach ($item in $items) {
        do {
            $running = Get-Process -Id ([int]$item.pid) -ErrorAction SilentlyContinue
            if ($null -eq $running) { break }
            Start-Sleep -Milliseconds 250
        } while ([DateTimeOffset]::UtcNow -lt $deadline)
        $running = Get-Process -Id ([int]$item.pid) -ErrorAction SilentlyContinue
        if ($null -ne $running) {
            Stop-Process -Id ([int]$item.pid) -Force
            Write-Warning "Force-stopped $($item.role) process $($item.pid) after shutdown timeout"
        }
    }
    if ($state.proxyId) {
        $dir = Join-Path $demoRoot "target\telemetry-$([guid]$state.proxyId)"
        New-Item -ItemType File -Path (Join-Path $dir 'finish') -Force | Out-Null
        $deadline = [DateTimeOffset]::UtcNow.AddSeconds(10)
        $result = Join-Path $dir 'result'
        while (-not (Test-Path $result) -and [DateTimeOffset]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
        if (-not (Test-Path $result) -or (Get-Content $result -Raw) -notmatch '"status":"ok"') {
            throw "Telemetry export failed; see $dir\stderr.log"
        }
    }
    [ordered]@{
        runId = $TargetRunId; stoppedAtUtc = [DateTimeOffset]::UtcNow.ToString('O'); roles = $items | ForEach-Object { $_.role }
    } | ConvertTo-Json -Depth 5
}

function Test-MultiprocessReport([string]$TargetScenario, [string]$TargetCase, [string]$TargetRunId) {
    $reportPath = Join-Path $artifactRoot "$TargetRunId.json"
    $failures = [System.Collections.Generic.List[string]]::new()
    if (-not (Test-Path -LiteralPath $reportPath)) { throw "Report not found: $reportPath" }
    $report = Get-Content -LiteralPath $reportPath -Raw -Encoding utf8 | ConvertFrom-Json
    $history = @($report.history)
    $rootUrls = @($report.agentUrls)
    $roleNames = @('west', 'east', 'transport', 'waimo')
    $roleReports = @()
    $allRecords = @()

    if ([string]$report.transportMode -ne 'multi-http') { $failures.Add("expected multi-http, got $($report.transportMode)") }
    $workflowIds = @{ complaint = '1d4c367d-9f0c-4400-85d2-caaf21ee37af-waimo'; 'mobile-fault' = '72315c94-a1f3-451b-9244-59fe761616cc'; 'broadband-assurance' = '437c6d55-6069-4b42-95d8-7d217c44612b' }
    if (-not $workflowIds.ContainsKey($TargetScenario)) {
        $workflowIds[$TargetScenario] = (Get-Content -Raw -Encoding utf8 (Join-Path $demoRoot "src/main/resources/scenario/$TargetScenario.json") | ConvertFrom-Json).id
    }
    if ([string]$report.workflowId -ne $workflowIds[$TargetScenario]) { $failures.Add('workflowId does not match the scenario') }
    if ($rootUrls.Count -ne 4) { $failures.Add("expected four root AgentCard URLs, got $($rootUrls.Count)") }

    foreach ($role in $roleNames) {
        $path = Join-Path $artifactRoot "$TargetRunId.$role.json"
        if (-not (Test-Path -LiteralPath $path)) { $failures.Add("missing role report: $path"); continue }
        $roleReport = Get-Content -LiteralPath $path -Raw -Encoding utf8 | ConvertFrom-Json
        $roleReports += $roleReport
        if ([string]$roleReport.role -ne $role) { $failures.Add("role report mismatch: expected $role") }
        if ([string]::IsNullOrWhiteSpace([string]$roleReport.roleUrl)) { $failures.Add("$role did not record roleUrl") }
        $allRecords += @($roleReport.agentRecords)
    }

    $transportRecords = @($roleReports | Where-Object { $_.role -eq 'transport' } | ForEach-Object { $_.agentRecords })
    $westRecords = @($roleReports | Where-Object { $_.role -eq 'west' } | ForEach-Object { $_.agentRecords })
    $eastRecords = @($roleReports | Where-Object { $_.role -eq 'east' } | ForEach-Object { $_.agentRecords })
    $waimoRecords = @($roleReports | Where-Object { $_.role -eq 'waimo' } | ForEach-Object { $_.agentRecords })
    if ($TargetScenario -eq 'complaint' -and $TargetCase -eq 'negotiation-retry') {
        $negotiationRecords = @($transportRecords | Where-Object { $_.skill -eq 'Information Negotiation' })
        if ($negotiationRecords.Count -ne $RetryTimes -or @($negotiationRecords | Where-Object { $_.status -eq 'failed' -and $_.errorCode -eq 'negotiation.missing_info' }).Count -ne $RetryTimes) {
            $failures.Add("expected $RetryTimes failed information negotiation requests, got $($negotiationRecords.Count)")
        }
    } elseif ($TargetScenario -eq 'complaint' -and $TargetCase -in @('negotiation-loop', 'negotiation-path')) {
        # negotiation-loop / negotiation-path: every attempt completes, but without the cvlan/subinterface fields West needs.
        $negotiationRecords = @($transportRecords | Where-Object { $_.skill -eq 'Information Negotiation' })
        if ($negotiationRecords.Count -ne $RetryTimes -or @($negotiationRecords | Where-Object { $_.status -eq 'completed' }).Count -ne $RetryTimes) {
            $failures.Add("expected $RetryTimes completed information negotiation requests, got $($negotiationRecords.Count)")
        }
        if ($TargetCase -eq 'negotiation-path') {
            # negotiation-path: West also queries East once after every rejected round (repeated path A,B x N).
            $eastQueries = @($eastRecords | Where-Object { $_.skill -eq 'Port Information Query' -and $_.status -eq 'completed' })
            if ($eastQueries.Count -ne $RetryTimes) { $failures.Add("expected $RetryTimes East port information queries, got $($eastQueries.Count)") }
        }
    } elseif ($TargetScenario -eq 'complaint' -and (@($transportRecords | Where-Object { $_.skill -eq 'Information Negotiation' -and $_.status -eq 'completed' }).Count -ne 1 -or $transportRecords.Count -ne 1)) {
        $failures.Add('Transport did not receive exactly one information negotiation request')
    }

    if ($TargetScenario -ne 'complaint') {
        if (-not $report.success) { $failures.Add('scenario did not complete') }
        if ($TargetScenario -in @('mobile-fault', 'broadband-assurance') -and $history.Count -ne 5) { $failures.Add("expected 5 tasks, got $($history.Count)") }
        if ($TargetScenario -like 'ig*') {
            $tasks = @((Get-Content -Raw -Encoding utf8 (Join-Path $demoRoot "src/main/resources/scenario/$TargetScenario.json") | ConvertFrom-Json).steps | ForEach-Object { $_.subtasks })
            if ($history.Count -ne $tasks.Count) { $failures.Add('task count mismatch') }
            foreach ($task in $tasks) {
                if (@($history | Where-Object { $_.agent -eq $task.agent -and $_.task -eq $task.description -and $_.status -eq 'success' }).Count -lt 1) {
                    $failures.Add("missing completed task: $($task.agent) / $($task.description)")
                }
            }
        }
        if ($TargetScenario -in @('mobile-fault', 'broadband-assurance') -and @($allRecords | Where-Object { $_.kind -eq 'workflow-task' -and $_.status -eq 'completed' }).Count -lt 2) { $failures.Add('expected completed HTTP agent records') }
    } elseif ($TargetCase -in @('success', 'token-spike', 'duration-slow')) {
        # token-spike / duration-slow are resource-anomaly samples: the workflow flow
        # itself matches the success case (only token volume / timeline differ).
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
        if (@($westRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'completed' }).Count -ne 1) { $failures.Add('West OMC diagnosis record is missing') }
        if (@($eastRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'completed' }).Count -ne 1) { $failures.Add('East OMC diagnosis record is missing') }
        foreach ($step in @('授权校验', '动网操作授权', '抢通执行')) {
            if (@($westRecords | Where-Object { $_.step -eq $step -and $_.status -eq 'completed' }).Count -ne 1) { $failures.Add("Selected OMC step did not complete: $step") }
        }
    } elseif ($TargetCase -eq 'authorization-denied') {
        if ($report.success) { $failures.Add('authorization-denied case unexpectedly succeeded') }
        if ($history.Count -ne 5) { $failures.Add("expected 5 history entries, got $($history.Count)") }
        if (-not ($history.step -contains '投诉诊断处置')) { $failures.Add('failed dispatch step is missing') }
        if ($history.step -contains '投诉报结' -or $history.step -contains '人工修复') { $failures.Add('downstream steps ran after authorization denial') }
        if (@($westRecords | Where-Object { $_.step -eq '动网操作授权' -and $_.status -eq 'failed' -and $_.errorCode -eq 'authorization.denied' }).Count -ne 1) { $failures.Add('Selected OMC authorization denial record is missing') }
    } elseif ($TargetCase -in @('negotiation-retry', 'negotiation-loop', 'negotiation-path')) {
        if ($report.success) { $failures.Add("$TargetCase case unexpectedly succeeded") }
        if ($history.Count -ne 5) { $failures.Add("expected 5 history entries, got $($history.Count)") }
        if (-not ($history.step -contains '投诉诊断处置')) { $failures.Add('failed dispatch step is missing') }
        if ($history.step -contains '投诉报结' -or $history.step -contains '人工修复') { $failures.Add('downstream steps ran after negotiation retries failed') }
        if (@($westRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'failed' -and $_.errorCode -eq 'negotiation.failed' }).Count -ne 1) { $failures.Add('West negotiation failure record is missing') }
        if (@($westRecords | Where-Object { $_.step -eq '授权校验' -or $_.step -eq '抢通执行' }).Count -gt 0) { $failures.Add('Authorization or repair ran after negotiation failed') }
    } else {
        if ($report.success -or $history.Count -ne 5 -or $history.step -contains '投诉报结') { $failures.Add('diagnosis-failed workflow state invalid') }
        if (@($westRecords | Where-Object { $_.step -eq '双侧根因定位' -and $_.status -eq 'failed' -and $_.errorCode -eq 'diagnosis.unavailable' }).Count -ne 1) { $failures.Add('West diagnosis failure record missing') }
        if (@($westRecords | Where-Object { $_.step -eq '授权校验' -or $_.step -eq '抢通执行' }).Count -gt 0) { $failures.Add('Authorization or repair ran after diagnosis failed') }
    }

    [ordered]@{
        runId = $TargetRunId; case = $TargetCase; success = [bool]$report.success
        historyCount = $history.Count; roleCount = $roleReports.Count
        recordCount = $allRecords.Count; failureCount = $failures.Count; report = $reportPath
    } | ConvertTo-Json
    if ($failures.Count -gt 0) {
        $failures | ForEach-Object { Write-Error $_ }
        exit 1
    }
}

function Invoke-FourJvmOnce([string]$TargetScenario, [string]$TargetCase, [string]$TargetRunId, [bool]$TelemetryEnabled, [string]$Endpoint, [string]$Protocol) {
    $started = $false
    $reportPath = Join-Path $artifactRoot "$TargetRunId.json"
    try {
        Start-DemoRoles $TargetScenario $TargetCase $TargetRunId $TelemetryEnabled $Endpoint $Protocol | Out-Host
        $started = $true
        $deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
        do {
            if (Test-Path -LiteralPath $reportPath) { break }
            Start-Sleep -Milliseconds 500
        } while ([DateTimeOffset]::UtcNow -lt $deadline)
        if (-not (Test-Path -LiteralPath $reportPath)) { throw "Workflow report was not produced before timeout: $reportPath" }
    } finally {
        if ($started) {
            Stop-DemoRoles $TargetRunId | Out-Host
        }
    }
    Test-MultiprocessReport $TargetScenario $TargetCase $TargetRunId
}

function Invoke-TelemetryOnce([string]$TargetScenario, [string]$TargetCase, [string]$TargetRunId) {
    if ($TargetRunId -notmatch '^[a-zA-Z0-9._-]+$') { throw 'RunId must contain only letters, digits, dot, underscore or hyphen' }
    & python -c 'import grpc, opentelemetry.proto' 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Install dependencies with: python -m pip install -r scripts/requirements-simulated.txt' }
    if (Test-Path -LiteralPath (Join-Path $artifactRoot "$TargetRunId.json")) { throw "RunId already exists: $TargetRunId" }
    $proxyId = [guid]::NewGuid().ToString()
    $dir = Join-Path $demoRoot "target\telemetry-$proxyId"
    New-Item -ItemType Directory -Force $dir | Out-Null
    $port = Join-Path $dir 'port'
    $finish = Join-Path $dir 'finish'
    $result = Join-Path $dir 'result'
    # simulated timeline: normal runs 1800s (+/-15% variation, max ~2070s);
    # duration-slow case stretches to 3600s so the run exceeds the 24h baseline tail (p95 detector).
    $duration = if ($TargetScenario -eq 'mobile-fault') { 7200 } elseif ($TargetCase -eq 'duration-slow') { 3600 } else { 1800 }
    $python = (Get-Command python -CommandType Application).Source | Select-Object -First 1
    $proxyArgs = @((Join-Path $PSScriptRoot 'simulated_telemetry.py'), '--port-file', $port, '--finish-file', $finish, '--result-file', $result, '--target', $OtelEndpoint, '--run-id', $TargetRunId, '--duration', "$duration") | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }
    if (-not $Simulated) { $proxyArgs += @('--live', $OtelProtocol) }
    $proxy = Start-Process -FilePath $python -ArgumentList $proxyArgs -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dir 'stdout.log') -RedirectStandardError (Join-Path $dir 'stderr.log')
    $detached = $false
    $oldScale = $env:DEMO_DURATION_SCALE
    $oldLlm = $env:DEMO_LLM_DELAY_MS
    $oldHistogram = $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION
    try {
        $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
        while (-not (Test-Path $port) -and -not $proxy.HasExited -and [DateTimeOffset]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100; $proxy.Refresh() }
        if (-not (Test-Path $port)) { throw "Telemetry proxy failed to start; see $dir\stderr.log" }
        if ($Simulated) {
            $env:DEMO_DURATION_SCALE = '0'
            $env:DEMO_LLM_DELAY_MS = '0'
            $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION = 'base2_exponential_bucket_histogram'
        }
        $captureEndpoint = 'http://127.0.0.1:' + (Get-Content $port -Raw).Trim()
        if ($Command -eq 'start-roles') {
            Start-DemoRoles $TargetScenario $TargetCase $TargetRunId $true $captureEndpoint 'http/protobuf' $proxyId
            $detached = $true
            return
        }
        Invoke-FourJvmOnce $TargetScenario $TargetCase $TargetRunId $true $captureEndpoint 'http/protobuf'
        $reportPath = Join-Path $artifactRoot "$TargetRunId.json"
        $report = Get-Content -LiteralPath $reportPath -Raw -Encoding utf8 | ConvertFrom-Json
        if (-not $report.otelFlush) { throw 'Workflow telemetry flush failed' }
        foreach ($role in @('west', 'east', 'transport', 'waimo')) {
            $roleReport = Get-Content -LiteralPath (Join-Path $artifactRoot "$TargetRunId.$role.json") -Raw -Encoding utf8 | ConvertFrom-Json
            if (-not $roleReport.otelFlush) { throw "Telemetry flush failed for $role" }
        }
        New-Item -ItemType File -Path $finish | Out-Null
        if (-not $proxy.WaitForExit(120000)) { throw "Telemetry export timed out; see $dir\stderr.log" }
        if ($proxy.ExitCode -ne 0 -or -not (Test-Path $result)) { throw "Telemetry export failed; see $dir\stderr.log" }
        if (-not $Simulated) { return }
        $resultData = Get-Content -LiteralPath $result -Raw -Encoding utf8 | ConvertFrom-Json
        Set-JsonProperty $report 'metricInstances' $resultData.metricInstances
        Set-JsonProperty $report 'simulatedDurationSeconds' $resultData.simulatedDurationSeconds
        Set-JsonProperty $report 'durationVariation' $resultData.durationVariation
        Set-JsonProperty $report 'durationSeed' $resultData.durationSeed
        Set-JsonProperty $report 'failureProgress' $resultData.failureProgress
        Save-Report $report $reportPath
        Get-Content $result -Encoding utf8
    } finally {
        if (-not $detached -and -not $proxy.HasExited) { Stop-Process -Id $proxy.Id -Force }
        if ($null -eq $oldScale) { Remove-Item Env:DEMO_DURATION_SCALE -ErrorAction SilentlyContinue } else { $env:DEMO_DURATION_SCALE = $oldScale }
        if ($null -eq $oldLlm) { Remove-Item Env:DEMO_LLM_DELAY_MS -ErrorAction SilentlyContinue } else { $env:DEMO_LLM_DELAY_MS = $oldLlm }
        if ($null -eq $oldHistogram) { Remove-Item Env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION -ErrorAction SilentlyContinue } else { $env:OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION = $oldHistogram }
    }
}

switch ($Command) {
    'storage' { Invoke-StorageCommand $Action }
    'start-roles' {
        $id = if ($RunId) { $RunId } else { "four-jvm-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" }
        if ($EnableTelemetry) {
            if ($Simulated) { throw 'Use run -Simulated for simulated telemetry' }
            Invoke-TelemetryOnce $Scenario $Case $id
        } else {
            Start-DemoRoles $Scenario $Case $id $false $OtelEndpoint $OtelProtocol
        }
    }
    'stop-roles' {
        if (-not $RunId) { throw 'stop-roles requires -RunId' }
        Stop-DemoRoles $RunId
    }
    'verify' {
        if (-not $RunId) { throw 'verify requires -RunId' }
        Test-MultiprocessReport $Scenario $Case $RunId
    }
    'run' {
        if ($Scenario -eq 'all') {
            $prefix = if ($RunId) { $RunId } else { "scenarios-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" }
            foreach ($item in $allScenarios) {
                if ($Simulated -or $EnableTelemetry) {
                    Invoke-TelemetryOnce $item 'success' "$prefix-$item"
                } else {
                    Invoke-FourJvmOnce $item 'success' "$prefix-$item" ([bool]$EnableTelemetry) $OtelEndpoint $OtelProtocol
                }
            }
        } else {
            $id = if ($RunId) { $RunId } elseif ($Simulated) { "simulated-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" } else { "four-jvm-$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())" }
            if ($Simulated -or $EnableTelemetry) {
                Invoke-TelemetryOnce $Scenario $Case $id
            } else {
                Invoke-FourJvmOnce $Scenario $Case $id ([bool]$EnableTelemetry) $OtelEndpoint $OtelProtocol
            }
        }
    }
}
