import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const skip = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status !== 0 ? "requires pwsh" : false;
const utils = fileURLToPath(new URL("../../tools/shared/cluster-utils.ps1", import.meta.url));
const here = join(tmpdir(), "checkout-guard", "main");
const elsewhere = join(tmpdir(), "checkout-guard", "other");

function guard({ rows = [], dockerExit = 0, linked = false, gitExit = 0, root = here }) {
	const command = `
. $env:GUARD_UTILS
$fixture = $env:GUARD_FIXTURE | ConvertFrom-Json
$global:calls = [Collections.Generic.List[string]]::new()
function docker { $global:calls.Add('docker ' + ($args -join ' ')); $global:LASTEXITCODE = $fixture.dockerExit; $fixture.rows }
function git {
 $global:calls.Add('git ' + ($args -join ' ')); $global:LASTEXITCODE = $fixture.gitExit
 if ($fixture.linked) { '/fixture/.git/worktrees/other'; '/fixture/.git' } else { '/fixture/.git'; '/fixture/.git' }
}
$failure = $null
try { Assert-DevelopmentClusterCheckout -Root $fixture.root } catch { $failure = $_.Exception.Message }
@{ error = $failure; calls = @($global:calls) } | ConvertTo-Json -Compress
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", command], { encoding: "utf8", env: { ...process.env,
		GUARD_UTILS: utils, GUARD_FIXTURE: JSON.stringify({ rows, dockerExit, linked, gitExit, root }) } });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

test("the checkout the cluster runs from may deploy with a trailing separator", { skip }, () => {
	for (const spelling of [here, `${here}${process.platform === "win32" ? "\\" : "/"}`]) {
		const result = guard({ rows: ["atlas-controller|/elsewhere", `surface-export-controller|${spelling}`,
			`surface-export-host-1|${here}`, `surface-export-host-2|${here}`] });
		assert.equal(result.error, null, spelling);
		assert.ok(result.calls.every(call => call.startsWith("docker ps")), JSON.stringify(result.calls));
	}
});

test("a checkout the cluster does not run from is refused and told where to deploy", { skip }, () => {
	for (const container of ["surface-export-controller", "surface-export-host-2"]) {
		const rows = [`surface-export-controller|${here}`, `surface-export-host-1|${here}`, `surface-export-host-2|${here}`]
			.map(row => row.startsWith(container) ? `${container}|${elsewhere}` : row);
		const result = guard({ rows });
		assert.match(result.error, new RegExp(`\\(${container}\\) runs from .*other, not from this checkout`));
		assert.match(result.error, /Nothing was changed/);
	}
});

test("a cluster container without a compose checkout label is refused", { skip }, () => {
	const result = guard({ rows: ["surface-export-controller|"] });
	assert.match(result.error, /surface-export-controller was not started by docker compose/);
});

test("with no cluster, only the main checkout may start one", { skip }, () => {
	assert.equal(guard({ rows: ["atlas-controller|/elsewhere"] }).error, null);
	assert.match(guard({ rows: [], linked: true }).error, /No development cluster exists and .* is a linked worktree/);
	assert.match(guard({ rows: [], gitExit: 128 }).error, /Cannot tell whether .* is the main checkout \(git exit 128\)/);
});

test("a gateway mod upload from another checkout refuses before building or syncing", { skip }, () => {
	const command = `
$global:calls = [Collections.Generic.List[string]]::new()
function docker { $global:calls.Add('docker ' + ($args -join ' ')); $global:LASTEXITCODE = 0; "surface-export-controller|$env:GUARD_ELSEWHERE" }
function Copy-Item { $global:calls.Add('Copy-Item'); throw 'BUILD_STARTED' }
$failure = $null
try { & $env:GUARD_SCRIPT -Upload -SkipClientSync } catch { $failure = $_.Exception.Message }
@{ error = $failure; calls = @($global:calls) } | ConvertTo-Json -Compress
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", command], { encoding: "utf8", env: { ...process.env,
		GUARD_ELSEWHERE: elsewhere,
		GUARD_SCRIPT: fileURLToPath(new URL("../../tools/surface-export/build-gateway-mod.ps1", import.meta.url)) } });
	assert.equal(result.status, 0, result.stderr);
	const outcome = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	assert.match(outcome.error, /runs from .*other, not from this checkout/);
	assert.deepEqual(outcome.calls.map(call => call.split(" ").slice(0, 2).join(" ")), ["docker ps"]);
});

function gatewayUpload(restartExit) {
	const command = `
$global:calls = [Collections.Generic.List[string]]::new()
$global:stopped = $false
function node { $global:calls.Add('node'); $global:LASTEXITCODE = 0 }
function docker {
 $call = $args -join ' '
 $global:calls.Add('docker ' + $call); $global:LASTEXITCODE = 0
 if ($args[0] -eq 'ps') { "surface-export-controller|$env:GUARD_ROOT" }
 elseif ($args[0] -eq 'restart') { $global:LASTEXITCODE = [int]$env:GUARD_RESTART_EXIT }
 elseif ($call -match 'instance stop 836570928$') { $global:stopped = $true }
 elseif ($call -match 'host list --output json$') { '[{"name":"clusterio-host-1","id":379776037}]' }
 elseif ($call -match 'instance list --output json$') {
  ConvertTo-Json -Compress @(, @{name='Dev One';id=836570928;assignedHost=379776037;gamePort=34100;status=$(if ($global:stopped) { 'stopped' } else { 'running' })})
 }
 elseif ($call -match 'instance\\.json') { "/clusterio/data/instances/Dev One/instance.json\`t{""instance.id"": 836570928}" }
}
$failure = $null
try { & $env:GUARD_SCRIPT -Upload -SkipClientSync } catch { $failure = $_.Exception.Message }
@{ error = $failure; calls = @($global:calls) } | ConvertTo-Json -Compress
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", command], { encoding: "utf8", env: { ...process.env,
		GUARD_ROOT: fileURLToPath(new URL("../../", import.meta.url)), GUARD_RESTART_EXIT: String(restartExit),
		GUARD_SCRIPT: fileURLToPath(new URL("../../tools/surface-export/build-gateway-mod.ps1", import.meta.url)) } });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

test("a gateway mod upload stops the running instance before restarting hosts and fails on a failed restart", { skip }, () => {
	const uploaded = gatewayUpload(0);
	assert.equal(uploaded.error, null, JSON.stringify(uploaded));
	const stop = uploaded.calls.findIndex(call => /^docker exec surface-export-controller timeout -k 10 420 .* instance stop 836570928$/.test(call));
	const restart = uploaded.calls.indexOf("docker restart surface-export-host-1 surface-export-host-2");
	assert.ok(stop > uploaded.calls.findIndex(call => call.includes("mod-pack edit")) && restart > stop, JSON.stringify(uploaded.calls));
	const failed = gatewayUpload(1);
	assert.match(failed.error || "", /Host restart failed \(exit 1\)/);
});

test("an unreadable Docker state is refused rather than treated as no cluster", { skip }, () => {
	const result = guard({ dockerExit: 1 });
	assert.match(result.error, /docker ps failed \(exit 1\)/);
	assert.ok(!result.calls.some(call => call.startsWith("git")));
});

test("checkout path case follows the operating system", { skip }, () => {
	const result = guard({ rows: [`surface-export-controller|${here.toUpperCase()}`] });
	if (process.platform === "win32") assert.equal(result.error, null);
	else assert.match(result.error, /runs from .*not from this checkout/);
});
