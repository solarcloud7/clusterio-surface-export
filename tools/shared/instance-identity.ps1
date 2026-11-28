# requires: clusterioctl `instance list --output json` and `host list --output json` (Clusterio 2.1 or newer);
#           for data directories, the output of $InstanceDirsScript run in the instance's host container;
#           Get-ControllerInstanceList also needs Docker and the controller container
# produces: parsed instance rows whose Host is the host number N of the host named clusterio-host-N, whatever
#           id the controller gave it (HostId carries that id); the instance assigned to a host number (when a
#           host carries several, the one named like its seed directory); the host data directory whose
#           instance.json carries a given instance id; and ConvertFrom-CtlTable, the rows of a clusterioctl
#           table keyed by the header row that carries the named columns (no rows for blank output, which is
#           what an empty list prints; an error for other output without that row, or no rows with -AllowMissing). Get-ControllerInstanceList reads the instance list on every call and the
#           host list once per controller and config in this PowerShell process; it reads the host list again
#           when an instance is assigned to a host id the kept list does not name, and after
#           Clear-ControllerHostCache
# does not: rename or assign instances, guess between several instances none of which carries the seed name,
#           guess between two hosts of one name, treat data directory names as live identity, keep the instance
#           list or anything on disk, or notice within one process that a host already listed was renamed or
#           deleted or that a second host took its name (clear the kept list after recreating hosts)

$script:InstanceIdentityRoot = (Resolve-Path "$PSScriptRoot/../..").Path
$script:ControllerHostLists = @{}
$script:InstanceDirsScript = 'for f in /clusterio/data/instances/*/instance.json; do [ -f "$f" ] && printf ''%s\t'' "$f" && tr -d ''\n\r'' < "$f" && echo; done'

function ConvertFrom-CtlJson {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]]$Raw,
        [Parameter(Mandatory)][string]$What
    )
    $text = ($Raw -join "`n").Trim()
    $line = @($text -split "\r?\n" | ForEach-Object { $_.Trim() } | Where-Object { $_.StartsWith('[') }) | Select-Object -Last 1
    $parsed = $null
    if ($line) {
        try { $parsed = ConvertFrom-Json -InputObject $line -NoEnumerate -ErrorAction Stop } catch { $parsed = $null }
    }
    if ($parsed -isnot [array]) {
        throw "clusterioctl $What --output json returned no JSON array; raw output: $(if ($text) { $text.Substring(0, [Math]::Min(500, $text.Length)) } else { '(empty)' })"
    }
    return , $parsed
}

function ConvertFrom-CtlTable {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]]$Raw,
        [Parameter(Mandatory)][string[]]$Columns,
        [Parameter(Mandatory)][string]$What,
        [switch]$AllowMissing
    )
    $text = ($Raw -join "`n").Trim()
    $lines = @($text -split "\r?\n" | Where-Object { $_.Contains('|') })
    $header = @()
    for ($at = 0; $at -lt $lines.Count; $at++) {
        $header = @($lines[$at] -split '\|' | ForEach-Object { $_.Trim() })
        if (-not @($Columns | Where-Object { $header -cnotcontains $_ }).Count) { break }
    }
    if ($at -ge $lines.Count) {
        if ($AllowMissing -or -not $text) { return @() }
        throw "clusterioctl $What has no $($Columns -join '/') header row; raw output: $(if ($text) { $text.Substring(0, [Math]::Min(500, $text.Length)) } else { '(empty)' })"
    }
    $rows = @()
    foreach ($line in @($lines | Select-Object -Skip ($at + 1))) {
        if ($line -match '^[-+\s|]+$') { continue }
        $cells = @($line -split '\|' | ForEach-Object { $_.Trim() })
        $row = [ordered]@{}
        for ($i = 0; $i -lt $header.Count; $i++) {
            if ($header[$i]) { $row[$header[$i]] = if ($i -lt $cells.Count) { $cells[$i] } else { '' } }
        }
        $rows += [pscustomobject]$row
    }
    return $rows
}

function ConvertFrom-InstanceList {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]]$Raw,
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]]$HostsRaw
    )

    $numbers = @{}
    $ids = @{}
    foreach ($clusterHost in (ConvertFrom-CtlJson -Raw $HostsRaw -What 'host list')) {
        if ($clusterHost.isDeleted -or "$($clusterHost.name)" -notmatch '^clusterio-host-(\d+)$') { continue }
        $number = [string][int]$Matches[1]
        if ($ids.ContainsKey($number)) {
            throw "Two hosts are named $($clusterHost.name) (ids $($ids[$number]) and $($clusterHost.id)); host $number is ambiguous."
        }
        $ids[$number] = $clusterHost.id
        $numbers["$($clusterHost.id)"] = $number
    }
    $instances = @()
    foreach ($row in (ConvertFrom-CtlJson -Raw $Raw -What 'instance list')) {
        if ("$($row.id)" -notmatch '^\d+$') { throw "clusterioctl instance list row '$($row.name)' has no integer id ('$($row.id)')." }
        $hostId = if ($null -eq $row.assignedHost) { '' } else { "$($row.assignedHost)" }
        $instances += [PSCustomObject]@{
            Name     = "$($row.name)"
            Id       = "$($row.id)"
            Host     = if ($hostId -and $numbers.ContainsKey($hostId)) { $numbers[$hostId] } else { '' }
            HostId   = $hostId
            GamePort = if ($null -eq $row.gamePort) { '' } else { "$($row.gamePort)" }
            Status   = "$($row.status)"
        }
    }
    return $instances
}

function Get-ControllerInstanceList {
    param(
        [string]$Controller = 'surface-export-controller',
        [string]$Config = '/clusterio/tokens/config-control.json',
        [int]$TimeoutSec = 60
    )
    $read = {
        param([string]$What)
        $raw = docker exec $Controller timeout $TimeoutSec npx clusterioctl --log-level error --config $Config $What list --output json 2>&1
        if ($LASTEXITCODE -ne 0) { throw "clusterioctl $What list failed (exit $LASTEXITCODE): $(($raw | Out-String).Trim())" }
        return @($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" })
    }
    $key = "$Controller|$Config"
    $instances = @(& $read 'instance')
    $kept = $script:ControllerHostLists.ContainsKey($key)
    $hosts = @(if ($kept) { $script:ControllerHostLists[$key] } else { & $read 'host' })
    $rows = @(ConvertFrom-InstanceList -Raw $instances -HostsRaw $hosts)
    if ($kept -and @($rows | Where-Object { $_.HostId -and -not $_.Host }).Count) {
        $hosts = @(& $read 'host')
        $rows = @(ConvertFrom-InstanceList -Raw $instances -HostsRaw $hosts)
    }
    $script:ControllerHostLists[$key] = $hosts
    return $rows
}

function Clear-ControllerHostCache {
    $script:ControllerHostLists = @{}
}

function Get-SeedInstanceName {
    param(
        [Parameter(Mandatory)][string]$HostNumber,
        [string]$Root = $script:InstanceIdentityRoot
    )
    $hostsDir = Join-Path $Root 'docker/seed-data/hosts'
    if (-not (Test-Path $hostsDir)) { return $null }
    $names = @(Get-ChildItem $hostsDir -Directory |
        Where-Object { $_.Name -match '(\d+)$' -and [int]$Matches[1] -eq [int]$HostNumber } |
        ForEach-Object { Get-ChildItem $_.FullName -Directory } | ForEach-Object { $_.Name })
    if ($names.Count -eq 1) { return $names[0] }
    return $null
}

function Select-InstanceForHost {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Instances,
        [Parameter(Mandatory)][string]$HostNumber,
        [string]$SeedName
    )
    $match = @($Instances | Where-Object { $_.Host -eq $HostNumber })
    if ($match.Count -gt 1 -and $SeedName) {
        $seeded = @($match | Where-Object { $_.Name -ceq $SeedName })
        if ($seeded.Count -eq 1) { return $seeded[0] }
    }
    if ($match.Count -ne 1) {
        $known = ($Instances | ForEach-Object { "$($_.Name) (id $($_.Id), host $($_.Host))" }) -join ', '
        $seedNote = if ($match.Count -gt 1) { ", none uniquely named like its seed ($(if ($SeedName) { $SeedName } else { 'no seed name' }))" } else { '' }
        throw "Host $HostNumber has $($match.Count) assigned instance(s)$seedNote; expected exactly one. Instances: $(if ($known) { $known } else { 'none' })."
    }
    return $match[0]
}

function Select-InstanceDataDir {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]]$Raw,
        [Parameter(Mandatory)][string]$InstanceId,
        [Parameter(Mandatory)][string]$Container
    )
    $dirs = @($Raw | Where-Object { $_.Contains("`t") } | ForEach-Object {
        $file, $json = $_ -split "`t", 2
        [pscustomobject]@{ Dir = $file -replace '/instance\.json$', ''; Id = [string](($json | ConvertFrom-Json).'instance.id') }
    })
    $match = @($dirs | Where-Object { $_.Id -eq $InstanceId })
    if ($match.Count -ne 1) {
        throw "$Container has $($match.Count) instance directories for instance $InstanceId (found: $(($dirs | ForEach-Object { "$($_.Dir)=$($_.Id)" }) -join ', '))."
    }
    return $match[0].Dir
}
