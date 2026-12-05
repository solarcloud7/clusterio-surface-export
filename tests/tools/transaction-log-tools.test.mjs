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

function run(t, script, { store = null, dockerExit = 0, args = [] } = {}) {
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
 $global:LASTEXITCODE = [int]$env:TXLOG_DOCKER_EXIT
 if ($global:LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine('Error response from daemon: No such container: surface-export-controller')
  return
 }
 Get-Content -LiteralPath $env:TXLOG_STORE
}
$scriptArguments = @(ConvertFrom-Json $env:TXLOG_ARGS)
& $env:TXLOG_SCRIPT @scriptArguments
exit $LASTEXITCODE
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
		{ cwd: root, encoding: "utf8", timeout: 15000,
			env: { ...process.env, TXLOG_SCRIPT: script, TXLOG_STORE: storeFile, TXLOG_CALLS: calls,
				TXLOG_DOCKER_EXIT: String(dockerExit), TXLOG_ARGS: JSON.stringify(args) } });
	const lines = readFileSync(calls, "utf8").trim().split(/\r?\n/).filter(Boolean);
	return { ...result, calls: lines.map(line => JSON.parse(line)) };
}

const readCall = ["exec", paths.transactionLogStore.container, "cat", paths.transactionLogStore.path];

for (const [name, script] of [["list-transaction-logs", listScript], ["get-transaction-log", getScript]]) {
	test(`${name} exits non-zero when the store cannot be read`, { skip: toolSkip }, t => {
		const result = run(t, script, { dockerExit: 1 });
		assert.equal(result.status, 1, result.stderr || result.stdout);
		assert.ok(result.stdout.includes(`Could not read ${paths.transactionLogStore.path} in ${paths.transactionLogStore.container}`),
			result.stdout);
		assert.match(result.stdout, /docker exec exit 1/);
		assert.doesNotMatch(result.stdout, /No transaction logs/);
		assert.deepEqual(result.calls, [readCall]);
	});

	test(`${name} reports a readable empty store with exit 0`, { skip: toolSkip }, t => {
		for (const store of ["[]", "", "\n"]) {
			const result = run(t, script, { store });
			assert.equal(result.status, 0, result.stderr || result.stdout);
			assert.match(result.stdout, /No transaction logs/);
			assert.doesNotMatch(result.stdout, /Could not read/);
			assert.deepEqual(result.calls, [readCall]);
		}
	});
}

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
