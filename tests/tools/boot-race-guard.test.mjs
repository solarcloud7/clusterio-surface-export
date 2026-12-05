import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const skip = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status !== 0;
const UTILS = fileURLToPath(new URL("../../tools/shared/cluster-utils.ps1", import.meta.url));
const STARTED_AT = "2026-12-05T13:48:56.290345333Z";
const OLD_BOOT = [
	"2026-12-05T02:52:14Z started (pid 1, host clusterio-host-1/1048510158)",
	"2026-12-05T02:52:15Z handshake confirmed at 1796434335000 — checking for instances started before it",
	"2026-12-05T02:52:22Z complete",
	"2026-12-05T02:52:22Z derived control config removed",
];
const THIS_BOOT = [
	"2026-12-05T13:48:59Z started (pid 1, host clusterio-host-1/1048510158)",
	"2026-12-05T13:48:59Z control config present (rewritten controller_url -> http://clusterio-controller:8080/) — waiting for controller to report this host connected",
	"2026-12-05T13:49:00Z handshake confirmed at 1796478540450 — checking for instances started before it",
	"2026-12-05T13:49:00Z 'Dev One' started before the handshake — restarting it so plugins register",
];
const FINISHED = [
	"2026-12-05T13:49:08Z 'Dev One' restarted after handshake",
	"2026-12-05T13:49:08Z complete",
	"2026-12-05T13:49:08Z derived control config removed",
];
const lines = (...parts) => parts.flat().join("\n");

function wait(polls, { exit = 0 } = {}) {
	const command = `
$ErrorActionPreference = 'Stop'
. $env:CLUSTER_UTILS
$global:calls = [Collections.Generic.List[string]]::new()
$global:polls = [Collections.Generic.List[string]]::new([string[]]@(ConvertFrom-Json $env:GUARD_POLLS))
$global:clock = [datetime]'2026-12-05T13:49:00'
function Get-Date { $global:clock = $global:clock.AddSeconds(5); return $global:clock }
function Start-Sleep {}
function docker {
 $global:calls.Add(($args | ForEach-Object { "$_" }) -join ' '); $global:LASTEXITCODE = 0
 if ($args[0] -eq 'inspect') { return $env:GUARD_STARTED_AT }
 $global:LASTEXITCODE = [int]$env:GUARD_EXIT
 $text = $global:polls[0]
 if ($global:polls.Count -gt 1) { $global:polls.RemoveAt(0) }
 if ($text) { return @($text -split "\`n") }
}
$result = $null; $failure = $null
try { $result = Wait-BootRaceGuard -Container surface-export-host-1 -TimeoutSec 60 *>&1 | Select-Object -Last 1 } catch { $failure = $_.Exception.Message }
@{ state = $result.State; detail = $result.Detail; error = $failure; calls = @($global:calls) } | ConvertTo-Json -Compress -Depth 4
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", command], { encoding: "utf8", timeout: 60_000,
		env: { ...process.env, CLUSTER_UTILS: UTILS, GUARD_POLLS: JSON.stringify(polls), GUARD_STARTED_AT: STARTED_AT, GUARD_EXIT: String(exit) } });
	assert.equal(result.status, 0, result.stderr);
	const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	return { ...parsed, reads: parsed.calls.filter(call => call.startsWith("exec surface-export-host-1 sh -c ")).length };
}

test("the wait ends at this boot's barrier line and reports what the guard restarted", { skip }, () => {
	const result = wait([lines(OLD_BOOT, THIS_BOOT, FINISHED)]);
	assert.equal(result.error, null);
	assert.equal(result.state, "done");
	assert.equal(result.detail, "finished at 2026-12-05T13:49:08Z and restarted Dev One");
	assert.equal(result.reads, 1);
	assert.ok(result.calls[0].startsWith("inspect --format {{.State.StartedAt}} surface-export-host-1"), result.calls[0]);
});

test("an older boot's barrier does not end the wait; this boot's guard is waited for", { skip }, () => {
	const result = wait([lines(OLD_BOOT), lines(OLD_BOOT, THIS_BOOT), lines(OLD_BOOT, THIS_BOOT, FINISHED)]);
	assert.equal(result.error, null);
	assert.equal(result.state, "done");
	assert.equal(result.reads, 3);
});

test("only an older boot's barrier until the budget runs out fails, naming the container and boot", { skip }, () => {
	const result = wait([lines(OLD_BOOT)]);
	assert.match(result.error || "", /^surface-export-host-1's boot-race guard did not finish within 60s of the container start at 2026-12-05T13:48:56\.290345333Z: no guard start recorded for the boot at 2026-12-05T13:48:56Z$/);
	assert.ok(result.reads > 1 && result.reads < 20, String(result.reads));
});

test("a guard that started this boot but never logs its barrier times out with its last entry", { skip }, () => {
	const result = wait([lines(OLD_BOOT, THIS_BOOT)]);
	assert.match(result.error || "", /did not finish within 60s .*guard still running; last entry '2026-12-05T13:49:00Z 'Dev One' started before the handshake/);
});

test("an instance the guard could not stop fails the wait even though the barrier was logged", { skip }, () => {
	const result = wait([lines(OLD_BOOT, THIS_BOOT, "2026-12-05T13:50:30Z 'Dev One' did not stop within the wait budget — leaving it as-is", FINISHED)]);
	assert.match(result.error || "", /^surface-export-host-1's boot-race guard did not confirm its instances restarted after the host handshake \(.*'Dev One' did not stop within the wait budget.*\)\. Those instances may be running without their plugins registered\.$/);
	assert.equal(result.reads, 1);
});

test("a guard that skipped this boot fails the wait", { skip }, () => {
	const result = wait([lines(OLD_BOOT, THIS_BOOT.slice(0, 2), "2026-12-05T13:52:59Z host never reported connected within the deadline — skipping", "2026-12-05T13:52:59Z derived control config removed")]);
	assert.match(result.error || "", /did not confirm its instances restarted .*host never reported connected within the deadline — skipping/);
});

test("a host whose entrypoint has no guard is not waited for", { skip }, () => {
	const result = wait(["no-boot-race-guard"]);
	assert.equal(result.error, null);
	assert.equal(result.state, "absent");
	assert.equal(result.reads, 1);
});

test("a missing or unreadable log is polled until the budget, not taken as finished", { skip }, () => {
	const missing = wait([""]);
	assert.match(missing.error || "", /did not finish within 60s .*no guard start recorded/);
	const unreadable = wait(["Error response from daemon: container is restarting"], { exit: 1 });
	assert.match(unreadable.error || "", /did not finish within 60s .*guard log unreadable \(exit 1\): Error response from daemon: container is restarting$/);
	assert.ok(unreadable.reads > 1);
});
