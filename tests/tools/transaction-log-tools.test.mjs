import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const listScript = fileURLToPath(new URL("../../tools/surface-export/list-transaction-logs.ps1", import.meta.url));
const getScript = fileURLToPath(new URL("../../tools/surface-export/get-transaction-log.ps1", import.meta.url));
const paths = JSON.parse(readFileSync(new URL("../../tools/shared/cluster-paths.json", import.meta.url), "utf8"));
const toolSkip = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
	{ stdio: "ignore" }).status === 0 ? false : "requires pwsh";

function entry(index) {
	const startedAt = 1785605845464 + index * 60000;
	return { transferId: `fixture-transfer-${String(index).padStart(2, "0")}`,
		transferInfo: { platformName: `platform-${index}`, status: "completed", startedAt, completedAt: startedAt + 1500,
			sourceInstanceId: 1, targetInstanceId: 2 },
		events: [] };
}

const { container, path: storePath } = paths.transactionLogStore;
const probeCall = ["exec", container, "sh", "-c", "test -e \"$1\" || exit 3", "sh", storePath];
const readCall = ["exec", container, "cat", storePath];
const ABSENT_EXIT = 3;
const absentWording = /the store file does not exist at \S+ in \S+; the controller creates it when it records its first transfer/;
const emptyWording = /holds 0 stored transfers/;

function run(t, script, { store = null, probeExit = 0, catExit = 0, args = [] } = {}) {
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "transaction-log-tools-")));
	assert.ok(root.startsWith(realpathSync.native(tmpdir()) + path.sep));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const storeFile = path.join(root, "store.json");
	const calls = path.join(root, "calls.jsonl");
	writeFileSync(storeFile, store ?? "");
	writeFileSync(calls, "");
	const command = `
function global:docker {
 ConvertTo-Json -InputObject @($args) -Compress | Add-Content -LiteralPath $env:TXLOG_CALLS
 $exit = if ($args[2] -eq 'cat') { [int]$env:TXLOG_CAT_EXIT } else { [int]$env:TXLOG_PROBE_EXIT }
 $global:LASTEXITCODE = $exit
 if ($exit -ne 0) {
  [Console]::Error.WriteLine('Error response from daemon: No such container: surface-export-controller')
  return
 }
 if ($args[2] -eq 'cat') { Get-Content -LiteralPath $env:TXLOG_STORE }
}
$scriptArguments = @(ConvertFrom-Json $env:TXLOG_ARGS)
& $env:TXLOG_SCRIPT @scriptArguments
exit $LASTEXITCODE
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
		{ cwd: root, encoding: "utf8", timeout: 15000,
			env: { ...process.env, TXLOG_SCRIPT: script, TXLOG_STORE: storeFile, TXLOG_CALLS: calls,
				TXLOG_PROBE_EXIT: String(probeExit), TXLOG_CAT_EXIT: String(catExit), TXLOG_ARGS: JSON.stringify(args) } });
	const lines = readFileSync(calls, "utf8").trim().split(/\r?\n/).filter(Boolean);
	return { ...result, calls: lines.map(line => JSON.parse(line)) };
}

for (const [name, script] of [["list-transaction-logs", listScript], ["get-transaction-log", getScript]]) {
	test(`${name} exits 1 when the controller cannot be asked for the store file`, { skip: toolSkip }, t => {
		for (const probeExit of [1, 125, 126, 127, 137]) {
			const result = run(t, script, { probeExit });
			assert.equal(result.status, 1, `${probeExit}: ${result.stderr || result.stdout}`);
			assert.ok(result.stdout.includes(`Could not look for ${storePath} in ${container}`), result.stdout);
			assert.match(result.stdout, new RegExp(`docker exec exit ${probeExit}\\b`));
			assert.doesNotMatch(result.stdout, /No transaction logs/);
			assert.deepEqual(result.calls, [probeCall]);
		}
	});

	test(`${name} exits 1 when the store file exists but cannot be read`, { skip: toolSkip }, t => {
		const result = run(t, script, { catExit: 1 });
		assert.equal(result.status, 1, result.stderr || result.stdout);
		assert.ok(result.stdout.includes(`Could not read ${storePath} in ${container}`), result.stdout);
		assert.match(result.stdout, /docker exec exit 1\b/);
		assert.doesNotMatch(result.stdout, /No transaction logs/);
		assert.deepEqual(result.calls, [probeCall, readCall]);
	});

	test(`${name} reports a readable empty store with exit 0`, { skip: toolSkip }, t => {
		for (const store of ["[]", "", "\n"]) {
			const result = run(t, script, { store });
			assert.equal(result.status, 0, result.stderr || result.stdout);
			assert.match(result.stdout, emptyWording);
			assert.doesNotMatch(result.stdout, absentWording);
			assert.doesNotMatch(result.stdout, /Could not/);
			assert.deepEqual(result.calls, [probeCall, readCall]);
		}
	});

	test(`${name} exits 1 for a store that is not a complete JSON array`, { skip: toolSkip }, t => {
		const first = JSON.stringify(entry(0));
		const second = JSON.stringify(entry(1));
		for (const store of [`[${first},${second}`, `[${first},${second.slice(0, 40)}`, first, "null", "{}"]) {
			const result = run(t, script, { store });
			assert.equal(result.status, 1, `${store.slice(0, 30)}: ${result.stdout}`);
			assert.ok(result.stdout.includes(`store at ${storePath} in ${container} is not a JSON array`), result.stdout);
			assert.doesNotMatch(result.stdout, /Showing all|No transaction logs|Platform:/);
			assert.deepEqual(result.calls, [probeCall, readCall]);
		}
	});

	test(`${name} reports an absent store file as no transfer recorded yet with exit 0`, { skip: toolSkip }, t => {
		const result = run(t, script, { probeExit: ABSENT_EXIT });
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.match(result.stdout, absentWording);
		assert.doesNotMatch(result.stdout, /because/);
		assert.doesNotMatch(result.stdout, emptyWording);
		assert.doesNotMatch(result.stdout, /Could not/);
		assert.deepEqual(result.calls, [probeCall]);
	});
}

test("get-transaction-log keeps exit 1 for a named transfer when the store file is absent", { skip: toolSkip }, t => {
	const result = run(t, getScript, { probeExit: ABSENT_EXIT, args: ["fixture-transfer-00"] });
	assert.equal(result.status, 1, result.stderr || result.stdout);
	assert.match(result.stdout, /Transfer ID not found: fixture-transfer-00/);
	assert.match(result.stdout, absentWording);
	assert.deepEqual(result.calls, [probeCall]);
});

test("list-transaction-logs states the number of transfers it lists", { skip: toolSkip }, t => {
	for (const count of [1, 12]) {
		const result = run(t, listScript, { store: JSON.stringify(Array.from({ length: count }, (_, i) => entry(i))) });
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.doesNotMatch(result.stdout, /last 10/);
		assert.match(result.stdout, new RegExp(`Showing all ${count} stored transfers?:`));
		assert.equal(result.stdout.match(/fixture-transfer-\d\d/g).length, count);
	}
});

test("get-transaction-log shows the latest stored transfer", { skip: toolSkip }, t => {
	const result = run(t, getScript, { store: JSON.stringify([entry(0), entry(1)]) });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /Platform:\s+platform-1/);
});

test("get-transaction-log prints missing actual counts as unknown and a measured absence as zero", { skip: toolSkip }, t => {
	const show = actual => {
		const validation = { itemCountMatch: false, fluidCountMatch: false, expectedItemCounts: { "iron-plate": 81 },
			expectedFluidCounts: { "water@15C": 100, "fusion-plasma@1000000C": 500 }, ...actual };
		const result = run(t, getScript, { store: JSON.stringify([{ ...entry(0), summary: { result: "FAILED", validation } }]) });
		assert.equal(result.status, 0, result.stderr || result.stdout);
		return result.stdout;
	};
	const missing = show({ measurementAvailable: false });
	for (const row of [/Items: match=unknown/, /Fluids: match=unknown/, /Entities: unknown/]) assert.match(missing, row);
	for (const row of [/iron-plate +81 +unknown +unknown/, /water@15C +100 +unknown +unknown/,
		/fusion-plasma +500 +unknown +unknown/, /fusion-plasma@1000000C +500 +unknown/]) assert.match(missing, row);
	const measured = show({ entityCount: 7, actualItemCounts: {}, actualFluidCounts: { "water@15C": 100 } });
	for (const row of [/Items: match=False/, /Fluids: match=False/, /Entities: 7/]) assert.match(measured, row);
	for (const row of [/iron-plate +81 +0 +-81/, /water@15C +100 +100 +OK/, /fusion-plasma +500 +0 +-500/]) assert.match(measured, row);
	assert.doesNotMatch(measured, /unknown/);
});

test("get-transaction-log prints the fluid loss that the Lua validator measured", { skip: toolSkip }, t => {
	const validation = { totalExpectedFluids: 100, totalActualFluids: 95, fluidReconciliation: { rawFluidDelta: -5,
		reconciledLoss: 5, lowTempLoss: 5, highTempReconciledLoss: 0, fluidPreservedPct: 95 } };
	const events = [{ eventType: "validation_failed", message: "", timestamp: "2026-01-01T00:00:00.000Z", validation }];
	const result = run(t, getScript, { store: JSON.stringify([{ ...entry(0), events, summary: { result: "FAILED", validation } }]) });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /95% preserved \(loss=5\)/);
	assert.match(result.stdout, /Fluid Loss: reconciled=-5 \(low-temp=-5,/);
});

test("the store-file probe exits 0 for a present file and 3 for an absent one", { skip: spawnSync("sh", ["-c", "exit 0"]).status === 0 ? false : "requires sh" }, t => {
	const source = readFileSync(new URL("../../tools/shared/cluster-utils.ps1", import.meta.url), "utf8");
	const probe = source.match(/^\$script:StoreFileAbsentProbeScript = '([^']+)'\r?$/m)?.[1];
	assert.equal(probe, probeCall[4]);
	assert.match(source, new RegExp(`^\\$script:StoreFileAbsentExit = ${ABSENT_EXIT}\\r?$`, "m"));
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "transaction-log-probe ")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const present = path.join(root, "store file.json");
	writeFileSync(present, "[]");
	assert.equal(spawnSync("sh", ["-c", probe, "sh", present]).status, 0);
	assert.equal(spawnSync("sh", ["-c", probe, "sh", path.join(root, "absent.json")]).status, ABSENT_EXIT);
});
