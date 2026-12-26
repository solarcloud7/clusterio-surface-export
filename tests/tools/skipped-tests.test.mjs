import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxTests, noUnlistedSkips } from "../../tools/tests/skipped-tests.mjs";
import { selectChecks } from "../../tools/tests/verify.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const online = "tests/tools/online-players.test.mjs";

function run(place, files, cwd = repo) {
	const env = { ...process.env, SE_TEST_PLACE: place };
	// A test runner inside another one runs nothing unless this is gone.
	for (const name of ["NODE_TEST_CONTEXT", "NODE_OPTIONS", "SE_TEST_LUA"]) delete env[name];
	const result = spawnSync(process.execPath, ["--test", ...noUnlistedSkips, files], { cwd, encoding: "utf8", env });
	return { status: result.status, output: result.stdout + result.stderr };
}

function fixture(t, source) {
	const dir = mkdtempSync(join(tmpdir(), "skipped-tests-"));
	// Windows can keep the folder of a program that has just ended for a moment.
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
	writeFileSync(join(dir, "a.test.mjs"), `import test from "node:test";\ntest("runs", () => {});\n${source}\n`);
	return dir;
}

test("the Linux part finds every test that needs Lua or a POSIX shell, and a change to one selects it", () => {
	const found = linuxTests();
	for (const name of ["tests/tools/probe-transfer.test.mjs", "tests/lab-gallery/clone-fixture.test.mjs", "tests/tools/lineage-carry.test.mjs",
		"tests/tools/lineage-seams.test.mjs", "tests/tools/transaction-log-tools.test.mjs", online]) assert.ok(found.includes(name), name);
	for (const file of [...found, "tools/clusterio/online-players.mjs", "tools/clusterio/run-lua.mjs", "tools/shared/remote-cluster.mjs",
		"tools/shared/cluster-instances.mjs", "tools/shared/cluster-transport.mjs", "tools/shared/cluster-paths.json",
		"tools/tests/skipped-tests.mjs"]) {
		assert.ok(selectChecks([file]).includes("lua"), file);
	}
});

test("a test that skips itself for a missing tool fails the run in CI and names the test and its reason", t => {
	const dir = fixture(t, 'test("needs a tool", { skip: "Lua unavailable" }, () => {});\ntest("no reason", { skip: true }, () => {});');
	const { status, output } = run("ci", "*.test.mjs", dir);
	assert.equal(status, 1, output);
	assert.match(output, /✖ needs a tool \(.*a\.test\.mjs\)\s+Error: .*Lua unavailable/);
	assert.match(output, /✖ no reason \(.*a\.test\.mjs\)\s+Error: .*no reason given/);
	assert.doesNotMatch(output, /✖ runs/);
});

test("a run without a skipped test passes everywhere, and a run that found no test never does", t => {
	const dir = fixture(t, "");
	for (const place of ["ci", "local", "linux part"]) {
		assert.deepEqual([place, run(place, "*.test.mjs", dir).status], [place, 0]);
		const empty = run(place, "nothing-*.test.mjs", dir);
		assert.deepEqual([place, empty.status], [place, 1]);
		assert.match(empty.output, /no test ran/);
	}
	assert.notEqual(run("somewhere", "*.test.mjs", dir).status, 0, "an unknown place has no list");
});

test("outside CI a Lua test may be skipped only when the Linux part runs its file", t => {
	const listed = run("local", online);
	assert.equal(listed.status, 0, listed.output);
	assert.match(listed.output, /Skipped here: 1\. They run in the Linux part of npm run verify/);
	assert.equal(run("ci", online).status, 1, "the same skip in CI");
	assert.equal(run("linux part", online).status, 1, "the same skip in the Linux part");
	const lost = run("local", "*.test.mjs", fixture(t, 'test("a new Lua test", { skip: "Lua unavailable" }, () => {});'));
	assert.equal(lost.status, 1, lost.output);
});

test("the Linux part leaves PowerShell tests to the run beside it, and every other run needs PowerShell", t => {
	const dir = fixture(t, 'test("a PowerShell tool", { skip: "requires pwsh" }, () => {});');
	assert.deepEqual(["linux part", "local", "ci"].map(place => run(place, "*.test.mjs", dir).status), [0, 1, 1]);
});
