import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { developmentExpectation, main, parseArgs, parseProbeReply, PLUGIN_DIR, PROBE, probeLoadedBuilds, remoteExpectation, verdictFor } from "../../tools/clusterio/loaded-build.mjs";

const BUILD = "a".repeat(32);
const OTHER = "b".repeat(32);
const DEV = { version: "1.0.0", buildId: BUILD, source: "fixture" };
function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }
const reply = (version, buildId) => `[info] noise\n${JSON.stringify({ version, buildId })}`;

test("the probe sends the same Lua as the deployment check", { skip: spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status !== 0 }, () => {
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", ". $env:VERSION_HELPER; Get-ModuleDeploymentProbe"], { encoding: "utf8",
		env: { ...process.env, VERSION_HELPER: fileURLToPath(new URL("../../tools/shared/version-utils.ps1", import.meta.url)) } });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), PROBE);
});

test("a reply yields a version record only from a JSON line with a release version", () => {
	assert.deepEqual(parseProbeReply(reply("0.13.0-beta.2", BUILD)), { version: "0.13.0-beta.2", buildId: BUILD });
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

test("dev expectations come from the checkout the controller was started from", () => {
	const checkout = path.resolve("/cluster/checkout");
	const files = {
		[path.join(checkout, PLUGIN_DIR, "module", "build-id.lua")]: `return "${BUILD}"\n`,
		[path.join(checkout, PLUGIN_DIR, "package.json")]: '{"version":"1.0.0"}',
	};
	const read = name => { if (!(name in files)) throw new Error(`ENOENT ${name}`); return files[name]; };
	const inspected = [];
	const transport = { docker: args => { inspected.push(args); return `${checkout}\n`; } };
	const expected = developmentExpectation(transport, { read });
	assert.deepEqual([expected.checkout, expected.version, expected.buildId, expected.error], [checkout, "1.0.0", BUILD, undefined]);
	assert.deepEqual(inspected[0].slice(0, 2), ["inspect", "surface-export-controller"]);
	files[path.join(checkout, PLUGIN_DIR, "module", "build-id.lua")] = 'return "source"\n';
	assert.match(developmentExpectation(transport, { read }).error, /holds no deployed build stamp \("source"\)/);
	assert.match(developmentExpectation({ docker: () => "<no value>\n" }, { read }).error, /no compose working_dir label/);
	assert.match(developmentExpectation({ docker: () => { throw new Error("no such container"); } }, { read }).error, /cannot read .* label: no such container/);
});

test("a remote expectation is the controller's plugin version, or only a note when unavailable", async () => {
	const read = () => ({ url: "https://vm.example/", token: "secret" });
	const asked = [];
	const found = await remoteExpectation("vm", { read, fetchJson: async target => { asked.push(target); return [{ name: "surface_export", version: "1.2.3" }]; } });
	assert.deepEqual(found, { version: "1.2.3", source: "https://vm.example/api/plugins" });
	assert.deepEqual(asked, ["https://vm.example/api/plugins"]);
	const down = await remoteExpectation("vm", { read, fetchJson: async () => { throw new Error("timeout"); } });
	assert.match(down.note, /unavailable \(https:\/\/vm\.example\/api\/plugins: timeout\)/);
	assert.ok(!JSON.stringify(down).includes("secret"));
	assert.match((await remoteExpectation("vm", { read, fetchJson: async () => [] })).note, /lists no surface_export version/);
});

function cluster(rows, rcon) {
	return async (_name, fn) => fn({ ctl: () => `name | status\n---\n${rows.map(([name, status]) => `${name} | ${status}`).join("\n")}\n`, rcon });
}

test("each instance is probed only while running and an RCON failure is unreadable, not a mismatch", async () => {
	const probed = [];
	const rcon = (name, command) => {
		probed.push([name, command]);
		if (name === "broken") throw Object.assign(new Error("Command failed"), { stderr: "[error] Error sending request: Instance is not running.\n" });
		if (name === "old") return reply("1.0.0", OTHER);
		if (name === "empty") return "";
		return reply("1.0.0", BUILD);
	};
	const report = await probeLoadedBuilds("dev", { run: cluster([["up", "running"], ["down", "stopped"], ["broken", "running"], ["old", "running"], ["empty", "running"]], rcon), expectFor: () => DEV });
	assert.deepEqual(report.instances.map(entry => [entry.name, entry.verdict]), [["up", "MATCH"], ["down", "UNREADABLE"], ["broken", "UNREADABLE"], ["old", "MISMATCH"], ["empty", "UNREADABLE"]]);
	assert.deepEqual(probed.map(([name]) => name), ["up", "broken", "old", "empty"]);
	assert.ok(probed.every(([, command]) => command === PROBE));
	assert.equal(report.instances[1].detail, "instance stopped, not probed");
	assert.equal(report.instances[2].detail, "RCON failed: [error] Error sending request: Instance is not running.");
});

test("the exit code is 1 on any mismatch, unreadable instance or empty list, and 0 for matches and reports", async () => {
	const report = instances => async () => ({ cluster: "dev", expected: DEV, instances });
	const entry = verdict => ({ name: "a", status: "running", version: "1.0.0", buildId: BUILD, verdict, detail: "d" });
	for (const [instances, code] of [[[entry("MATCH")], 0], [[entry("REPORTED")], 0], [[entry("MATCH"), entry("MISMATCH")], 1], [[entry("UNREADABLE")], 1], [[], 1]]) {
		const out = sink();
		assert.equal(await main([], { probe: report(instances), out, err: sink() }), code, JSON.stringify(instances));
	}
	const out = sink();
	assert.equal(await main(["--json"], { probe: report([entry("MATCH")]), out, err: sink() }), 0);
	assert.equal(JSON.parse(out.text()).ok, true);
	const err = sink();
	assert.equal(await main([], { probe: async () => { throw new Error("No cluster \"vm\""); }, out: sink(), err }), 1);
	assert.match(err.text(), /No cluster "vm"/);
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
