import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../tools/tests/testkit/cli.mjs", import.meta.url));

test("offline coverage produces a usable checklist from the checked-in API and triage decisions", t => {
	const dir = mkdtempSync(join(tmpdir(), "sx-coverage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const md = join(dir, "checklist.md");
	const json = join(dir, "report.json");
	const result = spawnSync(process.execPath, [cli, "coverage", "--md", md, "--json", json],
		{ encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(readFileSync(json, "utf8"));
	assert.equal(report.mode, "offline");
	const checklist = readFileSync(md, "utf8");
	for (const name of ["LuaEntity", "LuaSpacePlatform"]) {
		assert.ok(report.byClass.some(c => c.className === name && c.writable > 0), name);
		assert.ok(checklist.includes(name), name);
	}
});
