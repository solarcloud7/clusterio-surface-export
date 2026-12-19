import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes, selectChecks } from "../../tools/tests/verify.mjs";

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

test("a tool change runs its contracts without requiring a game, while full checks include both plugins and Lua", () => {
	const tools = selectChecks(["tools/tests/testkit/coverage.mjs"]);
	assert.ok(tools.includes("repository"));
	assert.ok(!tools.includes("lua"));
	assert.deepEqual(selectChecks(["docs/README.md"]), ["integrity"]);
	const full = selectChecks([], true);
	for (const name of ["repository", "plugin", "web", "pause", "lua"]) assert.ok(full.includes(name));
});
