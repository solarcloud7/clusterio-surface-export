import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { changes, selectChecks } from "../../tools/tests/verify.mjs";
import { REPO_ROOT } from "../../tools/shared/seeded-instances.mjs";
import { sourceFiles, sourceIdentity } from "../../tools/shared/verification-evidence.mjs";
import { readRun, recordChecks } from "../../tools/shared/verification-run.mjs";

test("an exited runner without both same-save observations cannot pass verification", async t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = { head: "revision", sourceSha256: "source" };
	await assert.rejects(recordChecks(dir, ["reference"], { reference() {} }, source, () => source));
	const run = readRun(dir);
	assert.equal(run.status, "failed");
	assert.equal(run.checks[0].evidence.verification, "unknown");
});

test("committing a deletion does not make the verified files look different", t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "kept"), "one");
	const identity = listed => sourceIdentity(dir, (_, [verb]) => ({
		stdout: verb === "rev-parse" ? "a".repeat(40) : verb === "ls-files" ? listed.map(f => f + "\0").join("") : "" })).sourceSha256;
	const verified = identity(["kept", "deleted"]);
	assert.equal(verified, identity(["kept"]));
	writeFileSync(join(dir, "kept"), "two");
	assert.notEqual(identity(["kept"]), verified);
});

test("two lanes start after the cheap groups, overlap and leave one complete record", async t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = { head: "revision", sourceSha256: "source" };
	const calls = [];
	const { promise: started, resolve: start } = Promise.withResolvers();
	const plan = ["lint", "west", "north", "east"];
	await recordChecks(dir, plan, {
		lint: async () => { await delay(5); calls.push("lint"); },
		west: async () => { await started; calls.push("west"); },
		north: () => calls.push("north"),
		east: async () => { calls.push("east"); start(); await delay(20); },
	}, source, () => source, true, [["west", "north"], ["east"]]);
	assert.deepEqual(calls, ["lint", "east", "west", "north"]);
	const run = readRun(dir);
	assert.deepEqual([run.status, run.full, run.source], ["passed", true, source]);
	assert.deepEqual(run.checks.map(c => c.name), plan);
	assert.ok(run.checks.every(c => c.status === "passed" && Number.isInteger(c.elapsedMs)));
	await assert.rejects(recordChecks(dir, ["lint", "west"], { lint() { throw new Error("bad style"); }, west() {} },
		source, () => source, false, [["west"]]), /bad style/);
	assert.deepEqual(readRun(dir).checks.map(c => c.status), ["failed", "pending"]);
});

test("a failed Gallery skips the broken case, waits for the other lane and then checks the source", async t => {
	const source = { head: "revision", sourceSha256: "source" };
	for (const [status, late] of [["failed", source], ["source changed", { ...source, sourceSha256: "edited" }], ["source unknown", null]]) {
		const dir = mkdtempSync(join(tmpdir(), "verify-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		let current = source;
		await assert.rejects(recordChecks(dir, ["gallery", "negative", "reference"], {
			gallery() { throw new Error("lost cargo"); },
			negative: () => assert.fail("the broken case needs a passing control"),
			reference: async () => { await delay(20); assert.equal(readRun(dir).status, "incomplete"); current = late; },
		}, source, () => current ?? assert.fail("unreadable"), false, [["gallery", "negative"], ["reference"]]), /lost cargo/);
		const run = readRun(dir);
		assert.equal(run.status, status);
		assert.deepEqual(run.checks.map(c => c.status), ["failed", "pending", "failed"]);
		assert.match(run.checks[0].evidence.reason, /lost cargo/);
		assert.equal(run.checks[2].evidence.verification, "unknown");
	}
});

test("both causes are reported when both lanes fail", async t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const said = t.mock.method(console, "error", () => {});
	const source = { head: "revision", sourceSha256: "source" };
	await assert.rejects(recordChecks(dir, ["west", "east"], {
		west() { throw new Error("lost cargo"); },
		east: async () => { await delay(5); throw new Error("servers left behind"); },
	}, source, () => source, false, [["west"], ["east"]]), /lost cargo/);
	assert.ok(said.mock.calls.some(c => c.arguments.join(" ").includes("servers left behind")));
});

test("a record that is briefly in use is still written, and one that stays blocked fails the run", async t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	const source = { head: "revision", sourceSha256: "source" };
	let blocked = 3;
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		rmSync(dir, { recursive: true, force: true });
	});
	t.mock.method(Atomics, "wait", () => "timed-out");
	const rename = fs.renameSync;
	t.mock.method(fs, "renameSync", (...args) => {
		if (blocked-- > 0) throw Object.assign(new Error("in use"), { code: "EPERM" });
		return rename(...args);
	});
	syncBuiltinESMExports();
	const record = () => recordChecks(dir, ["lint"], { lint() {} }, source, () => source);
	await record();
	assert.equal(readRun(dir).status, "passed");
	blocked = Infinity;
	await assert.rejects(record(), /in use/);
});

test("the review plan includes branch commits, staged removals, local edits and new files", t => {
	const dir = mkdtempSync(join(tmpdir(), "verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=test@example.org",
		"-c", "commit.gpgsign=false", "-c", "core.hooksPath=disabled", ...args], { cwd: dir });
	const write = path => writeFileSync(join(dir, path), path);
	git("init", "-q", "-b", "main");
	write("old.lua");
	write("notes.md");
	git("add", ".");
	git("commit", "-qm", "base");
	git("switch", "-qc", "work");
	write("committed.mjs");
	git("add", ".");
	git("commit", "-qm", "change");
	renameSync(join(dir, "old.lua"), join(dir, "new.md"));
	git("add", "-A");
	writeFileSync(join(dir, "notes.md"), "edit");
	write("new test.mjs");
	writeFileSync(join(dir, ".git/info/exclude"), "report.md");
	write("report.md");
	const files = changes(dir, "main");
	assert.deepEqual(files, ["committed.mjs", "new test.mjs", "new.md", "notes.md", "old.lua"]);
	assert.deepEqual(sourceFiles(dir), files.filter(file => file !== "old.lua"));
	assert.ok(selectChecks(files).includes("lua"));
	assert.throws(() => changes(dir, "no-such-ref"));
});

test("edits to platform-specific contracts select their real execution environment", () => {
	for (const path of ["tests/tools/lineage-seams.test.mjs", "tests/tools/lineage-seams.harness.mjs",
		"tests/tools/lineage-carry.test.mjs", "tests/tools/transaction-log-tools.test.mjs",
		"tools/tests/run-lua-tests.ps1", "tests/lab-gallery/clone-fixture.test.mjs",
		"tools/surface-export/transfer-probe.mjs", "tools/surface-export/platform-transfer.mjs",
		"tests/lab-gallery/fixture-cleanup.mjs"]) {
		assert.ok(selectChecks([path]).includes("lua"), path);
	}
	for (const path of ["tools/tests/measure-rig.ps1", "tools/tests/measure-rig.compose.yml",
		".env.example", "tools/shared/cluster-transport.mjs", "tools/tests/testkit/property-evidence.mjs",
		"tools/tests/testkit/coverage-text.mjs", "tools/shared/verification-run.mjs", "tools/tests/ci-gallery.mjs"]) assert.ok(selectChecks([path]).includes("gallery"), path);
});

test("a tool change runs its contracts without requiring a game, while full checks include both plugins and Lua", () => {
	const tools = selectChecks(["tools/tests/testkit/coverage.mjs"]);
	assert.ok(tools.includes("repository"));
	assert.ok(!tools.includes("lua"));
	assert.deepEqual(selectChecks(["docs/README.md"]), ["repository"]);
	const full = selectChecks([], true);
	for (const name of ["repository", "plugin", "web", "pause", "lua"]) assert.ok(full.includes(name));
});

test("a quick check leaves only the game servers to CI, and never replaces a Gallery run", () => {
	const verify = (...args) => execFileSync(process.execPath, ["tools/tests/verify.mjs", ...args],
		{ cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const { plan } = JSON.parse(verify("--plan", "--all", "--quick"));
	assert.deepEqual(plan, selectChecks([], true).filter(name => !["gallery", "negative", "reference"].includes(name)));
	assert.ok(plan.includes("lua"));
	assert.throws(() => verify("--plan", "--gallery", "--quick"), /Use --gallery alone/);
});

test("the restoration gate and its observer require the real control before the broken case", () => {
	const module = "docker/seed-data/external_plugins/surface_export/module/";
	for (const path of [module + "core/deserializer.lua", module + "core/import-pipeline.lua",
		module + "core/import-completion.lua", module + "export_scanners/source-cargo-integrity.lua",
		"tests/lab-gallery/requirements.json", "tests/lab-gallery/verdict.mjs", "tools/tests/testkit/property-evidence.mjs",
		"tools/tests/ci-gallery.mjs", ".github/workflows/ci.yml"]) {
		assert.deepEqual(selectChecks([path]).slice(-3), ["gallery", "negative", "reference"]);
	}
});
