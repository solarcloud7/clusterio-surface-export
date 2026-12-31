#Requires -Version 7.3

$script:ControlConfig = "/clusterio/tokens/config-control.json"
$script:RepoRoot = (Resolve-Path "$PSScriptRoot/../..").Path

. "$PSScriptRoot/instance-identity.ps1"

function Get-InstanceList {
    return Get-ControllerInstanceList -Config $script:ControlConfig
}

function Get-InstanceDataDir {
    param(
        [Parameter(Mandatory)][string]$InstanceId,
        [Parameter(Mandatory)][string]$HostNumber
    )
    $container = "surface-export-host-$HostNumber"
    $raw = docker exec $container sh -c $script:InstanceDirsScript 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Listing instance directories on $container failed (exit $LASTEXITCODE): $(($raw | Out-String).Trim())" }
    return Select-InstanceDataDir -Raw @($raw | ForEach-Object { "$_" }) -InstanceId $InstanceId -Container $container
}

$script:FactorioPidsScript = 'for p in /proc/[0-9]*; do tr ''\0'' ''\n'' < "$p/cmdline" 2>/dev/null | grep -Fqx -- "$1/config.ini" && echo "${p#/proc/}"; done; true'
$script:RconStartLineScript = 'grep -F "Starting RCON interface" "$1/factorio-current.log" 2>/dev/null | tail -n 1; true'

function Get-InstanceStartDiagnosis {
    param(
        [Parameter(Mandatory)][string]$InstanceId,
        [Parameter(Mandatory)][string]$HostNumber,
        [string]$DataDir
    )
    $container = "surface-export-host-$HostNumber"
    try {
        $row = @(Get-InstanceList | Where-Object { $_.Id -eq $InstanceId })
        $status = if ($row.Count) { $row[0].Status } else { "not listed" }
    } catch { $status = "unreadable ($($_.Exception.Message))" }
    if (-not $DataDir) {
        try { $DataDir = Get-InstanceDataDir -InstanceId $InstanceId -HostNumber $HostNumber }
        catch { return [pscustomobject]@{ Status = $status; PidsReadable = $false; FactorioPids = @(); RconLine = ""; RconTimestampInvalid = $false
            Text = "status '$status'; data directory unknown ($($_.Exception.Message))" } }
    }
    $pidOut = docker exec $container sh -c $script:FactorioPidsScript sh $DataDir 2>&1
    $pidsReadable = $LASTEXITCODE -eq 0
    $pids = @($pidOut | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^\d+$' })
    $rconOut = docker exec $container sh -c $script:RconStartLineScript sh $DataDir 2>&1
    $rconLine = if ($LASTEXITCODE -eq 0) { (@($rconOut | ForEach-Object { "$_" }) -join "`n").TrimEnd() } else { "" }
    $invalid = [bool]$rconLine -and $rconLine -notmatch '^ {0,3}\d+\.\d+ '
    $processText = if (-not $pidsReadable) { "Factorio processes unreadable on $container ($(($pidOut | Out-String).Trim()))" }
        elseif ($pids.Count) { "Factorio running on $container as PID $($pids -join ', ')" }
        else { "no Factorio process for $DataDir on $container" }
    $rconText = if ($invalid) { "factorio-current.log started RCON with a non-seconds timestamp, so Clusterio never saw RCON ready: '$rconLine'" }
        elseif ($rconLine) { "factorio-current.log started RCON: '$rconLine'" }
        else { "factorio-current.log has no 'Starting RCON interface' line" }
    return [pscustomobject]@{
        Status               = $status
        PidsReadable         = $pidsReadable
        FactorioPids         = $pids
        RconLine             = $rconLine
        RconTimestampInvalid = $invalid
        Text                 = "status '$status'; $processText; $rconText"
    }
}

function Stop-InstanceWithDeadline {
    param(
        [Parameter(Mandatory)][string]$InstanceId,
        [Parameter(Mandatory)][string]$HostNumber,
        [Parameter(Mandatory)][string]$DataDir,
        [ValidateRange(1, 3600)][int]$TimeoutSec = 420
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $out = docker exec surface-export-controller timeout -k 10 $TimeoutSec npx clusterioctl --config $script:ControlConfig --log-level error instance stop $InstanceId 2>&1
    $stopText = "exit $LASTEXITCODE$(if ("$out".Trim()) { ": $(($out | Out-String).Trim())" })"
    while ($true) {
        $diagnosis = Get-InstanceStartDiagnosis -InstanceId $InstanceId -HostNumber $HostNumber -DataDir $DataDir
        if ($diagnosis.Status -eq 'stopped' -and $diagnosis.PidsReadable -and -not @($diagnosis.FactorioPids).Count) { return $diagnosis }
        if ((Get-Date) -ge $deadline) {
            throw "Instance $InstanceId did not stop within ${TimeoutSec}s (clusterioctl instance stop $stopText): $($diagnosis.Text). Nothing was deleted."
        }
        Start-Sleep -Seconds 3
    }
}

function Stop-HostInstances {
    param(
        [Parameter(Mandatory)][string[]]$HostNumber,
        [ValidateRange(1, 3600)][int]$TimeoutSec = 420
    )
    foreach ($instance in @(Get-InstanceList | Where-Object { $_.Host -in $HostNumber -and $_.Status -notin 'stopped', 'unknown', 'unassigned' })) {
        Write-Host "Stopping $($instance.Name) (status $($instance.Status)) so its host saves it before the container restarts..." -ForegroundColor Yellow
        $dataDir = Get-InstanceDataDir -InstanceId $instance.Id -HostNumber $instance.Host
        Stop-InstanceWithDeadline -InstanceId $instance.Id -HostNumber $instance.Host -DataDir $dataDir -TimeoutSec $TimeoutSec | Out-Null
    }
}

function Test-LinkedWorktree {
    param([Parameter(Mandatory)][string]$Root)
    $dirs = @(git -C $Root rev-parse --path-format=absolute --git-dir --git-common-dir)
    if ($LASTEXITCODE -ne 0 -or $dirs.Count -ne 2) {
        throw "Cannot tell whether $Root is the main checkout (git exit $LASTEXITCODE)."
    }
    return [IO.Path]::GetFullPath($dirs[0]) -ne [IO.Path]::GetFullPath($dirs[1])
}

function Get-BuildDependencyVolume {
    param([Parameter(Mandatory)][string]$Root)
    if (-not (Test-LinkedWorktree -Root $Root)) { return 'se_plugin_build_nm' }
    $key = [Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Root).TrimEnd('\', '/').ToLowerInvariant())
    return 'se_plugin_build_nm_' + [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($key)).Substring(0, 12).ToLowerInvariant()
}

function Assert-DevelopmentClusterCheckout {
    param([string]$Root = $script:RepoRoot)
    $here = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $rows = @(docker ps -a --format '{{.Names}}|{{.Label "com.docker.compose.project.working_dir"}}')
    if ($LASTEXITCODE -ne 0) {
        throw "docker ps failed (exit $LASTEXITCODE); cannot tell which checkout runs the development cluster. Nothing was changed."
    }
    $cluster = @($rows | ForEach-Object { $name, $dir = "$_" -split '\|', 2; [pscustomobject]@{ Name = $name; Dir = $dir } } |
        Where-Object Name -in 'surface-export-controller', 'surface-export-host-1', 'surface-export-host-2')
    foreach ($container in $cluster) {
        if (-not $container.Dir) {
            throw "$($container.Name) was not started by docker compose, so the checkout it mounts is unknown. Nothing was changed."
        }
        $source = [IO.Path]::GetFullPath($container.Dir).TrimEnd('\', '/')
        if (-not [string]::Equals($source, $here, $(if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }))) {
            throw ("The development cluster ($($container.Name)) runs from $source, not from this checkout ($here). " +
                "Deploy and restart from $source; build-plugin.ps1 -OutputDirectory builds in isolation. Nothing was changed.")
        }
    }
    if (-not $cluster.Count -and (Test-LinkedWorktree -Root $here)) {
        throw "No development cluster exists and $here is a linked worktree. Start the cluster from the main checkout. Nothing was changed."
    }
}
