# requires: clusterioctl `instance list --output json` and `host list --output json` (Clusterio 2.1 or newer);
#           for data directories, the output of $InstanceDirsScript run in the instance's host container;
#           Get-ControllerInstanceList also needs Docker and the controller container
# produces: parsed instance rows whose Host is the host number N of the host named clusterio-host-N, whatever
#           id the controller gave it (HostId carries that id); and the host data directory whose
#           instance.json carries a given instance id. Get-ControllerInstanceList reads the instance list on every
#           call and the host list once per controller and config in this PowerShell process; it reads the host
#           list again when an instance is assigned to a host id the kept list does not name, and after
#           Clear-ControllerHostCache
# does not: rename or assign instances, guess between two hosts of one name, treat data directory names as live
#           identity, keep the instance list or anything on disk, or notice within one process that a host already
#           listed was renamed or deleted or that a second host took its name (clear the kept list after
#           recreating hosts)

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
