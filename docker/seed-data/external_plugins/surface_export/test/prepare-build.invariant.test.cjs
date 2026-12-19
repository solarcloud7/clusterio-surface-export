"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "..", "scripts", "prepare-build.mjs");
const STAMP = ".prepare-build-stamp";

const madeTrees = [];
after(() => {
	for (const dir of madeTrees) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTree() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-build-inv-"));
	madeTrees.push(dir);
	fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
	fs.mkdirSync(path.join(dir, "web"), { recursive: true });
	fs.mkdirSync(path.join(dir, "dist", "node"), { recursive: true });
	fs.mkdirSync(path.join(dir, "dist", "web"), { recursive: true });
	fs.writeFileSync(path.join(dir, "lib", "a.ts"), "// src\n");
	fs.writeFileSync(path.join(dir, "web", "b.tsx"), "// src\n");
	fs.writeFileSync(path.join(dir, "dist", "node", "index.js"), "// out\n");
	fs.writeFileSync(path.join(dir, "dist", "web", "manifest.json"), "{}\n");
	return dir;
}

function run(dir, ...args) {
	return execFileSync(process.execPath, [SCRIPT, ...args], {
		env: { ...process.env, PREPARE_BUILD_PLUGIN_DIR: dir },
		encoding: "utf8",
	});
}
const decide = (dir) => JSON.parse(run(dir, "--decide"));

test("explicit build wrapper skips root prepare but still stamps explicit build outputs", () => {
	const dir = makeTree();
	const env = { ...process.env, PREPARE_BUILD_PLUGIN_DIR: dir, SE_SKIP_PREPARE: "1" };
	const text = execFileSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
	assert.match(text, /explicit build wrapper owns/);
	assert.equal(fs.existsSync(path.join(dir, "dist/node", STAMP)), false);
	execFileSync(process.execPath, [SCRIPT, "--stamp", "node"], { env });
	assert.equal(fs.existsSync(path.join(dir, "dist/node", STAMP)), true);
});
function stamp(dir, tree, whenMs) {
	run(dir, "--stamp", tree);
	if (whenMs !== undefined) {
		fs.utimesSync(path.join(dir, "dist", tree, STAMP), whenMs / 1000, whenMs / 1000);
	}
}
const setMtime = (file, whenMs) => fs.utimesSync(file, whenMs / 1000, whenMs / 1000);

const NOW = Date.now();
const T = (secondsAgo) => NOW - secondsAgo * 1000;

test("a source edit after a full build is stale again; EQUAL mtimes are stale", () => {
	const dir = makeTree();
	setMtime(path.join(dir, "lib", "a.ts"), T(120));
	setMtime(path.join(dir, "web", "b.tsx"), T(120));
	stamp(dir, "node", T(60));
	stamp(dir, "web", T(60));
	assert.equal(decide(dir).build, false, "baseline: fully built -> skip");

	setMtime(path.join(dir, "lib", "a.ts"), T(30));
	assert.equal(decide(dir).build, true, "a newer source must rebuild");

	setMtime(path.join(dir, "lib", "a.ts"), T(60));
	assert.equal(decide(dir).build, true,
		"an mtime EQUAL to the build stamp must rebuild - coarse timestamps make 'equal' ambiguous, "
		+ "and the safe direction is building");
});
