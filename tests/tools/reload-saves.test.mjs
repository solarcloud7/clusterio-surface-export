import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const skip = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status !== 0;
const repo = new URL("../../", import.meta.url);
const IDS = { 1: "836570928", 2: "902099405" };

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "reload-saves-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const put = (name, text) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); };
	const copy = (name, as = name) => { mkdirSync(dirname(join(dir, as)), { recursive: true }); copyFileSync(new URL(name, repo), join(dir, as)); };
	copy("tools/shared/instance-identity.ps1");
	copy("tools/clusterio/reload-saves.ps1");
	copy("tools/shared/cluster-utils.ps1", "tools/shared/cluster-utils.real.ps1");
	copy("tools/shared/version-utils.ps1");
	copy("tools/shared/module-build.mjs");
	put("tools/shared/cluster-utils.ps1", `. "$PSScriptRoot/cluster-utils.real.ps1"
function Assert-DevelopmentClusterCheckout {}
function Sync-ControllerWebBundle { $global:calls.Add(@('sync-web')) }
`);
	put("docker/seed-data/external_plugins/surface_export/module/control.lua", "return true");
	put("tools/shared/workflow-lock.ps1", "function Invoke-WorkflowLock { param([scriptblock]$Action) & $Action }");
	put("docker/seed-data/external_plugins/surface_export/module/module.json", '{"version":"1.0.0"}');
	return dir;
}

const LOADED = `{"version":"1.0.0","buildId":"${"a".repeat(32)}"}`;
const GUARD_LOG = [
	"2026-10-03T00:00:01Z started (pid 1, host clusterio-host-1/379776037)",
	"2026-10-03T00:00:02Z derived control config removed",
	"2026-10-03T00:00:11Z started (pid 1, host clusterio-host-1/379776037)",
	"2026-10-03T00:00:12Z 'Dev One' started before the handshake — restarting it so plugins register",
	"2026-10-03T00:00:20Z 'Dev One' restarted after handshake",
	"2026-10-03T00:00:20Z complete",
	"2026-10-03T00:00:20Z derived control config removed",
].join("\n");
const INIT ="[error] Error sending request:\nError: Expected state running,stopping but state is init\n    at FactorioServer._check (file:///clusterio/node_modules/@clusterio/host/dist/node/src/server.js:726:19)";

function run(dir, { stopIgnored = false, probes = {}, editDuringReload = false } = {}) {
	const command = `
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
$global:calls=[Collections.Generic.List[object]]::new()
$global:state = @{}
function Start-Sleep {}
function node { $global:calls.Add(@(@('node') + @(foreach ($a in $args) { "$a" }))); $global:LASTEXITCODE = 0 }
$global:clock = [datetime]'2026-10-03T00:00:00'
function Get-Date { param([string]$Format) if ($Format) { return $global:clock.ToString($Format) } $global:clock = $global:clock.AddSeconds(5); return $global:clock }
function Get-StubState { param($Id) if ($global:state.ContainsKey($Id)) { $global:state[$Id] } else { 'running' } }
function docker {
 $argv = @(foreach ($a in $args) { foreach ($b in @($a)) { "$b" } })
 $global:calls.Add($argv); $global:LASTEXITCODE=0
 $j = $argv -join ' '
 if ($argv[0] -eq 'restart') { return }
 if ($argv[0] -eq 'inspect' -and $j -match 'StartedAt') { return '2026-10-03T00:00:10.123456789Z' }
 if ($argv[2] -eq 'sh' -and $argv[4] -match 'boot-race-guard') { return @($env:SE_GUARD_LOG -split "\`n") }
 if ($j -match 'instance\\.json') { $n = $argv[1] -replace '\\D', ''; return "/clusterio/data/instances/clusterio-host-$n-instance-1/instance.json\`t{""instance.id"": $(@{ '1' = ${IDS[1]}; '2' = ${IDS[2]} }[$n])}" }
 if ($argv[2] -eq 'sh' -and $argv[4] -match 'config\\.ini') { $id = @{ '1' = '${IDS[1]}'; '2' = '${IDS[2]}' }[$argv[1] -replace '\\D', '']; if ((Get-StubState $id) -ne 'stopped') { return '2968' } return }
 if ($argv[2] -eq 'sh' -and $argv[4] -match 'Starting RCON interface') { return }
 if ($j -match 'instance stop (\\d+)') { if ($env:SE_STOP_IGNORED -ne '1') { $global:state[$Matches[1]] = 'stopped' } return }
 if ($j -match 'instance config list') { return @('factorio.enable_save_patching true', 'instance.auto_start true') }
 if ($j -match 'host list --output json$') { return '[{"name":"clusterio-host-1","id":379776037},{"name":"clusterio-host-2","id":814790840}]' }
 if ($j -match 'instance list --output json$') { return (ConvertTo-Json -Compress @(@{name='Dev One';id=${IDS[1]};assignedHost=379776037;gamePort=34100;status=(Get-StubState '${IDS[1]}')}, @{name='Dev Two';id=${IDS[2]};assignedHost=814790840;gamePort=34200;status=(Get-StubState '${IDS[2]}')})) }
 if ($j -match 'stat -c') { return '1048576' }
 if ($j -match 'send-rcon (\\d+) /sc local i=remote\\.interfaces') {
  $queue = $global:probes[$Matches[1]]
  $reply = if ($queue -and $queue.Count) { $queue[0] } else { @{ exit = 0; out = $env:SE_LOADED } }
  if ($queue -and $queue.Count -gt 1) { $queue.RemoveAt(0) }
  $module = 'docker/seed-data/external_plugins/surface_export/module'
  $build = [regex]::Match((Get-Content "$module/local-build.lua" -Raw), '[a-f0-9]{32}').Value
  if ($env:SE_EDIT_DURING_RELOAD -eq '1') { Set-Content "$module/control.lua" 'return false' }
  $global:LASTEXITCODE = [int]$reply.exit; return $reply.out.Replace(('a' * 32), $build)
 }
 if ($j -match 'send-rcon') { return '' }
}
$global:probes = @{}
foreach ($entry in (ConvertFrom-Json $env:SE_PROBES -AsHashtable).GetEnumerator()) { $global:probes[$entry.Key] = [Collections.Generic.List[object]]::new([object[]]@($entry.Value)) }
$failure=$null
$global:output=[Collections.Generic.List[string]]::new()
try { & $env:RS_SCRIPT *>&1 | ForEach-Object { $global:output.Add("$_") } } catch { $failure=$_.Exception.Message }
@{calls=@($global:calls | ForEach-Object { ,@($_) });error=$failure;output=@($global:output)} | ConvertTo-Json -Compress -Depth 5
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", command], { cwd: dir, encoding: "utf8", timeout: 60_000,
		env: { ...process.env, RS_SCRIPT: join(dir, "tools/clusterio/reload-saves.ps1"), SE_STOP_IGNORED: stopIgnored ? "1" : "0",
			SE_EDIT_DURING_RELOAD: editDuringReload ? "1" : "0",
			SE_LOADED: LOADED, SE_GUARD_LOG: GUARD_LOG, SE_PROBES: JSON.stringify(Object.fromEntries(Object.entries(probes).map(([host, replies]) => [IDS[host], replies]))) } });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

const joined = calls => calls.map(argv => argv.join(" "));

test("a preserving reload waits until both instances report stopped before the hosts restart", { skip }, t => {
	const result = run(fixture(t));
	assert.equal(result.error, null);
	const calls = joined(result.calls);
	const restart = calls.indexOf("restart surface-export-host-1 surface-export-host-2");
	assert.ok(restart >= 0, JSON.stringify(calls));
	const stops = calls.map((c, i) => [c, i]).filter(([c]) => / instance stop \d+$/.test(c));
	assert.equal(stops.length, 2, JSON.stringify(calls));
	for (const id of Object.values(IDS)) {
		assert.ok(stops.some(([c]) => c.includes("timeout -k 10 420") && c.endsWith(`instance stop ${id}`)), `${id} is stopped through the bounded stop: ${JSON.stringify(calls)}`);
	}
	const lastStop = Math.max(...stops.map(([, i]) => i));
	assert.ok(calls.slice(lastStop + 1, restart).some(c => c.includes("instance list")), "the stopped state is read back before the hosts restart");
	assert.ok(calls.indexOf("sync-web") > lastStop && restart > lastStop, "nothing restarts before the instances are stopped");
});

test("a stop that never completes fails the reload before any host restart", { skip }, t => {
	const result = run(fixture(t), { stopIgnored: true });
	assert.match(result.error || "", /did not stop within 420s/);
	const calls = joined(result.calls);
	assert.equal(calls.some(c => c.startsWith("restart") || c === "sync-web"), false, JSON.stringify(calls));
});

const probesOf = (calls, id) => joined(calls).filter(c => c.includes(`send-rcon ${id} /sc local i=remote.interfaces`));
test("a mid-reload Lua edit invalidates the deployment even when both games answer with its ID", { skip }, t => {
	const result = run(fixture(t), { editDuringReload: true });
	for (const id of Object.values(IDS)) assert.equal(probesOf(result.calls, id).length, 1);
	assert.match(result.error || "", /Cannot verify the deployment stamp/);
});

const reply = (exit, out) => ({ exit, out });

test("the build probe retries an instance whose server is still starting, then checks its build", { skip }, t => {
	const result = run(fixture(t), { probes: { 1: [reply(1, INIT), reply(1, "[error] Error sending request: Instance is not running."), reply(0, LOADED)] } });
	assert.equal(result.error, null, JSON.stringify(result.output));
	assert.equal(probesOf(result.calls, IDS[1]).length, 3);
	assert.equal(probesOf(result.calls, IDS[2]).length, 1);
	const calls = joined(result.calls);
	assert.ok(calls.indexOf(probesOf(result.calls, IDS[1])[0]) > calls.indexOf("restart surface-export-host-1 surface-export-host-2"));
	const retries = result.output.filter(line => line.includes("Dev One is not ready for RCON"));
	assert.equal(retries.length, 2, JSON.stringify(result.output));
	assert.match(retries[0], /\(Factorio server still in init\); retrying after \d+s of 120s/);
	assert.match(retries[1], /\(instance not running\)/);
});

test("a server that never leaves init fails after the budget, naming the instance and the last error", { skip }, t => {
	const result = run(fixture(t), { probes: { 2: [reply(1, INIT)] } });
	assert.match(result.error || "", new RegExp(`^Dev Two \\(instance ${IDS[2]}\\) did not accept RCON within 120s \\(\\d+ attempts\\); last error \\(Factorio server still in init, exit 1\\): \\[error\\] Error sending request:`));
	assert.ok(result.error.includes("but state is init"), result.error);
	const attempts = probesOf(result.calls, IDS[2]);
	assert.ok(attempts.length > 1 && attempts.length <= 25, `bounded by the budget, not by a count: ${attempts.length}`);
	const limits = attempts.map(c => Number(c.match(/^exec surface-export-controller timeout -k 10 (\d+) npx clusterioctl /)?.[1]));
	assert.ok(limits.every(Number.isInteger), JSON.stringify(attempts));
	assert.equal(limits[0], 60);
	assert.ok(limits.at(-1) < 60 && limits.at(-1) >= 1, `the last attempt is capped at the remaining budget: ${limits}`);
	assert.ok(limits.every((limit, i) => i === 0 || limit <= limits[i - 1]), `${limits}`);
});

for (const exit of [124, 137]) {
	test(`a probe that hits its per-request timeout (exit ${exit}) fails at once and names the timeout`, { skip }, t => {
		const result = run(fixture(t), { probes: { 1: [reply(exit, "")] } });
		assert.match(result.error || "", new RegExp(`^Dev One \\(instance ${IDS[1]}\\): instance send-rcon did not return within 60s \\(timeout exit ${exit}\\), so it was not retried`));
		assert.equal(probesOf(result.calls, IDS[1]).length, 1);
	});
}

test("the hosts' boot-race guards finish before the readiness gate and the build probe", { skip }, t => {
	const result = run(fixture(t));
	assert.equal(result.error, null, JSON.stringify(result.output));
	const calls = joined(result.calls);
	const restart = calls.indexOf("restart surface-export-host-1 surface-export-host-2");
	const guards = calls.map((c, i) => [c, i]).filter(([c]) => c.includes("boot-race-guard.log"));
	assert.deepEqual(guards.map(([c]) => c.split(" ")[1]), ["surface-export-host-1", "surface-export-host-2"]);
	const readiness = calls.findIndex(c => c.startsWith("node ") && c.includes("--compare"));
	assert.ok(guards.every(([, i]) => i > restart && i < readiness), JSON.stringify(calls));
	assert.ok(calls.indexOf(probesOf(result.calls, IDS[1])[0]) > readiness);
	assert.equal(result.output.filter(line => /surface-export-host-\d boot-race guard finished at 2026-10-03T00:00:20Z and restarted Dev One/.test(line)).length, 2, JSON.stringify(result.output));
});

test("a probe error that is not a startup condition fails at once without a retry", { skip }, t => {
	const result = run(fixture(t), { probes: { 1: [reply(1, "[error] Error sending request: Host containing instance is not connected")] } });
	assert.match(result.error || "", new RegExp(`^Dev One \\(instance ${IDS[1]}\\): instance send-rcon failed \\(exit 1\\) with an error that is not a startup condition, so it was not retried: .*Host containing instance is not connected`));
	assert.equal(probesOf(result.calls, IDS[1]).length, 1);
	assert.equal(probesOf(result.calls, IDS[2]).length, 0);
});

for (const [label, out] of [
	["another build", `{"version":"1.0.0","buildId":"${"b".repeat(32)}"}`],
	["another version", `{"version":"1.0.1","buildId":"${"a".repeat(32)}"}`],
	["no build record", "plugin-missing"],
]) {
	test(`a probe that answers with ${label} fails at once without a retry`, { skip }, t => {
		const result = run(fixture(t), { probes: { 1: [reply(0, out)] } });
		assert.match(result.error || "", /^Dev One: expected Lua build [a-f0-9]{32} was not loaded/);
		assert.equal(probesOf(result.calls, IDS[1]).length, 1);
	});
}

test("only Clusterio's server-not-ready replies are classified as retryable", { skip }, () => {
	const cases = [
		[INIT, "Factorio server still in init"],
		["[error] Error sending request:\nError: RCON connection lost\n    at FactorioServer.sendRcon (server.js:1317:19)", "RCON connection lost"],
		["[error] Error sending request:\nError: Connection closed\n    at Socket.<anonymous> (rcon.js:1:1)", "RCON connection closed"],
		["[error] Error sending request: Instance is not running.", "instance not running"],
		["[error] Error running command: No instance named 1", null],
		["[error] Error sending request: Host containing instance is not connected", null],
		["[error] Error sending request:\nError: Expected state running,stopping but state is create", null],
		["[error] Error sending request:\nError: Attempted to use script command while disabled. See config factorio.enable_script_commands.", null],
		["Cannot execute command. Error: Connection closed by peer", null],
		["", null],
	];
	const result = spawnSync("pwsh", ["-NoProfile", "-Command",
		". $env:CLUSTER_UTILS; ConvertTo-Json -Compress @($env:RCON_CASES | ConvertFrom-Json | ForEach-Object { $r = Get-RconNotReadyReason $_; if ($null -eq $r) { 'none' } else { $r } })"],
	{ encoding: "utf8", env: { ...process.env, CLUSTER_UTILS: fileURLToPath(new URL("tools/shared/cluster-utils.ps1", repo)), RCON_CASES: JSON.stringify(cases.map(([output]) => output)) } });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout.trim()), cases.map(([, reason]) => reason ?? "none"));
});
