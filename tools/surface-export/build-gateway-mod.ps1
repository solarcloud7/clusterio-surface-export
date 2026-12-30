#Requires -Version 7.3
# requires: node and the gateway mod source in docker/seed-data/mods-src/surfexp_gateways, with a new info.json version for
#           changed content; client sync needs Factorio user data under $env:APPDATA; -Upload needs the checkout that runs
#           the development cluster and its running containers
# produces: the mod ZIP in docker/seed-data/mods via pack-gateway-mod.mjs; unless -SkipClientSync, that version synced to
#           the local Factorio client and enabled in its mod-list.json (backed up first); with -Upload, the mod uploaded,
#           added to -ModPack (default "Space Age 2.0") and the hosts restarted
# does not: stop the build or upload when client sync fails (it warns), delete other client copies without
#           -PruneOldClientVersions, or confirm that the restarted games loaded the mod (it prints the RCON check to run)

param(
	[switch]$Upload,
	[string]$ModPack = "Space Age 2.0",
	[switch]$SkipClientSync,
	[switch]$PruneOldClientVersions
)

$ErrorActionPreference = "Stop"
if ($Upload) {
	. "$PSScriptRoot/../shared/cluster-utils.ps1"
	Assert-DevelopmentClusterCheckout
}
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$SrcDir = Join-Path $RepoRoot "docker/seed-data/mods-src/surfexp_gateways"
$ModsDir = Join-Path $RepoRoot "docker/seed-data/mods"

if (-not (Test-Path (Join-Path $SrcDir "info.json"))) { throw "Mod source not found at $SrcDir" }
$info = Get-Content (Join-Path $SrcDir "info.json") -Raw | ConvertFrom-Json
$modName = $info.name
$version = $info.version
$folder = "${modName}_${version}"
$zipPath = Join-Path $ModsDir "${folder}.zip"

Write-Host "Building $folder from $SrcDir" -ForegroundColor Cyan

node (Join-Path $RepoRoot "tools/surface-export/pack-gateway-mod.mjs") --src $SrcDir --out-dir $ModsDir
if ($LASTEXITCODE -ne 0) { throw "Packing $folder failed; a changed mod needs a new info.json version." }
Write-Host "  -> $zipPath" -ForegroundColor Green

if (-not $SkipClientSync) {
	# A client-sync failure must never abort the cluster upload below. Aborting would leave the
	# cluster on the OLD mod while the operator believes the build shipped — the same desync this
	# whole feature exists to remove, just pointing the other way.
	try {
		$appData = $env:APPDATA
		$clientMods = if ([string]::IsNullOrWhiteSpace($appData)) { $null } else { Join-Path $appData "Factorio/mods" }
		if (-not $clientMods -or -not (Test-Path $clientMods)) {
			$where = if ($clientMods) { $clientMods } else { '$env:APPDATA is not set' }
			Write-Host "Client sync SKIPPED: no Factorio user data ($where)" -ForegroundColor Yellow
			Write-Host "  Headless/CI has no local game install; the cluster copy is unaffected." -ForegroundColor Gray
		} else {
			$syncArgs = @{ ModName = $modName; ModVersion = $version }
			if ($PruneOldClientVersions) { $syncArgs.PruneShadowing = $true }
			& (Join-Path $RepoRoot "tools/clusterio/sync-client-mods.ps1") @syncArgs

			$listPath = Join-Path $clientMods "mod-list.json"
			if (-not (Test-Path $listPath)) {
				throw "$listPath is missing — refusing to guess the mod list format."
			}
			$list = Get-Content $listPath -Raw | ConvertFrom-Json
			$entry = $list.mods | Where-Object { $_.name -eq $modName }
			$needsWrite = $true
			if (-not $entry) {
				$list.mods += [pscustomobject]@{ name = $modName; enabled = $true }
				Write-Host "  mod-list.json: added '$modName' (enabled)" -ForegroundColor Green
			} elseif (-not $entry.enabled) {
				$entry.enabled = $true
				Write-Host "  mod-list.json: '$modName' was DISABLED — enabled it" -ForegroundColor Yellow
			} else {
				$needsWrite = $false
				Write-Host "  mod-list.json: '$modName' already enabled" -ForegroundColor Gray
			}
			if ($needsWrite) {
				$backup = "$listPath.bak-surfexp"
				Copy-Item -Path $listPath -Destination $backup -Force
				# Temp + rename: an interrupted in-place write leaves the player with a truncated
				# mod-list.json, which disables every mod they have.
				$tmp = "$listPath.tmp-surfexp"
				$list | ConvertTo-Json -Depth 10 | Set-Content $tmp -Encoding utf8
				Move-Item -Path $tmp -Destination $listPath -Force
				Write-Host "  mod-list.json written (previous copy at $(Split-Path $backup -Leaf))" -ForegroundColor Gray
			}

			$exactModPattern = '^' + [regex]::Escape($modName) + '_\d+\.\d+\.\d+\.zip$'
			$others = @(Get-ChildItem -LiteralPath $clientMods -Filter '*.zip' -File |
				Where-Object { $_.Name -cmatch $exactModPattern -and $_.Name -cne "${folder}.zip" })
			if ($others -and $PruneOldClientVersions) {
				$others | Remove-Item -Force
				Write-Host "  pruned $($others.Count) other client copy/copies: $($others.Name -join ', ')" -ForegroundColor Yellow
			} elseif ($others) {
				Write-Host "  $($others.Count) older copy/copies left in place (sync-client-mods refuses NEWER ones): $($others.Name -join ', ')" -ForegroundColor Gray
				Write-Host "  re-run with -PruneOldClientVersions to delete them" -ForegroundColor Gray
			}
			Write-Host "  Factorio reads mods at startup — restart the client if it is open." -ForegroundColor Gray
		}
	} catch {
		Write-Warning "Client sync FAILED — the cluster copy is unaffected and the upload continues: $_"
		Write-Warning "  Your local client may not match the server. Fix and re-run, or pass -SkipClientSync."
	}
}

if (-not $Upload) {
	Write-Host "Done (build only). Re-run with -Upload to load it into the running cluster." -ForegroundColor Gray
	return
}

$ctl = 'npx clusterioctl --config /clusterio/tokens/config-control.json --log-level error'
$zipName = "${folder}.zip"
Write-Host "Uploading $zipName to the cluster + adding to pack '$ModPack' + restarting hosts..." -ForegroundColor Cyan

docker cp "$zipPath" "surface-export-controller:/tmp/$zipName" | Out-Null
docker exec surface-export-controller sh -c "$ctl mod upload /tmp/$zipName" 2>&1 | Where-Object { $_ -notmatch 'clusterio-atlas' }
if ($LASTEXITCODE -ne 0) { throw "Uploading $zipName to the controller failed (exit $LASTEXITCODE); the mod pack and hosts were not changed." }
docker exec surface-export-controller sh -c "$ctl mod-pack edit `"$ModPack`" --add-mods ${modName}:${version}" 2>&1 | Where-Object { $_ -notmatch 'clusterio-atlas' }
if ($LASTEXITCODE -ne 0) { throw "Adding ${modName}:${version} to mod pack '$ModPack' failed (exit $LASTEXITCODE); hosts were not restarted." }

Stop-HostInstances -HostNumber '1', '2'
Write-Host "Restarting hosts to reload the mod pack..." -ForegroundColor Cyan
docker restart surface-export-host-1 surface-export-host-2 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Host restart failed (exit $LASTEXITCODE); ${modName}:${version} is in mod pack '$ModPack' but the hosts have not reloaded it." }

Write-Host "Done. Verify with:" -ForegroundColor Green
Write-Host "  node tools/clusterio/ctl.mjs --write instance send-rcon <instance> `"/sc rcon.print(script.active_mods['$modName'])`"" -ForegroundColor Gray
