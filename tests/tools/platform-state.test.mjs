import test from "node:test";
import assert from "node:assert/strict";
import { cargoLua, formatReport, localised, main, MAX_LUA_BYTES, parseArgs, platformsLua, readPlatforms, stateName } from "../../tools/surface-export/platform-state.mjs";

function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }

const STATES = [{ name: "waiting_for_departure", value: 0 }, { name: "on_the_path", value: 2 }, { name: "no_path", value: 5 }, { name: "paused", value: 7 }];
const LIST = "name | id | status\n---\nAlpha | 11 | running\nBeta | 22 | running\nGamma | 33 | stopped\n";

function platform(overrides = {}) {
	return { name: "ship", index: 4, surface_index: 9, state: 2, paused: false, connection: "nauvis-vulcanus", distance: 0.25,
		scheduled_for_deletion: 0, schedule: { current: 1, records: [{ station: "vulcanus", temporary: false, wait_conditions: 2 }] }, ...overrides };
}

function fakeRun({ list = LIST, platforms = {}, cargo = {}, calls = [] } = {}) {
	return async (_cluster, fn) => fn({
		ctl: (...args) => { calls.push(["ctl", ...args]); return list; },
		lua: (instance, body) => {
			calls.push(["lua", instance, body]);
			if (body === platformsLua()) {
				const reply = platforms[instance] ?? { success: true, tick: 100, states: STATES, platforms: {} };
				if (reply instanceof Error) throw reply;
				return reply;
			}
			const reply = cargo[instance] ?? { success: true, tick: 101, entities: 3, items: [{ name: "iron-plate", quality: "normal", count: 5 }] };
			if (reply instanceof Error) throw reply;
			return reply;
		},
	});
}

async function runMain(argv, options) {
	const out = sink(), err = sink();
	const code = await main(argv, { out, err, read: (cluster, filters) => readPlatforms(cluster, filters, { run: fakeRun(options) }), write: () => {} });
	return { code, out: out.text(), err: err.text() };
}

test("platform-state arguments: defaults, both spellings, and refusals", () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", instance: null, platform: null, json: false, out: null, help: false });
	assert.deepEqual(parseArgs(["--cluster", "vm", "--instance=Delta", "--platform", "route ship", "--json", "--out", "x.json"]),
		{ cluster: "vm", instance: "Delta", platform: "route ship", json: true, out: "x.json", help: false });
	assert.throws(() => parseArgs(["--instance"]), /--instance needs a value/);
	assert.throws(() => parseArgs(["--instance", "--json"]), /--instance needs a value/);
	assert.throws(() => parseArgs(["--platform="]), /--platform needs a value/);
	assert.throws(() => parseArgs(["--cluster", "a", "--cluster", "b"]), /more than once/);
	assert.throws(() => parseArgs(["--write"]), /unsupported argument: --write/);
});

test("platform-state usage errors exit 2 and --help exits 0", async () => {
	assert.equal((await runMain(["--bogus"])).code, 2);
	const help = await runMain(["--help"]);
	assert.equal(help.code, 0);
	assert.match(help.out, /^usage:/);
});

test("state values map to their defines names, and an unmapped value stays visible", () => {
	assert.equal(stateName(5, STATES), "no_path");
	assert.equal(stateName(0, STATES), "waiting_for_departure");
	assert.equal(stateName(42, STATES), "unknown(42)");
	assert.equal(stateName(undefined, STATES), "unknown");
	assert.equal(stateName(2, {}), "unknown(2)", "an empty Lua table arrives as {}");
});

test("route alert reasons render from a LocalisedString", () => {
	assert.equal(localised(["", "cannot reach ", ["space-location-name.vulcanus"], ": ", "Beta is offline"]), "cannot reach vulcanus: Beta is offline");
	assert.equal(localised("plain"), "plain");
});

test("the Lua bodies are single lines without comments and stay under the RCON budget", () => {
	for (const body of [platformsLua(), cargoLua(123456, 654321)]) {
		assert.ok(!body.includes("\n"));
		assert.ok(!body.includes("--"), "a comment would swallow the rest of a flattened body");
		assert.ok(Buffer.byteLength(body) <= MAX_LUA_BYTES);
		assert.match(body, /^local /);
	}
	assert.match(platformsLua(), /pairs\(defines\.space_platform_state\)/);
	assert.throws(() => cargoLua(0, 1), /Invalid platform index/);
	assert.throws(() => cargoLua(1, "1 end game.print('x')"), /Invalid surface index/);
});

test("a full read reports every running platform with state name, lock, hold, alert and cargo", async () => {
	const calls = [];
	const platforms = { Alpha: { success: true, tick: 100, states: STATES, platforms: [
		platform({ lock: { kind: "transfer", phase: "pre_commit", job_id: "job-7", locked_tick: 50 }, hold: "11:job-3",
			alert: { kind: "no_path", icon: "vulcanus", reason: ["", "cannot reach ", "vulcanus"], platform_name: "ship" } }),
	] }, Beta: { success: true, tick: 200, states: STATES, platforms: {} } };
	const report = await readPlatforms("test", {}, { run: fakeRun({ platforms, calls }) });
	const alpha = report.instances.find(entry => entry.name === "Alpha");
	const [ship] = alpha.platforms;
	assert.equal(ship.state, "on_the_path");
	assert.deepEqual(ship.lock, { kind: "transfer", phase: "pre_commit", jobId: "job-7", lockedTick: 50, expiresTick: null, platformName: null, surfaceIndex: null });
	assert.equal(ship.locked, true);
	assert.equal(ship.destinationHold, "11:job-3");
	assert.equal(ship.routeAlert.reason, "cannot reach vulcanus");
	assert.equal(ship.routeAlert.stale, false);
	assert.deepEqual(ship.schedule, { current: 1, records: [{ station: "vulcanus", temporary: false, waitConditions: 2 }] });
	assert.deepEqual(ship.items, [{ name: "iron-plate", quality: "normal", count: 5 }]);
	assert.equal(ship.entities, 3);
	assert.deepEqual(report.instances.find(entry => entry.name === "Beta").platforms, []);
	assert.ok(calls.some(call => call[0] === "lua" && call[2] === cargoLua(4, 9)), "cargo is counted by integer index and surface");
	assert.ok(!calls.some(call => call[0] === "lua" && call[1] === "Gamma"), "a stopped instance is not queried");
	const lines = formatReport(report).split("\n");
	assert.match(lines[0], /^instance \| tick \| index \| name \| surface \| state +\| paused \| where +\| deletion \| schedule +\| lock +\| hold +\| route alert +\| entities$/);
	assert.match(lines[1], /^-+-\+-/);
	assert.match(lines[2], /^Alpha +\| 100 +\| 4 +\| ship \| 9 +\| on_the_path \| no +\| nauvis-vulcanus 0\.250 \| - +\| @1 1\.vulcanus\[2\] \| transfer pre_commit job job-7 \| 11:job-3 \| no_path: cannot reach vulcanus \| 3$/);
	assert.ok(lines.includes("  Alpha #4 ship: iron-plate 5"));
	assert.ok(lines.includes("Beta (tick 200): no platforms"));
	assert.ok(lines.includes("Gamma: UNAVAILABLE (instance stopped)"));
});

test("an empty instance list is a failure, not an empty success", async () => {
	const result = await runMain([], { list: "" });
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: the controller listed no instances/);
	const named = await runMain(["--platform", "ship"], { list: "" });
	assert.doesNotMatch(named.out, /platform ship not found/);
});

test("a stopped instance makes the run fail rather than succeed empty", async () => {
	const result = await runMain([]);
	assert.equal(result.code, 1);
	assert.match(result.out, /Gamma: UNAVAILABLE \(instance stopped\)/);
	assert.match(result.out, /PROBLEM: Gamma: instance stopped/);
	const only = await runMain(["--instance", "Gamma", "--json"]);
	assert.equal(only.code, 1);
	assert.equal(JSON.parse(only.out).instances[0].observation, "unavailable");
});

test("an unknown instance fails, and an instance id selects too", async () => {
	const missing = await runMain(["--instance", "Nope"]);
	assert.equal(missing.code, 1);
	assert.match(missing.out, /PROBLEM: instance Nope not found/);
	assert.doesNotMatch(missing.out, /platform .* not found/);
	assert.equal((await runMain(["--instance", "22"])).code, 0);
});

test("a named platform found on one instance is absent elsewhere; found nowhere fails", async () => {
	const platforms = { Alpha: { success: true, tick: 100, states: STATES, platforms: [platform()] } };
	const list = "name | id | status\nAlpha | 11 | running\nBeta | 22 | running\n";
	const found = await runMain(["--platform", "ship"], { list, platforms });
	assert.equal(found.code, 0);
	assert.match(found.out, /Beta \(tick 100\): platform ship absent/);
	const nowhere = await runMain(["--platform", "other"], { list, platforms });
	assert.equal(nowhere.code, 1);
	assert.match(nowhere.out, /PROBLEM: platform other not found on any observed instance/);
	const there = await runMain(["--instance", "Beta", "--platform", "ship"], { list, platforms });
	assert.equal(there.code, 1);
	assert.match(there.out, /platform ship not found on Beta/);
});

test("Lua errors and transport failures are reported, never an empty success", async () => {
	const list = "name | id | status\nAlpha | 11 | running\nBeta | 22 | running\n";
	const platforms = { Alpha: { success: false, error: "attempt to index nil" }, Beta: new Error("rcon timeout\nstack") };
	const listing = await runMain(["--json"], { list, platforms });
	assert.equal(listing.code, 1);
	const report = JSON.parse(listing.out);
	assert.deepEqual(report.problems, ["Alpha: platform query failed: attempt to index nil", "Beta: platform query failed: rcon timeout"]);
	assert.ok(report.instances.every(entry => entry.observation === "unavailable" && entry.platforms === undefined));
	const cargo = await runMain([], { list: "name | id | status\nAlpha | 11 | running\n",
		platforms: { Alpha: { success: true, tick: 1, states: STATES, platforms: [platform()] } }, cargo: { Alpha: { success: false, error: "platform 4 on surface 9 is gone" } } });
	assert.equal(cargo.code, 1);
	assert.match(cargo.out, /Alpha #4 ship: UNREADABLE \(cargo count failed: platform 4 on surface 9 is gone\)/);
	const out = sink(), err = sink();
	assert.equal(await main([], { out, err, read: async () => { throw new Error("controller unreachable"); } }), 1);
	assert.match(err.text(), /^dev: controller unreachable/);
});

test("a stale route alert left by a reused platform index is marked", async () => {
	const platforms = { Alpha: { success: true, tick: 1, states: STATES, platforms: [platform({ alert: { kind: "held", reason: "waiting", platform_name: "old ship" } })] } };
	const report = await readPlatforms("test", {}, { run: fakeRun({ list: "name | id | status\nAlpha | 11 | running\n", platforms }) });
	assert.equal(report.instances[0].platforms[0].routeAlert.stale, true);
	assert.match(formatReport(report), /held: waiting \(stale, for old ship\)/);
});

test("--out writes the JSON report", async () => {
	const written = [];
	const out = sink();
	const read = (cluster, filters) => readPlatforms(cluster, filters, { run: fakeRun({ list: "name | id | status\nAlpha | 11 | running\n" }) });
	assert.equal(await main(["--out", "state.json"], { out, err: sink(), read, write: (file, text) => written.push([file, text]) }), 0);
	assert.equal(written[0][0], "state.json");
	assert.equal(JSON.parse(written[0][1]).cluster, "dev");
	assert.match(out.text(), /saved state\.json/);
});
