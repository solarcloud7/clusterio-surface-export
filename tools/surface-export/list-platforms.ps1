# requires: Docker, the surface-export-controller container, and the instances assigned to hosts 1 and 2 running with the
#           plugin's /list-platforms command
# produces: the /list-platforms RCON reply from host 1, host 2, or both when -Instance is empty
# does not: read hosts other than 1 and 2, parse or filter the reply, or change game state
param(
    [ValidateSet("1","2","")]
    [string]$Instance = ""
)

. "$PSScriptRoot\..\shared\cluster-utils.ps1"

if ($Instance -eq "" -or $Instance -eq "1") {
    $Inst1 = Get-InstanceByHostNumber "1"
    Write-Host "=== Instance 1 ($($Inst1.Name)) ===" -ForegroundColor Cyan
    Send-RCON -InstanceName $Inst1.Id -Command "/list-platforms"
}

if ($Instance -eq "" -or $Instance -eq "2") {
    $Inst2 = Get-InstanceByHostNumber "2"
    Write-Host "=== Instance 2 ($($Inst2.Name)) ===" -ForegroundColor Cyan
    Send-RCON -InstanceName $Inst2.Id -Command "/list-platforms"
}
