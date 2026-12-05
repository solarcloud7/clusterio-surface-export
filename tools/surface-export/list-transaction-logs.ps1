#!/usr/bin/env pwsh
# requires: Docker and the surface-export-controller container holding the transaction-log store named in
#           tools/shared/cluster-paths.json
# produces: one line per stored transfer with start time, platform, source and destination, status, duration and transfer
#           id, followed by its stored error, under a banner naming how many it lists (every stored entry); exit 0 for
#           a readable store that is a JSON array (an empty file counts as an empty one) and for a running controller
#           whose store file does not exist, reported in its own words; exit 1 when docker cannot reach the controller
#           or read the file, or the file is not strictly valid JSON with an array at the top level (truncated, an
#           object, null)
# does not: limit how many stored transfers it prints, or change the store

$ErrorActionPreference = "Stop"

Write-Host "`n=== Available Transaction Logs ===" -ForegroundColor Cyan

. "$PSScriptRoot\..\shared\cluster-utils.ps1"

try {
    $store = Get-TransactionLogStore

    if (-not $store.FilePresent) {
        Write-Host "No transaction logs yet: the store file does not exist at $($store.Path) in $($store.Container); the controller creates it when it records its first transfer." -ForegroundColor Yellow
        exit 0
    }

    $logs = @($store.Logs)
    if ($logs.Count -eq 0) {
        Write-Host "No transaction logs: the store file $($store.Path) holds 0 stored transfers." -ForegroundColor Yellow
        exit 0
    }

    $count = $logs.Count
    Write-Host "Showing all $count stored transfer$(if ($count -ne 1) { 's' }):`n" -ForegroundColor Green

    $logs | ForEach-Object {
        $info = $_.transferInfo
        $timestamp = [DateTimeOffset]::FromUnixTimeMilliseconds($info.startedAt).LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss")
        
        $duration = if ($info.completedAt) {
            [Math]::Round(($info.completedAt - $info.startedAt) / 1000, 1)
        } elseif ($info.failedAt) {
            [Math]::Round(($info.failedAt - $info.startedAt) / 1000, 1)
        } else {
            "N/A"
        }
        
        $statusColor = switch ($info.status) {
            "completed" { "Green" }
            "failed" { "Red" }
            default { "Yellow" }
        }
        
        $statusIcon = switch ($info.status) {
            "completed" { "`u{2705}" }
            "failed" { "`u{274C}" }
            default { "`u{23F3}" }
        }
        
        Write-Host "$statusIcon " -NoNewline -ForegroundColor $statusColor
        Write-Host "$timestamp " -NoNewline -ForegroundColor White
        Write-Host "| " -NoNewline -ForegroundColor DarkGray
        Write-Host "$($info.platformName) " -NoNewline -ForegroundColor Cyan
        
        $srcLabel = if ($info.PSObject.Properties['sourceInstanceName'] -and $info.sourceInstanceName) { $info.sourceInstanceName } else { $info.sourceInstanceId }
        $dstLabel = if ($info.PSObject.Properties['targetInstanceName'] -and $info.targetInstanceName) { $info.targetInstanceName } else { $info.targetInstanceId }
        Write-Host "($srcLabel → $dstLabel) " -NoNewline -ForegroundColor White
        Write-Host "| " -NoNewline -ForegroundColor DarkGray
        Write-Host "$($info.status) " -NoNewline -ForegroundColor $statusColor
        Write-Host "| " -NoNewline -ForegroundColor DarkGray
        Write-Host "${duration}s " -NoNewline -ForegroundColor White
        Write-Host "| " -NoNewline -ForegroundColor DarkGray
        Write-Host "$($_.transferId)" -ForegroundColor DarkGray
        
        if ($info.PSObject.Properties['error'] -and $info.error) {
            Write-Host "    Error: $($info.error)" -ForegroundColor Red
        }
    }

    Write-Host "`nTo view details: " -NoNewline -ForegroundColor Yellow
    Write-Host ".\tools\surface-export\get-transaction-log.ps1 -TransferId <transfer_id>" -ForegroundColor White
    Write-Host "Latest transfer:  " -NoNewline -ForegroundColor Yellow
    Write-Host ".\tools\surface-export\get-transaction-log.ps1`n" -ForegroundColor White

} catch {
    Write-Host "Error: $_" -ForegroundColor Red
    exit 1
}
