#!/usr/bin/env pwsh
# requires: docker, SX_MEASURE_IMAGE_TAG set by disposable-gallery.mjs, and an exact factorio.version (x.y.z) in every
#           seeded instance.json
# produces: volume sx-rig-factorio-headless (label sx-rig.owner=measure-rig) with one directory of Factorio headless
#           binaries per seeded version, filled by one download request per missing version
# does not: retry a refused download, verify a download against a published checksum, or remove cached versions

[CmdletBinding()]
param(
	[Parameter(Mandatory)]
	[ValidateSet("cache")]
	[string]$Action
)

$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

$SeedData = (Resolve-Path (Join-Path $PSScriptRoot "../../docker/seed-data")).Path
$CacheVolume = "sx-rig-factorio-headless"
$CacheOwnerLabel = "sx-rig.owner"
$CacheOwner = "measure-rig"
$CacheWarmContainer = "sx-rig-factorio-warm"
$CacheHit = "cache-hit"
$CacheFilled = "cache-filled"

$CacheWarmScript = (@'
set -eu
final="/cache/$FACTORIO_VERSION"
work="/cache/.incoming-$FACTORIO_VERSION"
installed() {
	[ -x "$1/bin/x64/factorio" ] || return 1
	[ -f "$1/data/changelog.txt" ] || return 1
	[ "$(sed -n 's/^[Vv]ersion:[[:space:]]*//p' "$1/data/changelog.txt" | head -n 1 | tr -d '\r')" = "$FACTORIO_VERSION" ]
}
if installed "$final"; then
	echo "@HIT@"
	exit 0
fi
if [ -e "$final" ]; then
	echo "$final exists but is not a Factorio $FACTORIO_VERSION install"
	exit 4
fi
rm -rf /cache/.incoming-*
mkdir -p "$work/tree"
code=$(curl -sS -L --connect-timeout 30 -D "$work/headers" -o "$work/headless.tar.xz" -w '%{http_code}' "$FACTORIO_URL") || {
	rc=$?
	rm -rf "$work"
	echo "curl exit $rc"
	exit 5
}
if [ "$code" != "200" ]; then
	wait_hint=$(sed -n 's/^[Rr]etry-[Aa]fter:[[:space:]]*//p' "$work/headers" | tail -n 1 | tr -d '\r')
	rm -rf "$work"
	echo "HTTP $code, Retry-After: ${wait_hint:-not sent}"
	exit 3
fi
tar -xf "$work/headless.tar.xz" -C "$work/tree" --strip-components 1 --no-same-owner || {
	rm -rf "$work"
	echo "the downloaded archive did not extract"
	exit 6
}
if ! installed "$work/tree"; then
	rm -rf "$work"
	echo "the downloaded archive is not a Factorio $FACTORIO_VERSION install"
	exit 6
fi
mv "$work/tree" "$final"
rm -rf "$work"
echo "@FILLED@"
'@).Replace("`r", "").Replace("@HIT@", $CacheHit).Replace("@FILLED@", $CacheFilled)

function Get-SeededFactorioVersions {
	$hostsDir = Join-Path $SeedData "hosts"
	$versions = @()
	foreach ($hostDir in (Get-ChildItem $hostsDir -Directory | Sort-Object Name)) {
		foreach ($instanceDir in (Get-ChildItem $hostDir.FullName -Directory | Sort-Object Name)) {
			$configPath = Join-Path $instanceDir.FullName "instance.json"
			if (-not (Test-Path $configPath)) { throw "No instance.json at $configPath — the Gallery cannot tell which Factorio version '$($instanceDir.Name)' runs." }
			$version = (Get-Content $configPath -Raw | ConvertFrom-Json).'factorio.version'
			if ("$version" -notmatch '^\d+\.\d+\.\d+$') {
				throw ("$configPath sets factorio.version to '$version'. The Gallery runs Factorio from a read-only cache of exact " +
					"versions, so every seeded instance needs an exact x.y.z pin.")
			}
			$versions += "$version"
		}
	}
	return @($versions | Sort-Object -Unique)
}

function Test-FactorioCacheVolume {
	$names = docker volume ls --filter "name=$CacheVolume" --format "{{.Name}}"
	if ($LASTEXITCODE -ne 0) { throw "docker volume ls failed (exit $LASTEXITCODE) — cannot tell whether the Factorio cache volume exists." }
	if ($CacheVolume -notin @($names)) { return $false }

	$owner = docker volume inspect -f "{{index .Labels `"$CacheOwnerLabel`"}}" $CacheVolume
	if ($LASTEXITCODE -ne 0) { throw "docker volume inspect $CacheVolume failed (exit $LASTEXITCODE)." }
	if (($owner | Out-String).Trim() -ne $CacheOwner) {
		throw ("A volume named $CacheVolume exists without the label $CacheOwnerLabel=$CacheOwner, so this script did not " +
			"create it. Refusing to use or fill it.")
	}
	return $true
}

function Initialize-FactorioCache {
	param([Parameter(Mandatory)][string[]]$Versions)

	if (-not (Test-FactorioCacheVolume)) {
		docker volume create --label "$CacheOwnerLabel=$CacheOwner" $CacheVolume | Out-Null
		if ($LASTEXITCODE -ne 0) { throw "docker volume create $CacheVolume failed (exit $LASTEXITCODE)." }
		Write-Host "Factorio cache:  created volume $CacheVolume" -ForegroundColor Gray
	}

	$image = "ghcr.io/clusterio/clusterio-docker-host:$env:SX_MEASURE_IMAGE_TAG"
	foreach ($version in $Versions) {
		$url = "https://www.factorio.com/get-download/$version/headless/linux64"
		$text = (docker run --rm --name $CacheWarmContainer -v "${CacheVolume}:/cache" -e "FACTORIO_VERSION=$version" `
			-e "FACTORIO_URL=$url" --entrypoint sh $image -c $CacheWarmScript 2>&1 | Out-String).Trim()
		$exitCode = $LASTEXITCODE
		$lastLine = @($text -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })[-1]

		if ($exitCode -eq 0 -and $lastLine -eq $CacheHit) {
			Write-Host "Factorio cache:  $version already in volume $CacheVolume — no download" -ForegroundColor Gray
			continue
		}
		if ($exitCode -eq 0 -and $lastLine -eq $CacheFilled) {
			Write-Host "Factorio cache:  $version downloaded into volume $CacheVolume (one request to $url)" -ForegroundColor Gray
			continue
		}
		if ($exitCode -eq 3) {
			throw ("factorio.com refused the Factorio $version headless download ($lastLine from $url). One request was made " +
				"and it is not retried; volume $CacheVolume still lacks $version. " +
				"Run the Gallery again once factorio.com accepts downloads.")
		}
		if ($exitCode -eq 125 -and $text -match 'is already in use') {
			throw ("Another Factorio cache warm-up is running (container $CacheWarmContainer). No download was requested. " +
				"Wait for it to finish, then run the Gallery again.")
		}
		throw "Filling volume $CacheVolume with Factorio $version failed (helper exit $exitCode): $text"
	}
}

Initialize-FactorioCache -Versions (Get-SeededFactorioVersions)
