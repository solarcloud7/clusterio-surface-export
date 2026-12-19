import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { referentialIntegrityStatic } from "../../tools/tests/testkit/referential-integrity.mjs";

test("generated reports neither break source references nor satisfy missing ones", t => {
	const root = mkdtempSync(join(tmpdir(), "integrity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (file, text) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	};
	execFileSync("git", ["init", "-q"], { cwd: root });
	put(".gitignore", "/ci-artifacts/\n");
	put("tests/lab-gallery/manifest.json", JSON.stringify({ fixtures: [
		{ id: "cargo", owningRunner: "tests/integration/cargo/run-tests.mjs" },
	] }));
	put("tests/lab-gallery/manifest.mjs", 'const PHYSICAL_READS = new Set(["property"]);');
	put("tests/integration/cargo/run-tests.mjs", "");
	put("README.md", "tests/integration/cargo");
	put("ci-artifacts/handoff.md", "tests/integration/retired");
	put("ci-artifacts/old-save.zip", "");
	put(".gitattributes", "old-save.zip binary");
	const checks = () => referentialIntegrityStatic({ root }).findings.map(f => f.check);
	assert.deepEqual(checks(), ["gitattributesPath"]);
	put("tests/old-save.zip", "");
	assert.deepEqual(checks(), []);
	execFileSync("git", ["add", "tests/integration/cargo/run-tests.mjs"], { cwd: root });
	rmSync(join(root, "tests/integration/cargo/run-tests.mjs"));
	assert.deepEqual(checks(), ["owningRunner", "docTestDirRef"]);
});
