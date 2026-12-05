#!/usr/bin/env pwsh
# requires: Docker and the surface-export-controller container holding the transaction-log store named in
#           tools/shared/cluster-paths.json
# produces: one transfer's information and event timeline (metrics, payload, phase timing, import counts and errors) for
#           -TransferId, by default the latest stored transfer; for an unknown id, the stored ids and exit 1; for a
#           readable empty store (an empty file or []), a no-logs message and exit 0; for a running controller whose
#           store file does not exist, exit 0 by default and exit 1 for a named -TransferId, saying the file is absent;
#           exit 1 when docker cannot reach the controller or read the file, or the file is not strictly valid JSON with
#           an array at the top level (truncated, an object, null)
# does not: change the store, or turn the import tick span into elapsed time

param(
    [Parameter(Mandatory=$false)]
    [string]$TransferId = "latest"
)

$ErrorActionPreference = "Stop"

Write-Host "`n=== Transaction Log Viewer ===" -ForegroundColor Cyan
if ($TransferId -eq "latest") {
    Write-Host "Showing: Latest Transfer`n" -ForegroundColor Yellow
} else {
    Write-Host "Transfer ID: $TransferId`n" -ForegroundColor Yellow
}

. "$PSScriptRoot\..\shared\cluster-utils.ps1"

try {
    $store = Get-TransactionLogStore

    if (-not $store.FilePresent) {
        $absent = "the store file does not exist at $($store.Path) in $($store.Container); the controller creates it when it records its first transfer"
        if ($TransferId -ne "latest") {
            Write-Host "Error: Transfer ID not found: $TransferId ($absent)." -ForegroundColor Red
            exit 1
        }
        Write-Host "No transaction logs yet: $absent. Transfer a platform first." -ForegroundColor Yellow
        exit 0
    }

    $allLogs = @($store.Logs)
    if ($allLogs.Count -eq 0) {
        Write-Host "No transaction logs: the store file $($store.Path) holds 0 stored transfers." -ForegroundColor Yellow
        exit 0
    }

    if ($TransferId -eq "latest") {
        if ($allLogs -isnot [System.Array]) {
            $log = $allLogs
        } else {
            $log = $allLogs[-1]
        }
    } else {
        $log = $allLogs | Where-Object { $_.transferId -eq $TransferId } | Select-Object -First 1
        if (-not $log) {
            Write-Host "Error: Transfer ID not found: $TransferId" -ForegroundColor Red
            Write-Host "`nAvailable transfer IDs:" -ForegroundColor Yellow
            $allLogs | ForEach-Object { Write-Host "  $($_.transferId)" -ForegroundColor White }
            exit 1
        }
    }

    $response = @{
        success = $true
        transferId = $log.transferId
        events = $log.events
        transferInfo = $log.transferInfo
    }

    if ($response.transferInfo) {
        $info = $response.transferInfo
        Write-Host "Transfer Information:" -ForegroundColor Green
        Write-Host "  Platform:    $($info.platformName)" -ForegroundColor White
        Write-Host "  Export ID:   $($info.exportId)" -ForegroundColor White
        
        $sourceName = if ($info.PSObject.Properties['sourceInstanceName'] -and $info.sourceInstanceName) { " ($($info.sourceInstanceName))" } else { "" }
        $destName = if ($info.PSObject.Properties['targetInstanceName'] -and $info.targetInstanceName) { " ($($info.targetInstanceName))" } else { "" }
        Write-Host "  Source:      Instance $($info.sourceInstanceId)$sourceName" -ForegroundColor White
        Write-Host "  Destination: Instance $($info.targetInstanceId)$destName" -ForegroundColor White
        Write-Host "  Status:      $($info.status)" -ForegroundColor $(if ($info.status -eq "completed") { "Green" } elseif ($info.status -eq "failed") { "Red" } else { "Yellow" })
        
        if ($info.PSObject.Properties['startedAt'] -and $info.startedAt) {
            $started = [DateTimeOffset]::FromUnixTimeMilliseconds($info.startedAt).LocalDateTime
            Write-Host "  Started:     $started" -ForegroundColor White
        }
        
        if ($info.PSObject.Properties['completedAt'] -and $info.completedAt) {
            $completed = [DateTimeOffset]::FromUnixTimeMilliseconds($info.completedAt).LocalDateTime
            $duration = [Math]::Round(($info.completedAt - $info.startedAt) / 1000, 2)
            Write-Host "  Completed:   $completed ($duration seconds)" -ForegroundColor White
        }
        
        if ($info.PSObject.Properties['failedAt'] -and $info.failedAt) {
            $failed = [DateTimeOffset]::FromUnixTimeMilliseconds($info.failedAt).LocalDateTime
            $duration = [Math]::Round(($info.failedAt - $info.startedAt) / 1000, 2)
            Write-Host "  Failed:      $failed ($duration seconds)" -ForegroundColor White
        }
        
        if ($info.PSObject.Properties['error'] -and $info.error) {
            Write-Host "  Error:       $($info.error)" -ForegroundColor Red
        }
        
        Write-Host ""
    }

    if ($response.events -and $response.events.Count -gt 0) {
        Write-Host "Event Timeline ($($response.events.Count) events):" -ForegroundColor Green
        Write-Host "$("`u{2500}" * 80)" -ForegroundColor DarkGray
        
        foreach ($event in $response.events) {
            $timestamp = [DateTime]::Parse($event.timestamp).ToLocalTime().ToString("HH:mm:ss.fff")
            
            $elapsedStr = ""
            if ($event.PSObject.Properties['elapsedMs'] -and $event.elapsedMs -gt 0) {
                $elapsedStr = "+$($event.elapsedMs)ms"
            }
            
            $color = switch -Wildcard ($event.eventType) {
                "*_created"    { "Cyan" }
                "*_started"    { "Blue" }
                "*_success*"   { "Green" }
                "*_completed"  { "Green" }
                "*_failed"     { "Red" }
                "*_timeout"    { "Red" }
                "*_error"      { "Red" }
                "*_rollback*"  { "Yellow" }
                default        { "White" }
            }
            
            $icon = switch -Wildcard ($event.eventType) {
                "*_created"    { "`u{1F195}" }
                "*_started"    { "`u{25B6}" }
                "*_success*"   { "`u{2713}" }
                "*_completed"  { "`u{2705}" }
                "*_failed"     { "`u{274C}" }
                "*_timeout"    { "`u{23F0}" }
                "*_error"      { "`u{26A0}" }
                "*_rollback*"  { "`u{21A9}" }
                "*_deleted"    { "`u{1F5D1}" }
                "*_received"   { "`u{1F4DD}" }
                "*_cleared"    { "`u{1F4DD}" }
                default        { "`u{1F4DD}" }
            }
            
            Write-Host "[$timestamp] " -NoNewline -ForegroundColor DarkGray
            if ($elapsedStr) {
                Write-Host "$elapsedStr " -NoNewline -ForegroundColor DarkYellow
            }
            Write-Host "$icon " -NoNewline -ForegroundColor $color
            Write-Host "$($event.eventType)" -NoNewline -ForegroundColor $color
            Write-Host " - $($event.message)" -ForegroundColor White
            
            if ($event.PSObject.Properties['metrics'] -and $event.metrics) {
                Write-Host "    Metrics: " -NoNewline -ForegroundColor Cyan
                $metricsStr = @()
                foreach ($prop in $event.metrics.PSObject.Properties) {
                    $metricsStr += "$($prop.Name)=$($prop.Value)"
                }
                Write-Host ($metricsStr -join ", ") -ForegroundColor Cyan
            }
            
            if ($event.PSObject.Properties['payloadMetrics'] -and $event.payloadMetrics) {
                Write-Host "    Payload: " -NoNewline -ForegroundColor Magenta
                $pm = $event.payloadMetrics
                $parts = @()
                if ($pm.PSObject.Properties['isCompressed']) { $parts += "compressed=$($pm.isCompressed)" }
                if ($pm.PSObject.Properties['compressionType']) { $parts += "type=$($pm.compressionType)" }
                if ($pm.PSObject.Properties['payloadSizeKB']) { $parts += "size=$($pm.payloadSizeKB)KB" }
                if ($pm.PSObject.Properties['entityCount']) { $parts += "entities=$($pm.entityCount)" }
                if ($pm.PSObject.Properties['tileCount']) { $parts += "tiles=$($pm.tileCount)" }
                if ($pm.PSObject.Properties['totalItemCount']) { $parts += "items=$($pm.totalItemCount) ($($pm.uniqueItemTypes) types)" }
                if ($pm.PSObject.Properties['totalFluidVolume']) { $parts += "fluids=$($pm.totalFluidVolume) ($($pm.uniqueFluidTypes) types)" }
                Write-Host ($parts -join ", ") -ForegroundColor Magenta
            }
            
            if ($event.PSObject.Properties['phases'] -and $event.phases) {
                Write-Host "    Phase Timing: " -NoNewline -ForegroundColor Green
                $phaseStr = @()
                foreach ($prop in $event.phases.PSObject.Properties) {
                    $phaseStr += "$($prop.Name)=$($prop.Value)"
                }
                Write-Host ($phaseStr -join ", ") -ForegroundColor Green
            }
            
            if ($event.PSObject.Properties['transmissionMs'] -and $event.transmissionMs) {
                Write-Host "    Import request round trip: $($event.transmissionMs)ms" -ForegroundColor Blue
            }
            
            if ($event.PSObject.Properties['validationMs'] -and $event.validationMs) {
                Write-Host "    Validation Duration: $($event.validationMs)ms" -ForegroundColor Blue
            }
            
            if ($event.PSObject.Properties['importMetrics'] -and $event.importMetrics) {
                $im = $event.importMetrics
                Write-Host "    Import tick span: $($im.total_ticks) ticks (scheduling only)" -ForegroundColor Yellow
                Write-Host "    Measured durations, when available, are in summary.timing; legacy *_ms fields are not profiler measurements." -ForegroundColor Yellow

                Write-Host "    Import Counts:" -ForegroundColor Cyan
                $counts = @()
                if ($im.tiles_placed) { $counts += "tiles=$($im.tiles_placed)" }
                if ($im.entities_created) { $counts += "entities=$($im.entities_created)" }
                if ($im.entities_failed) { $counts += "failed=$($im.entities_failed)" }
                if ($im.fluids_restored) { $counts += "fluids=$($im.fluids_restored)" }
                if ($im.belt_items_restored) { $counts += "beltItems=$($im.belt_items_restored)" }
                if ($im.circuits_connected) { $counts += "circuits=$($im.circuits_connected)" }
                Write-Host "      $($counts -join ', ')" -ForegroundColor Cyan
                if ($im.total_items -or $im.total_fluids) {
                    Write-Host "      Source totals: items=$($im.total_items), fluids=$($im.total_fluids)" -ForegroundColor Cyan
                }
            }
            
            if ($event.PSObject.Properties['error'] -and $event.error) {
                Write-Host "    Error: $($event.error)" -ForegroundColor Red
            }
            if ($event.PSObject.Properties['validation'] -and $event.validation) {
                $v = $event.validation
                Write-Host "    Validation: " -NoNewline -ForegroundColor Yellow
                Write-Host "items=$($v.itemCountMatch) fluids=$($v.fluidCountMatch) entities=$($v.entityCount) (frozen exact gate)" -ForegroundColor Yellow
                if ($v.PSObject.Properties['fluidReconciliation'] -and $v.fluidReconciliation) {
                    $fr = $v.fluidReconciliation
                    $pct = [Math]::Round($fr.fluidPreservedPct, 1)
                    $pctColor = if ($pct -ge 99.9) { "Green" } elseif ($pct -ge 99) { "Yellow" } else { "Red" }
                    Write-Host "    Fluids: " -NoNewline -ForegroundColor Yellow
                    Write-Host "$pct% preserved" -NoNewline -ForegroundColor $pctColor
                    if ($fr.reconciledLoss -eq 0 -and [Math]::Abs($fr.rawFluidDelta) -gt 1) {
                        Write-Host " (raw delta=$([Math]::Round($fr.rawFluidDelta, 1)), reconciled to zero)" -ForegroundColor Green
                    } elseif ($fr.reconciledLoss -gt 0) {
                        Write-Host " (loss=$([Math]::Round($fr.reconciledLoss, 1)))" -ForegroundColor Yellow
                    } else {
                        Write-Host ""
                    }
                }
                if ($v.PSObject.Properties['mismatchDetails'] -and $v.mismatchDetails) {
                    Write-Host "    Mismatch: $($v.mismatchDetails)" -ForegroundColor Red
                }
            }
        }
        
        Write-Host "$("`u{2500}" * 80)" -ForegroundColor DarkGray
    } else {
        Write-Host "No events found for this transfer." -ForegroundColor Yellow
    }

    if ($log.PSObject.Properties['summary'] -and $log.summary) {
        $s = $log.summary
        Write-Host "`n=== Transfer Summary ===" -ForegroundColor Cyan
        
        $resultColor = if ($s.result -eq "SUCCESS") { "Green" } else { "Red" }
        $resultIcon = if ($s.result -eq "SUCCESS") { "`u{2705}" } else { "`u{274C}" }
        Write-Host "$resultIcon Result: $($s.result)" -ForegroundColor $resultColor
        Write-Host "  Duration: $($s.totalDurationStr) ($($s.totalDurationMs)ms)" -ForegroundColor White
        
        if ($s.PSObject.Properties['phases'] -and $s.phases) {
            Write-Host "`n  Phase Timing:" -ForegroundColor Green
            $phases = $s.phases
            foreach ($prop in $phases.PSObject.Properties) {
                $phaseName = $prop.Name -replace 'Ms$', ''
                $ms = $prop.Value
                $bar = ""
                if ($s.totalDurationMs -gt 0) {
                    $pct = [Math]::Round($ms / $s.totalDurationMs * 100, 1)
                    $barLen = [Math]::Max(1, [Math]::Min(40, [Math]::Round($pct / 100 * 40)))
                    $bar = "`u{2588}" * $barLen
                    Write-Host "    $($phaseName.PadRight(14)) " -NoNewline -ForegroundColor White
                    Write-Host "$bar " -NoNewline -ForegroundColor Cyan
                    Write-Host "${ms}ms ($pct%)" -ForegroundColor DarkGray
                } else {
                    Write-Host "    $($phaseName.PadRight(14)) ${ms}ms" -ForegroundColor White
                }
            }
        }
        
        if ($s.PSObject.Properties['platform'] -and $s.platform) {
            $p = $s.platform
            Write-Host "`n  Platform:" -ForegroundColor Green
            Write-Host "    Name: $($p.name)" -ForegroundColor White
            if ($p.source) {
                $srcLabel = if ($p.source.instanceName) { "$($p.source.instanceName) (#$($p.source.instanceId))" } else { "Instance $($p.source.instanceId)" }
                Write-Host "    Source: $srcLabel" -ForegroundColor White
            }
            if ($p.destination) {
                $dstLabel = if ($p.destination.instanceName) { "$($p.destination.instanceName) (#$($p.destination.instanceId))" } else { "Instance $($p.destination.instanceId)" }
                Write-Host "    Destination: $dstLabel" -ForegroundColor White
            }
        }
        
        if ($s.PSObject.Properties['payload'] -and $s.payload) {
            $pl = $s.payload
            Write-Host "`n  Payload:" -ForegroundColor Green
            if ($pl.payloadSizeKB) { Write-Host "    Size: $($pl.payloadSizeKB) KB (compressed=$($pl.isCompressed), type=$($pl.compressionType))" -ForegroundColor White }
            if ($pl.entityCount) { Write-Host "    Entities: $($pl.entityCount)" -ForegroundColor White }
            if ($pl.tileCount) { Write-Host "    Tiles: $($pl.tileCount)" -ForegroundColor White }
            if ($pl.uniqueItemTypes) { Write-Host "    Items: $($pl.totalItemCount) total ($($pl.uniqueItemTypes) types)" -ForegroundColor White }
            if ($pl.uniqueFluidTypes) { Write-Host "    Fluids: $($pl.totalFluidVolume) total ($($pl.uniqueFluidTypes) types)" -ForegroundColor White }
        }
        
        if ($s.PSObject.Properties['import'] -and $s.import) {
            $im = $s.import
            Write-Host "`n  Import Processing:" -ForegroundColor Green
            Write-Host "    Tick span: $($im.total_ticks) ticks (scheduling only)" -ForegroundColor White
            Write-Host "    Entities: $($im.entities_created) created, $($im.entities_failed) failed" -ForegroundColor White
            Write-Host "    Tiles: $($im.tiles_placed) placed" -ForegroundColor White
            Write-Host "    Belt Items: $($im.belt_items_restored) restored" -ForegroundColor White
            Write-Host "    Fluids: $($im.fluids_restored) restored" -ForegroundColor White
            Write-Host "    Circuits: $($im.circuits_connected) connected" -ForegroundColor White
        }
        
        if ($s.PSObject.Properties['validation'] -and $s.validation) {
            $v = $s.validation
            Write-Host "`n  Validation:" -ForegroundColor Green
            
            Write-Host "    (frozen-world exact gate; post-activation recount is reporting only)" -ForegroundColor DarkGray
            
            $itemIcon = if ($v.itemCountMatch) { "`u{2705}" } else { "`u{274C}" }
            $fluidIcon = if ($v.fluidCountMatch) { "`u{2705}" } else { "`u{274C}" }
            Write-Host "    $itemIcon Items: match=$($v.itemCountMatch)" -ForegroundColor $(if ($v.itemCountMatch) { "Green" } else { "Red" })
            Write-Host "    $fluidIcon Fluids: match=$($v.fluidCountMatch)" -ForegroundColor $(if ($v.fluidCountMatch) { "Green" } else { "Red" })
            Write-Host "    Entities: $($v.entityCount)" -ForegroundColor White
            
            if ($v.PSObject.Properties['totalExpectedItems'] -and $v.PSObject.Properties['totalActualItems']) {
                $itemDelta = $v.totalActualItems - $v.totalExpectedItems
                $itemPct = if ($v.totalExpectedItems -gt 0) { [Math]::Round($v.totalActualItems / $v.totalExpectedItems * 100, 1) } else { 100 }
                $itemDeltaStr = if ($itemDelta -eq 0) { "OK" } elseif ($itemDelta -gt 0) { "+$itemDelta" } else { "$itemDelta" }
                $itemDeltaColor = if ($itemDelta -eq 0) { "Green" } elseif ([Math]::Abs($itemDelta) -le 50) { "Yellow" } else { "Red" }
                Write-Host "    Item Totals: expected=$($v.totalExpectedItems), actual=$($v.totalActualItems), delta=" -NoNewline -ForegroundColor White
                Write-Host "$itemDeltaStr" -NoNewline -ForegroundColor $itemDeltaColor
                Write-Host " ($itemPct% preserved)" -ForegroundColor DarkGray
            }
            if ($v.PSObject.Properties['totalExpectedFluids'] -and $v.PSObject.Properties['totalActualFluids']) {
                $fr = $v.fluidReconciliation
                if ($fr) {
                    $reconLoss = [Math]::Round($fr.reconciledLoss, 1)
                    $rawDelta = [Math]::Round($fr.rawFluidDelta, 1)
                    $pct = [Math]::Round($fr.fluidPreservedPct, 1)
                    $pctColor = if ($pct -ge 99.9) { "Green" } elseif ($pct -ge 99) { "Yellow" } else { "Red" }
                    Write-Host "    Fluid Totals: expected=$([Math]::Round($v.totalExpectedFluids, 1)), actual=$([Math]::Round($v.totalActualFluids, 1))" -NoNewline -ForegroundColor White
                    Write-Host " ($pct% preserved)" -ForegroundColor $pctColor
                    if ($rawDelta -ne 0 -and $reconLoss -eq 0) {
                        Write-Host "    Fluid Loss: raw delta=$rawDelta but reconciled to ZERO (high-temp merging)" -ForegroundColor Green
                    } elseif ($reconLoss -gt 0) {
                        Write-Host "    Fluid Loss: reconciled=$(-$reconLoss) (low-temp=$(-[Math]::Round($fr.lowTempLoss,1)), high-temp=$(-[Math]::Round($fr.highTempReconciledLoss,1)))" -ForegroundColor Yellow
                    }
                } else {
                    Write-Host "    Fluid Totals: expected=$([Math]::Round($v.totalExpectedFluids, 1)), actual=$([Math]::Round($v.totalActualFluids, 1))" -ForegroundColor White
                }
            }
            
            if ($v.PSObject.Properties['entityTypeBreakdown'] -and $v.entityTypeBreakdown) {
                Write-Host "`n  Entity Type Breakdown:" -ForegroundColor Green
                $entityTypes = @{}
                foreach ($prop in $v.entityTypeBreakdown.PSObject.Properties) {
                    $entityTypes[$prop.Name] = $prop.Value
                }
                $sorted = $entityTypes.GetEnumerator() | Sort-Object -Property Value -Descending
                foreach ($entry in $sorted) {
                    Write-Host "    $($entry.Value.ToString().PadLeft(5)) $($entry.Key)" -ForegroundColor White
                }
            }
            
            if ($v.PSObject.Properties['expectedItemCounts'] -and $v.expectedItemCounts) {
                Write-Host "`n  Item Inventory (expected vs actual):" -ForegroundColor Green
                Write-Host "    $("Item".PadRight(40)) $("Expected".PadLeft(10)) $("Actual".PadLeft(10)) $("Diff".PadLeft(8))" -ForegroundColor DarkGray
                Write-Host "    $("-" * 70)" -ForegroundColor DarkGray
                
                $itemEntries = @{}
                foreach ($prop in $v.expectedItemCounts.PSObject.Properties) {
                    $itemEntries[$prop.Name] = @{ Expected = $prop.Value; Actual = 0 }
                }
                if ($v.PSObject.Properties['actualItemCounts'] -and $v.actualItemCounts) {
                    foreach ($prop in $v.actualItemCounts.PSObject.Properties) {
                        if ($itemEntries.ContainsKey($prop.Name)) {
                            $itemEntries[$prop.Name].Actual = $prop.Value
                        } else {
                            $itemEntries[$prop.Name] = @{ Expected = 0; Actual = $prop.Value }
                        }
                    }
                }
                
                $sortedItems = $itemEntries.GetEnumerator() | Sort-Object { $_.Value.Expected } -Descending
                foreach ($entry in $sortedItems) {
                    $diff = $entry.Value.Actual - $entry.Value.Expected
                    $diffStr = if ($diff -eq 0) { "  OK" } elseif ($diff -gt 0) { "+$diff" } else { "$diff" }
                    $diffColor = if ($diff -eq 0) { "Green" } elseif ($diff -gt 0) { "Red" } else { "Yellow" }
                    Write-Host "    $($entry.Key.PadRight(40)) $($entry.Value.Expected.ToString().PadLeft(10)) $($entry.Value.Actual.ToString().PadLeft(10)) " -NoNewline -ForegroundColor White
                    Write-Host "$($diffStr.PadLeft(8))" -ForegroundColor $diffColor
                }
            }
            
            if ($v.PSObject.Properties['expectedFluidCounts'] -and $v.expectedFluidCounts) {
                $fr = if ($v.PSObject.Properties['fluidReconciliation']) { $v.fluidReconciliation } else { $null }
                $htThreshold = if ($fr -and $fr.PSObject.Properties['highTempThreshold'] -and $fr.highTempThreshold) { $fr.highTempThreshold } else { 10000 }
                
                $fluidEntries = @{}
                foreach ($prop in $v.expectedFluidCounts.PSObject.Properties) {
                    $fluidEntries[$prop.Name] = @{ Expected = $prop.Value; Actual = 0 }
                }
                if ($v.PSObject.Properties['actualFluidCounts'] -and $v.actualFluidCounts) {
                    foreach ($prop in $v.actualFluidCounts.PSObject.Properties) {
                        if ($fluidEntries.ContainsKey($prop.Name)) {
                            $fluidEntries[$prop.Name].Actual = $prop.Value
                        } else {
                            $fluidEntries[$prop.Name] = @{ Expected = 0; Actual = $prop.Value }
                        }
                    }
                }
                
                function Get-FluidTemp($key) {
                    if ($key -match '@([\d.]+)C$') { return [double]$Matches[1] } else { return 15 }
                }
                function Get-FluidName($key) {
                    if ($key -match '^(.+)@[\d.]+C$') { return $Matches[1] } else { return $key }
                }
                
                $lowTemp = $fluidEntries.GetEnumerator() | Where-Object { (Get-FluidTemp $_.Key) -lt $htThreshold } | Sort-Object { $_.Value.Expected } -Descending
                $highTemp = $fluidEntries.GetEnumerator() | Where-Object { (Get-FluidTemp $_.Key) -ge $htThreshold } | Sort-Object { $_.Value.Expected } -Descending
                
                if ($lowTemp) {
                    Write-Host "`n  Fluid Inventory — Per-Key (expected vs actual):" -ForegroundColor Green
                    Write-Host "    $("Fluid".PadRight(40)) $("Expected".PadLeft(12)) $("Actual".PadLeft(12)) $("Diff".PadLeft(10))" -ForegroundColor DarkGray
                    Write-Host "    $("-" * 76)" -ForegroundColor DarkGray
                    
                    foreach ($entry in $lowTemp) {
                        $exp = [Math]::Round($entry.Value.Expected, 1)
                        $act = [Math]::Round($entry.Value.Actual, 1)
                        $diff = [Math]::Round($act - $exp, 1)
                        $diffStr = if ([Math]::Abs($diff) -lt 0.1) { "OK" } elseif ($diff -gt 0) { "+$diff" } else { "$diff" }
                        $diffColor = if ([Math]::Abs($diff) -lt 0.1) { "Green" } elseif ($diff -gt 0) { "Red" } else { "Yellow" }
                        Write-Host "    $($entry.Key.PadRight(40)) $($exp.ToString().PadLeft(12)) $($act.ToString().PadLeft(12)) " -NoNewline -ForegroundColor White
                        Write-Host "$($diffStr.PadLeft(10))" -ForegroundColor $diffColor
                    }
                }
                
                if ($highTemp) {
                    Write-Host "`n  Fluid Inventory — High-Temp Aggregates (temp-merge reconciled):" -ForegroundColor Green
                    Write-Host "    Fluids `u{2265}$($htThreshold)`u{00B0}C are validated by aggregate total per fluid name" -ForegroundColor DarkGray
                    Write-Host "    (engine merges packets via weighted-avg temperature at extreme temps)" -ForegroundColor DarkGray
                    
                    if ($fr -and $fr.highTempAggregates) {
                        Write-Host "    $("Fluid".PadRight(40)) $("Expected".PadLeft(12)) $("Actual".PadLeft(12)) $("Diff".PadLeft(10)) Status" -ForegroundColor DarkGray
                        Write-Host "    $("-" * 86)" -ForegroundColor DarkGray
                        
                        foreach ($prop in $fr.highTempAggregates.PSObject.Properties) {
                            $agg = $prop.Value
                            $exp = [Math]::Round($agg.expected, 1)
                            $act = [Math]::Round($agg.actual, 1)
                            $diff = [Math]::Round($agg.delta, 1)
                            $diffStr = if ([Math]::Abs($diff) -lt 0.1) { "OK" } elseif ($diff -gt 0) { "+$diff" } else { "$diff" }
                            $status = if ($agg.reconciled) { "`u{2705} RECONCILED" } else { "`u{26A0} LOSS" }
                            $diffColor = if ($agg.reconciled) { "Green" } else { "Yellow" }
                            Write-Host "    $($prop.Name.PadRight(40)) $($exp.ToString().PadLeft(12)) $($act.ToString().PadLeft(12)) " -NoNewline -ForegroundColor White
                            Write-Host "$($diffStr.PadLeft(10))" -NoNewline -ForegroundColor $diffColor
                            Write-Host " $status" -ForegroundColor $diffColor
                        }
                    } else {
                        Write-Host "    $("Fluid".PadRight(40)) $("Expected".PadLeft(12)) $("Actual".PadLeft(12)) $("Diff".PadLeft(10))" -ForegroundColor DarkGray
                        Write-Host "    $("-" * 76)" -ForegroundColor DarkGray
                        
                        $aggByName = @{}
                        foreach ($entry in $highTemp) {
                            $baseName = Get-FluidName $entry.Key
                            if (-not $aggByName.ContainsKey($baseName)) {
                                $aggByName[$baseName] = @{ Expected = 0; Actual = 0 }
                            }
                            $aggByName[$baseName].Expected += $entry.Value.Expected
                            $aggByName[$baseName].Actual += $entry.Value.Actual
                        }
                        foreach ($agg in ($aggByName.GetEnumerator() | Sort-Object { $_.Value.Expected } -Descending)) {
                            $exp = [Math]::Round($agg.Value.Expected, 1)
                            $act = [Math]::Round($agg.Value.Actual, 1)
                            $diff = [Math]::Round($act - $exp, 1)
                            $diffStr = if ([Math]::Abs($diff) -lt 0.1) { "OK" } elseif ($diff -gt 0) { "+$diff" } else { "$diff" }
                            $diffColor = if ([Math]::Abs($diff) -lt 0.1) { "Green" } elseif ($diff -gt 0) { "Red" } else { "Yellow" }
                            Write-Host "    $($agg.Key.PadRight(40)) $($exp.ToString().PadLeft(12)) $($act.ToString().PadLeft(12)) " -NoNewline -ForegroundColor White
                            Write-Host "$($diffStr.PadLeft(10))" -ForegroundColor $diffColor
                        }
                    }
                    
                    Write-Host "    Per-key breakdown (for reference):" -ForegroundColor DarkGray
                    foreach ($entry in $highTemp) {
                        $exp = [Math]::Round($entry.Value.Expected, 1)
                        $act = [Math]::Round($entry.Value.Actual, 1)
                        Write-Host "      $($entry.Key.PadRight(38)) $($exp.ToString().PadLeft(12)) $($act.ToString().PadLeft(12))" -ForegroundColor DarkGray
                    }
                }
            }
        }
        
        if ($s.PSObject.Properties['error'] -and $s.error) {
            Write-Host "`n  Error: $($s.error)" -ForegroundColor Red
        }
    }

    Write-Host ""

} catch {
    Write-Host "Error: $_" -ForegroundColor Red
    exit 1
}
