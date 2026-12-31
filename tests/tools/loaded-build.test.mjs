import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { stampModule } from "../../tools/shared/module-build.mjs";
import path from "node:path";
import { developmentExpectation, main, parseArgs, parseProbeReply, PLUGIN_DIR, PROBE, probeLoadedBuilds, remoteExpectation, verdictFor } from "../../tools/clusterio/loaded-build.mjs";

const BUILD = "a".repeat(32);
const OTHER = "b".repeat(32);
const DEV = { version: "1.0.0", buildId: BUILD, source: "fixture" };
function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }
const reply = (version, buildId) => `[info] noise\n${JSON.stringify({ version, buildId })}`;

test("a reply yields a version record only from a JSON line with a release version", () => {
	assert.deepEqual(parseProbeReply(reply("0.13.0-beta.2", BUILD)), { version: "0.13.0-beta.2", buildId: BUILD });
	assert.deepEqual(parseProbeReply(reply("0.0.1-canary.1917", BUILD)), { version: "0.0.1-canary.1917", buildId: BUILD });
	assert.deepEqual(parseProbeReply('{"version":"1.0.0"}'), { version: "1.0.0", buildId: null });
	for (const text of ["", "plugin-missing", '{"buildId":"x"}', '{"version":"1.0"}', "{broken", "[]"]) assert.equal(parseProbeReply(text), null, text);
});

test("verdicts compare only what is expected and never call an uncompared build a match", () => {
	assert.equal(verdictFor({ version: "1.0.0", buildId: BUILD }, DEV).verdict, "MATCH");
	assert.match(verdictFor({ version: "1.0.0", buildId: OTHER }, DEV).detail, /^build b{32}, expected a{32}$/);
	assert.equal(verdictFor({ version: "1.0.1", buildId: BUILD }, DEV).verdict, "MISMATCH");
	assert.equal(verdictFor({ version: "1.0.0", buildId: null }, DEV).verdict, "MISMATCH");
	assert.equal(verdictFor({ error: "RCON failed: x" }, DEV).verdict, "UNREADABLE");
	assert.equal(verdictFor({ version: "1.0.0", buildId: BUILD }, { error: "no label" }).verdict, "UNREADABLE");
	assert.deepEqual(verdictFor({ version: "1.0.0", buildId: OTHER }, { version: "1.0.0" }), { verdict: "MATCH", detail: "version compared" });
	assert.equal(verdictFor({ version: "1.0.0", buildId: BUILD }, { note: "unavailable" }).verdict, "REPORTED");
});

test("the loaded ID only verifies the deployed checkout while its Lua and module metadata still match", t => {
	const checkout = mkdtempSync(path.join(tmpdir(), "loaded-module-"));
	t.after(() => rmSync(checkout, { recursive: true, force: true }));
	const moduleDir = path.join(checkout, PLUGIN_DIR, "module");
	mkdirSync(path.join(moduleDir, "core"), { recursive: true });
	const source = path.join(moduleDir, "core", "restore.lua");
	const metadata = path.join(moduleDir, "module.json");
	writeFileSync(path.join(checkout, PLUGIN_DIR, "package.json"), '{"version":"1.0.0"}');
	writeFileSync(metadata, '{"version":"1.0.0"}');
	writeFileSync(source, "return 1");
	const inspected = [];
	const transport = { docker: args => { inspected.push(args); return `${checkout}\n`; } };
	const expected = () => developmentExpectation(transport);
	assert.match(expected().error, /local-build\.lua/);
	assert.match(expected().error, /module-build\.mjs --stamp/);
	assert.ok(expected().error.includes(JSON.stringify(moduleDir)), expected().error);
	assert.deepEqual(inspected[0].slice(0, 2), ["inspect", "surface-export-controller"]);
	const game = { version: "1.0.0", buildId: stampModule(moduleDir) };
	const check = () => verdictFor(game, expected()).verdict;
	assert.equal(expected().checkout, checkout);
	assert.equal(check(), "MATCH");
	const before = statSync(source);
	writeFileSync(source, "return 2");
	utimesSync(source, before.atime, before.mtime);
	const stale = verdictFor(game, expected());
	assert.equal(stale.verdict, "MISMATCH");
	assert.match(stale.detail, /module-build\.mjs --stamp/);
	assert.match(stale.detail, /restart the instances/);
	assert.ok(stale.detail.includes(JSON.stringify(moduleDir)), stale.detail);
	writeFileSync(source, "return 1");
	assert.equal(check(), "MATCH");
	const moved = path.join(moduleDir, "restore.lua");
	renameSync(source, moved);
	assert.equal(check(), "MISMATCH");
	renameSync(moved, source);
	writeFileSync(metadata, '{"version":"1.0.0","load":[]}');
	assert.equal(check(), "MISMATCH");
	const next = stampModule(moduleDir);
	assert.equal(check(), "MISMATCH");
	game.buildId = next;
	assert.equal(check(), "MATCH");
	stampModule(moduleDir);
	assert.equal(check(), "MISMATCH", "missed restart of identical sources");
	writeFileSync(path.join(moduleDir, "local-build.lua"), 'return "source"');
	assert.equal(check(), "UNREADABLE");
});

test("a missing compose checkout remains unknown", t => {
	assert.match(developmentExpectation({ docker: () => "<no value>\n" }).error, /no compose working_dir label/);
	assert.match(developmentExpectation({ docker: () => { throw new Error("no such container"); } }).error, /cannot read .* label: no such container/);
	const emptyCheckout = mkdtempSync(path.join(tmpdir(), "loaded-empty-"));
	t.after(() => rmSync(emptyCheckout, { recursive: true, force: true }));
	const missingPackage = developmentExpectation({ docker: () => `${emptyCheckout}\n` }).error;
	assert.match(missingPackage, /package\.json/);
	assert.doesNotMatch(missingPackage, /module-build\.mjs --stamp/);
});

test("a remote expectation is the controller's plugin version, or only a note when unavailable", async () => {
	const read = () => ({ url: "https://vm.example/", token: "secret" });
	const asked = [];
	const found = await remoteExpectation("vm", { read, fetchJson: async target => { asked.push(target); return [{ name: "surface_export", version: "1.2.3" }]; } });
	assert.deepEqual(found, { version: "1.2.3", source: "https://vm.example/api/plugins" });
	assert.deepEqual(asked, ["https://vm.example/api/plugins"]);
	const canary = await remoteExpectation("vm", { read, fetchJson: async () => [{ name: "surface_export", version: "0.0.1-canary.1917" }] });
	assert.deepEqual(canary, { version: "0.0.1-canary.1917", source: "https://vm.example/api/plugins" });
	assert.equal(verdictFor({ version: "0.0.1-canary.1917", buildId: null }, { version: "0.0.1-canary.1917" }).verdict, "MATCH");
	const down = await remoteExpectation("vm", { read, fetchJson: async () => { throw new Error("timeout"); } });
	assert.match(down.note, /unavailable \(https:\/\/vm\.example\/api\/plugins: timeout\)/);
	assert.ok(!JSON.stringify(down).includes("secret"));
	assert.match((await remoteExpectation("vm", { read, fetchJson: async () => [] })).note, /lists no surface_export version/);
	const withUser = () => ({ url: "https://admin:hunter2@vm.example/", token: "secret" });
	const fetched = [];
	const stripped = await remoteExpectation("vm", { read: withUser, fetchJson: async target => { fetched.push(target); throw new Error("refused"); } });
	assert.deepEqual(fetched, ["https://vm.example/api/plugins"]);
	assert.ok(!JSON.stringify(stripped).includes("hunter2") && !JSON.stringify(stripped).includes("admin"), JSON.stringify(stripped));
});

function cluster(rows, answer) {
	const calls = [];
	const ctlAsync = async (...args) => {
		calls.push(args);
		if (args[0] === "instance" && args[1] === "list") {
			return `[warn] noise\n${JSON.stringify(rows.map(([id, name, status]) => ({ id, name, status, assignedHost: 1 })))}\n`;
		}
		if (args[0] === "instance" && args[1] === "send-rcon") return answer(args[2], args[3]);
		throw new Error(`unexpected ctl ${args.join(" ")}`);
	};
	return { calls, run: async (_name, fn) => fn({ ctlAsync, rcon: () => assert.fail("instances are probed by id through ctl, not by name") }) };
}

test("each instance is probed by id only while running, and an RCON failure is unreadable, not a mismatch", async () => {
	const answers = {
		"11": () => reply("1.0.0", BUILD),
		"13": () => { throw new Error("clusterioctl instance send-rcon 13: Error sending request: Instance is not running."); },
		"14": () => reply("1.0.0", OTHER),
		"15": () => "",
	};
	const fake = cluster([[11, "up", "running"], [12, "down", "stopped"], [13, "broken", "running"], [14, "old", "running"], [15, "empty", "running"], ["x", "odd", "running"]],
		(id, command) => { assert.equal(command, PROBE); return answers[id](); });
	const report = await probeLoadedBuilds("dev", { run: fake.run, expectFor: () => DEV });
	assert.deepEqual(report.instances.map(entry => [entry.id, entry.name, entry.verdict]),
		[[11, "up", "MATCH"], [12, "down", "UNREADABLE"], [13, "broken", "UNREADABLE"], [14, "old", "MISMATCH"], [15, "empty", "UNREADABLE"], [null, "odd", "UNREADABLE"]]);
	assert.deepEqual(fake.calls[0], ["instance", "list", "--output", "json"]);
	assert.deepEqual(fake.calls.slice(1).map(args => args[2]), ["11", "13", "14", "15"]);
	assert.equal(report.instances[1].detail, "instance stopped, not probed");
	assert.equal(report.instances[2].detail, "RCON failed: clusterioctl instance send-rcon 13: Error sending request: Instance is not running.");
	assert.match(report.instances[5].detail, /no integer id \("x"\), not probed/);
});

test("two instances with one name are probed separately and judged separately", async () => {
	const fake = cluster([[1, "Dev One", "running"], [2, "Dev One", "running"]], id => reply("1.0.0", id === "1" ? BUILD : OTHER));
	const report = await probeLoadedBuilds("dev", { run: fake.run, expectFor: () => DEV });
	assert.deepEqual(report.instances.map(entry => [entry.id, entry.verdict, entry.buildId]), [[1, "MATCH", BUILD], [2, "MISMATCH", OTHER]]);
	const out = sink();
	assert.equal(await main([], { probe: async () => report, out, err: sink() }), 1);
	assert.match(out.text(), /^MATCH +Dev One \(id 1\) \[running\]/m);
	assert.match(out.text(), /^MISMATCH +Dev One \(id 2\) \[running\]/m);
});

test("the exit code is 1 on any mismatch, unreadable instance or empty list, 3 when only reported, and 0 for matches", async () => {
	const report = instances => async () => ({ cluster: "dev", expected: DEV, instances });
	const entry = verdict => ({ id: 1, name: "a", status: "running", version: "1.0.0", buildId: BUILD, verdict, detail: "d" });
	for (const [instances, code] of [[[entry("MATCH")], 0], [[entry("REPORTED")], 3], [[entry("MATCH"), entry("REPORTED")], 3], [[entry("REPORTED"), entry("MISMATCH")], 1], [[entry("MATCH"), entry("MISMATCH")], 1], [[entry("UNREADABLE")], 1], [[], 1]]) {
		const out = sink();
		assert.equal(await main([], { probe: report(instances), out, err: sink() }), code, JSON.stringify(instances));
	}
	const out = sink();
	assert.equal(await main(["--json"], { probe: report([entry("MATCH")]), out, err: sink() }), 0);
	assert.equal(JSON.parse(out.text()).ok, true);
	const err = sink();
	assert.equal(await main([], { probe: async () => { throw new Error("No cluster \"vm\""); }, out: sink(), err }), 1);
	assert.equal(err.text(), "dev: the loaded builds could not be read: No cluster \"vm\"\n");
});

test("arguments select the cluster and output form and reject anything else", async () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", json: false, help: false });
	assert.deepEqual(parseArgs(["--cluster", "vm", "--json"]), { cluster: "vm", json: true, help: false });
	assert.throws(() => parseArgs(["--cluster"]), /needs a value/);
	assert.throws(() => parseArgs(["--write"]), /unsupported argument/);
	const err = sink();
	assert.equal(await main(["--instance", "x"], { probe: async () => assert.fail("no probe on usage errors"), out: sink(), err }), 2);
	assert.match(err.text(), /usage: node tools\/clusterio\/loaded-build\.mjs/);
});
