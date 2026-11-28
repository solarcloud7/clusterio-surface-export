import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagePackage } from "../../tools/release/stage-package.mjs";

test("release stage excludes accumulated assets while leaving live cached files intact", t => {
	const root = mkdtempSync(join(tmpdir(), "package-stage-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = join(root, "source"), output = join(root, "stage");
	mkdirSync(join(source, "dist/web/static"), { recursive: true });
	for (const file of ["current.12345678.js", "current.12345678.js.map", "old.87654321.js"])
		writeFileSync(join(source, "dist/web/static", file), file);
	writeFileSync(join(source, "dist/web/manifest.json"), JSON.stringify({ main: "static/current.12345678.js" }));
	writeFileSync(join(source, "dist/web/build-assets.json"), JSON.stringify(["static/current.12345678.js", "static/current.12345678.js.map"]));
	mkdirSync(join(source, "node_modules"));
	stagePackage(source, output);
	assert.deepEqual(readdirSync(join(output, "dist/web/static")).sort(), ["current.12345678.js", "current.12345678.js.map"]);
	assert.equal(existsSync(join(output, "node_modules")), false);
	assert.equal(existsSync(join(source, "dist/web/static/old.87654321.js")), true);
	assert.throws(() => stagePackage(source, output), /must be new/);
	assert.equal(existsSync(join(output, "dist/web/build-assets.json")), true);
	writeFileSync(join(source, "dist/web/build-assets.json"), JSON.stringify(["static/current.12345678.js.map"]));
	assert.throws(() => stagePackage(source, join(root, "unlisted-entry")), /web entry is not in the asset list/);
	writeFileSync(join(source, "dist/web/manifest.json"), JSON.stringify({ main: "static/../escape.js" }));
	writeFileSync(join(source, "dist/web/build-assets.json"), JSON.stringify(["static/../escape.js"]));
	assert.throws(() => stagePackage(source, join(root, "invalid")), /unsafe web asset/);
	writeFileSync(join(source, "dist/web/manifest.json"), JSON.stringify({ "surface_export.js": "static/current.12345678.js" }));
	assert.throws(() => stagePackage(source, join(root, "webpack")), /web entry missing/);
});
