import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes, selectChecks } from "../../tools/tests/verify.mjs";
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
	const files = changes(dir, "main");
	assert.deepEqual(files, ["committed.mjs", "new test.mjs", "new.md", "notes.md", "old.lua"]);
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
		"tools/shared/verification-run.mjs", "tools/tests/ci-gallery.mjs"]) assert.ok(selectChecks([path]).includes("gallery"), path);
});

test("a tool change runs its contracts without requiring a game, while full checks include both plugins and Lua", () => {
	const tools = selectChecks(["tools/tests/testkit/coverage.mjs"]);
	assert.ok(tools.includes("repository"));
	assert.ok(!tools.includes("lua"));
	assert.deepEqual(selectChecks(["docs/README.md"]), ["integrity"]);
	const full = selectChecks([], true);
	for (const name of ["repository", "plugin", "web", "pause", "lua"]) assert.ok(full.includes(name));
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
