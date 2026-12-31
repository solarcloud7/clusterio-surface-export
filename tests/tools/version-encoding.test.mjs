import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("plugin stamp test runs without repository-root tools", t => {
	const dir = mkdtempSync(join(tmpdir(), "standalone-plugin-test-"));
	t.after(() => rmSync(dir, { recursive:true, force:true }));
	const source = new URL("../../docker/seed-data/external_plugins/surface_export/", import.meta.url);
	for (const sub of ["module", "scripts", "test"]) mkdirSync(join(dir, sub));
	for (const file of ["package.json", "module/module.json", "module/version.lua", "scripts/release-version.cjs", "test/module-version-stamp.test.cjs"]) {
		copyFileSync(new URL(file, source), join(dir, file));
	}
	// A test runner inside another one runs nothing and still exits 0 unless this is gone.
	const env = {...process.env};
	delete env.NODE_TEST_CONTEXT;
	delete env.NODE_OPTIONS; // CI sets its own reporters there.
	const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/module-version-stamp.test.cjs"], {cwd:dir, encoding:"utf8", env});
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.match(result.stdout, /^# pass 1$/m, "the copied test has to run");
});
