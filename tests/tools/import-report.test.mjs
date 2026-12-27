import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST = path.resolve(ROOT, process.env.SE_PLUGIN_DIST || "docker/seed-data/external_plugins/surface_export/dist/node");

// What the game sends although nothing in the plugin reads it, and what it is for.
const ONLY_SENT = {
	job_id: "names the job inside the game",
	"metrics.belt_restore_batches": "for the log of the server", "metrics.belt_max_batch_work": "for the log of the server",
	"metrics.belt_networks": "for the log of the server",
};

/** Notes every field that is asked for. */
const watched = (value, prefix, read) => value && new Proxy(value, { get(target, key) {
	if (typeof key === "string" && key !== "toJSON") read.add(prefix + key);
	return target[key];
} });

test("the report of the game about an import and the code that reads it name the same fields", async t => {
	const binary = process.env.SE_TEST_LUA;
	if (!binary) return t.skip("set SE_TEST_LUA (CI runs this on Lua 5.2 after building the plugin)");
	const require = createRequire(import.meta.url);
	const { InstancePlugin } = require(path.join(DIST, "instance.js"));
	const { buildImportMetrics } = require(path.join(DIST, "helpers.js"));
	const { readImportReport } = require(path.join(DIST, "lib", "transfers", "import-report.js"));
	const run = spawnSync(binary, ["tests/lua/harness/import-report.lua"], { cwd: ROOT, encoding: "utf8", timeout: 20000 });
	assert.equal(run.status, 0, run.stderr || run.stdout);
	const reports = Object.fromEntries(run.stdout.trim().split("\n").map(line => JSON.parse(line)).map(({ name, report }) => [name, report]));
	assert.deepEqual(Object.keys(reports), ["good upload", "refused upload", "good transfer", "refused transfer", "failed setup",
		"failed setup of a restored copy", "good restored copy"]);

	const sent = new Set(), read = new Set(), events = {};
	for (const [name, report] of Object.entries(reports)) {
		for (const field of Object.keys(report)) sent.add(field);
		for (const field of Object.keys(report.metrics ?? {})) sent.add(`metrics.${field}`);
		const instance = Object.create(InstancePlugin.prototype);
		instance.logger = { info() {}, verbose() {}, warn() {}, error() {} };
		instance.instance = { id: 2, sendTo: async (_target, message) => { (events[name] ??= []).push(message); } };
		await instance.handleImportCompleteValidation(watched(report, "", read));
		const { event } = readImportReport(report, 2);
		buildImportMetrics(watched(event.metrics, "metrics.", read));
		if (report.metrics) assert.deepEqual(Object.keys(event.metrics).sort(), Object.keys(report.metrics).sort(), `${name}: a measurement is lost on the way`);
	}
	assert.deepEqual([...read].filter(field => !sent.has(field)).sort(), [], "read, but the game never sends it");
	assert.deepEqual([...sent].filter(field => !read.has(field)).sort(), Object.keys(ONLY_SENT).sort(), "sent, but nothing reads it");

	const outcome = name => events[name].find(message => "success" in message);
	assert.deepEqual(Object.keys(reports).map(name => [name, outcome(name).success]), [["good upload", true], ["refused upload", false],
		["good transfer", true], ["refused transfer", false], ["failed setup", false],
		["failed setup of a restored copy", false], ["good restored copy", true]]);
	assert.deepEqual([outcome("good restored copy").operationId, outcome("failed setup of a restored copy").operationId], ["import:upload", "import:upload"]);
	assert.match(outcome("refused upload").error, /at items: 4 iron plates are missing.*the platform is held/);
	assert.match(outcome("failed setup").error, /at setup: the schedule was refused/);
	assert.deepEqual([outcome("good upload").durationTicks, outcome("good upload").entityCount], [300, 12]);
	assert.equal(events["good upload"].find(message => "forceName" in message).forceName, "enemy", "the page refreshes the ships of the wrong force");
});
