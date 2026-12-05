import test from "node:test";
import assert from "node:assert/strict";
import { createClusterTransport } from "../../tools/shared/cluster-transport.mjs";
import { cargoLua, effectiveExpiry, effectivePhase, formatReport, localised, main, MAX_LUA_BYTES, parseArgs, platformsLua, readPlatforms, stateName } from "../../tools/surface-export/platform-state.mjs";

function sink() { const parts = []; return { write: text => parts.push(text), text: () => parts.join("") }; }

const STATES = [{ name: "waiting_for_departure", value: 0 }, { name: "on_the_path", value: 2 }, { name: "no_path", value: 5 }, { name: "paused", value: 7 }];
const LIST = "name | id | status\n---\nAlpha | 11 | running\nBeta | 22 | running\nGamma | 33 | stopped\n";
const TWO = "name | id | status\nAlpha | 11 | running\nBeta | 22 | running\n";
const ONE = "name | id | status\nAlpha | 11 | running\n";

function platform(overrides = {}) {
	return { name: "ship", index: 4, surface_index: 9, state: 2, paused: false, connection: "nauvis-vulcanus", distance: 0.25,
		scheduled_for_deletion: 0, schedule: { current: 1, records: [{ station: "vulcanus", temporary: false, wait_conditions: 2 }] }, holds: {}, ...overrides };
}

function listing(platforms, tick = 100) { return { success: true, tick, states: STATES, platforms }; }

function fakeRun({ list = LIST, platforms = {}, cargo = {}, calls = [] } = {}) {
	return async (_cluster, fn) => fn({
		ctl: (...args) => { calls.push(["ctl", ...args]); return list; },
		lua: () => { throw new Error("a game must be addressed by id through luaById"); },
		luaById: (address, body) => {
			calls.push(["lua", address, body]);
			const reply = body === platformsLua()
				? platforms[address] ?? listing({})
				: cargo[address] ?? { success: true, tick: 101, entities: 3, cargo_pods: 0, items: [{ name: "iron-plate", quality: "normal", count: 5 }] };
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

async function onePlatform(raw) {
	const report = await readPlatforms("test", {}, { run: fakeRun({ list: ONE, platforms: { 11: listing([platform(raw)]) } }) });
	return { report, ship: report.instances[0].platforms[0] };
}

test("platform-state arguments: defaults, both spellings, and refusals", () => {
	assert.deepEqual(parseArgs([]), { cluster: "dev", instance: null, platform: null, cargo: true, json: false, out: null, help: false });
	assert.deepEqual(parseArgs(["--cluster", "vm", "--instance=Delta", "--platform", "route ship", "--no-cargo", "--json", "--out", "x.json"]),
		{ cluster: "vm", instance: "Delta", platform: "route ship", cargo: false, json: true, out: "x.json", help: false });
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
	assert.match(help.out, /--no-cargo skips it/);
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

test("the Lua bodies are single lines without comments, check the module and stay under the RCON budget", () => {
	for (const body of [platformsLua(), cargoLua(123456, 654321)]) {
		assert.ok(!body.includes("\n"));
		assert.ok(!body.includes("--"), "a comment would swallow the rest of a flattened body");
		assert.ok(Buffer.byteLength(body) <= MAX_LUA_BYTES);
	}
	assert.match(platformsLua(), /^if not remote\.interfaces\["surface_export"\] then return \{success = false/);
	assert.match(platformsLua(), /pairs\(defines\.space_platform_state\)/);
	assert.match(cargoLua(1, 1), /e\.type == "cargo-pod"/);
	assert.match(cargoLua(1, 1), /defines\.inventory\.cargo_unit/);
	assert.throws(() => cargoLua(0, 1), /Invalid platform index/);
	assert.throws(() => cargoLua(1, "1 end game.print('x')"), /Invalid surface index/);
});

test("games are addressed by instance id, and duplicate instance names are reported", async () => {
	const calls = [];
	const list = "name | id | status\nTwin | 11 | running\nTwin | 22 | running\n";
	const platforms = { 11: listing([platform({ name: "first" })]), 22: listing([platform({ name: "second" })]) };
	const report = await readPlatforms("test", {}, { run: fakeRun({ list, platforms, calls }) });
	assert.deepEqual([...new Set(calls.filter(call => call[0] === "lua").map(call => call[1]))], ["11", "22"]);
	assert.deepEqual(report.instances.map(entry => [entry.id, entry.platforms[0].name]), [["11", "first"], ["22", "second"]]);
	assert.deepEqual(report.notes, ["instance name Twin is used by ids 11, 22"]);
	assert.match(formatReport(report), /NOTE: instance name Twin is used by ids 11, 22/);
	const ambiguous = await runMain(["--instance", "Twin"], { list, platforms });
	assert.equal(ambiguous.code, 1);
	assert.match(ambiguous.out, /instance Twin is ambiguous: Twin \(11\), Twin \(22\)/);
	const noId = await runMain([], { list: "name | status\nAlpha | running\n" });
	assert.equal(noId.code, 1);
	assert.match(noId.out, /instance Alpha has no numeric id/);
});

test("a game without the surface_export module is unreadable, not an empty success", async () => {
	const result = await runMain([], { list: ONE, platforms: { 11: { success: false, error: "the surface_export module is not loaded in this game" } } });
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: Alpha \(11\): platform query failed: the surface_export module is not loaded in this game/);
});

test("a full read reports state name, lock, holds, alert and cargo", async () => {
	const calls = [];
	const platforms = { 11: listing([
		platform({ state: 5, lock: { identity: "ok", kind: "transfer", job_id: "job-7", locked_tick: 50 }, holds: ["11:job-3", "11:job-4"],
			alert: { kind: "no_path", icon: "vulcanus", reason: ["", "cannot reach ", "vulcanus"], platform_name: "ship", platform_index: 4 } }),
	]), 22: listing({}, 200) };
	const report = await readPlatforms("test", {}, { run: fakeRun({ platforms, calls, cargo: { 11: { success: true, entities: 3, cargo_pods: 1, items: [{ name: "iron-plate", quality: "normal", count: 5 }] } } }) });
	const [ship] = report.instances.find(entry => entry.name === "Alpha").platforms;
	assert.equal(ship.state, "no_path");
	assert.equal(ship.locked, true);
	assert.deepEqual(ship.lock, { identityStatus: "matches", identity: "matches", kind: "transfer", phase: "pre_commit", jobId: "job-7", lockedTick: 50,
		expires: "never (transfer locks do not expire)", platformName: null, surfaceIndex: null, quarantine: null, resolutionRequestId: null });
	assert.deepEqual(ship.destinationHolds, ["11:job-3", "11:job-4"], "every matching hold is reported");
	assert.equal(ship.routeAlert.source, "stored record");
	assert.equal(ship.routeAlert.reason, "cannot reach vulcanus");
	assert.equal(ship.routeAlert.stale, false);
	assert.deepEqual(ship.schedule, { current: 1, records: [{ station: "vulcanus", temporary: false, waitConditions: 2 }] });
	assert.deepEqual(ship.items, [{ name: "iron-plate", quality: "normal", count: 5 }]);
	assert.equal(ship.cargoPods, 1);
	assert.ok(calls.some(call => call[0] === "lua" && call[1] === "11" && call[2] === cargoLua(4, 9)), "cargo is counted by integer index and surface");
	assert.ok(!calls.some(call => call[0] === "lua" && call[1] === "33"), "a stopped instance is not queried");
	const lines = formatReport(report).split("\n");
	assert.match(lines[0], /^instance \| tick \| index \| name \| surface \| state +\| paused \| where +\| deletion \| schedule +\| lock +\| holds +\| stored route alert +\| entities/);
	assert.match(lines[1], /^-+-\+-/);
	assert.match(lines[2], /^Alpha +\| 100 +\| 4 +\| ship \| 9 +\| no_path +\| no +\| nauvis-vulcanus 0\.250 \| - +\| @1 1\.vulcanus\[2\] \| transfer pre_commit job job-7 expires never \(transfer locks do not expire\) \| 11:job-3, 11:job-4 \| no_path: cannot reach vulcanus +\| 3 \(1 cargo pods\)$/);
	assert.ok(lines.includes("  Alpha #4 ship: iron-plate 5"));
	assert.ok(lines.includes("Beta (tick 200): no platforms"));
	assert.ok(lines.includes("Gamma (33): UNAVAILABLE (instance stopped)"));
});

test("a lock whose identity does not match is shown as another platform's lock, never as this one's", async () => {
	const { ship, report } = await onePlatform({ lock: { identity: "uid_differs", kind: "transfer", phase: "committed", job_id: "old", platform_name: "ghost", surface_index: 3 } });
	assert.equal(ship.locked, true, "the module's index lookup still treats the platform as locked");
	assert.equal(ship.lock, null);
	assert.equal(ship.unmatchedLock.identity, "platform identity differs");
	assert.match(formatReport(report), /ANOTHER PLATFORM'S LOCK at this index \(platform identity differs; for ghost surface 3\): transfer committed job old/);
	for (const [code, text] of [["index", "platform index differs"], ["surface", "surface differs"], ["uid_differs", "platform identity differs"]]) {
		const differs = await onePlatform({ lock: { identity: code, kind: "transfer" } });
		assert.equal(differs.ship.lock, null, code);
		assert.equal(differs.ship.unmatchedLock.identityStatus, "differs", code);
		assert.match(formatReport(differs.report), new RegExp(`ANOTHER PLATFORM'S LOCK at this index \\(${text};`), code);
	}
});

test("a lock whose identity cannot be checked stays this index's lock, marked unverified with the reason", async () => {
	for (const [code, reason] of [["no_uid", "lock has no platform identity"], ["uid_unknown", "platform identity unavailable"], ["unreadable", "unreadable lock record"]]) {
		const { ship, report } = await onePlatform({ lock: { identity: code, kind: "startup", locked_tick: 5 } });
		assert.equal(ship.locked, true, code);
		assert.equal(ship.unmatchedLock, null, code);
		assert.equal(ship.lock.identityStatus, "unverified", code);
		assert.equal(ship.lock.identity, `unverified (${reason})`, code);
		const text = formatReport(report);
		assert.match(text, new RegExp(`LOCK AT THIS INDEX, identity unverified \\(${reason}\\): startup`), code);
		assert.doesNotMatch(text, /ANOTHER PLATFORM'S LOCK/, code);
	}
	const matched = await onePlatform({ lock: { identity: "ok", kind: "transfer" } });
	assert.equal(matched.ship.lock.identityStatus, "matches");
	assert.doesNotMatch(formatReport(matched.report), /LOCK AT THIS INDEX|ANOTHER PLATFORM'S LOCK/);
});

test("the real development transport addresses luaById by instance id even when the id equals a seeded host number", () => {
	const calls = [];
	const exec = (program, args) => { calls.push(args); return `${JSON.stringify({ success: true, tick: 1 })}\n`; };
	const transport = createClusterTransport({ exec, hosts: { 1: { instance: "seed-one" }, 2: { instance: "seed-two" } },
		instances: { forHost: () => { throw new Error("a host lookup must not happen"); }, byNameOrId: () => { throw new Error("no lookup"); } } });
	assert.deepEqual(transport.luaById("1", "return {success = true}"), { success: true, tick: 1 });
	assert.equal(calls.length, 1, "no instance or host list is read");
	const at = calls[0].indexOf("send-rcon");
	assert.ok(at > 0);
	assert.equal(calls[0][at + 1], "1", "instance id 1, not host 1's instance");
	assert.match(calls[0][at + 2], /^\/sc local ok,result=pcall\(function\(\) return \{success = true\} end\)/);
	assert.throws(() => transport.lua("1", "return {}"), /a host lookup must not happen/, "the host-number path is unchanged for other callers");
	assert.throws(() => transport.luaById("Dev One", "return {}"), /Not an instance id/);
});

test("lock phase and expiry follow the module's rules", () => {
	assert.equal(effectivePhase({ kind: "transfer" }), "pre_commit");
	assert.equal(effectivePhase({ kind: "export" }), null);
	assert.equal(effectivePhase({ kind: "transfer", phase: "committed" }), "committed");
	assert.equal(effectiveExpiry({ kind: "export", locked_tick: 100 }), 36100);
	assert.equal(effectiveExpiry({ kind: "export", locked_tick: 100, expires_tick: 500 }), 500);
	assert.equal(effectiveExpiry({ kind: "export", locked_tick: 100, job_running: true }), "deferred while its export job runs");
	assert.equal(effectiveExpiry({ kind: "export" }), "never (no locked tick)");
	assert.equal(effectiveExpiry({ kind: "transfer", locked_tick: 100, expires_tick: 200 }), "never (transfer locks do not expire)");
	assert.equal(effectiveExpiry({ kind: "transfer", phase: "committed" }), "never (committed)");
	assert.equal(effectiveExpiry({ kind: "quarantine", locked_tick: 1 }), "never (lock kind does not expire)");
});

test("quarantine owner and resolution request are shown, so a converted lock is not an ownerless transfer lock", async () => {
	const quarantined = await onePlatform({ lock: { identity: "ok", kind: "quarantine", quarantine: { reason: "in_transit", owner_job_id: "job-9", holder_instance_id: 22 } } });
	assert.deepEqual(quarantined.ship.lock.quarantine, { reason: "in_transit", ownerJobId: "job-9", holderInstanceId: 22 });
	assert.match(formatReport(quarantined.report), /quarantine quarantine in_transit owner job job-9 holder 22 expires never \(lock kind does not expire\)/);
	const resolving = await onePlatform({ lock: { identity: "ok", kind: "transfer", phase: "pre_commit", resolution_request_id: "req-1" } });
	assert.equal(resolving.ship.lock.resolutionRequestId, "req-1");
	assert.match(formatReport(resolving.report), /transfer pre_commit resolving req-1 expires never/);
});

test("a stored route alert is stale where the module's refresh would drop or clear it", async () => {
	const alert = { kind: "no_path", reason: "x", platform_name: "ship", platform_index: 4 };
	assert.equal((await onePlatform({ state: 5, alert })).ship.routeAlert.stale, false);
	assert.deepEqual((await onePlatform({ state: 2, alert })).ship.routeAlert.staleReasons, ["platform no longer has no path"]);
	const held = { kind: "held", reason: "waiting", platform_name: "ship", platform_index: 4 };
	assert.equal((await onePlatform({ paused: true, alert: held })).ship.routeAlert.stale, false);
	assert.deepEqual((await onePlatform({ paused: false, alert: held })).ship.routeAlert.staleReasons, ["platform no longer paused"]);
	assert.deepEqual((await onePlatform({ paused: true, scheduled_for_deletion: 900, alert: held })).ship.routeAlert.staleReasons, ["platform scheduled for deletion"]);
	const renamed = await onePlatform({ paused: true, alert: { ...held, platform_name: "old ship" } });
	assert.deepEqual(renamed.ship.routeAlert.staleReasons, ["recorded for old ship"]);
	assert.match(formatReport(renamed.report), /held: waiting \(STALE: recorded for old ship\)/);
});

test("--no-cargo skips the entity scan", async () => {
	const calls = [];
	const report = await readPlatforms("test", { cargo: false }, { run: fakeRun({ list: ONE, platforms: { 11: listing([platform()]) }, calls }) });
	assert.ok(!calls.some(call => call[0] === "lua" && call[2] !== platformsLua()), "only the listing query ran");
	assert.equal(report.instances[0].platforms[0].items, undefined);
	const text = formatReport(report);
	assert.match(text, /cargo not counted \(--no-cargo\)/);
	assert.doesNotMatch(text, /items across/);
});

test("a stopped instance makes the run fail rather than succeed empty", async () => {
	const result = await runMain([]);
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: Gamma \(33\): instance stopped/);
	const only = await runMain(["--instance", "Gamma", "--json"]);
	assert.equal(only.code, 1);
	assert.equal(JSON.parse(only.out).instances[0].observation, "unavailable");
});

test("an empty instance list is a failure, not an empty success", async () => {
	const result = await runMain([], { list: "" });
	assert.equal(result.code, 1);
	assert.match(result.out, /PROBLEM: the controller listed no instances/);
	const named = await runMain(["--platform", "ship"], { list: "" });
	assert.doesNotMatch(named.out, /platform ship not found/);
});

test("an unknown instance fails, and an instance id selects too", async () => {
	const missing = await runMain(["--instance", "Nope"]);
	assert.equal(missing.code, 1);
	assert.match(missing.out, /PROBLEM: instance Nope not found/);
	assert.doesNotMatch(missing.out, /platform .* not found/);
	assert.equal((await runMain(["--instance", "22"])).code, 0);
});

test("a named platform found on one instance is absent elsewhere; found nowhere fails", async () => {
	const platforms = { 11: listing([platform()]) };
	const found = await runMain(["--platform", "ship"], { list: TWO, platforms });
	assert.equal(found.code, 0);
	assert.match(found.out, /Beta \(tick 100\): platform ship absent/);
	const nowhere = await runMain(["--platform", "other"], { list: TWO, platforms });
	assert.equal(nowhere.code, 1);
	assert.match(nowhere.out, /PROBLEM: platform other not found on any observed instance/);
	const there = await runMain(["--instance", "Beta", "--platform", "ship"], { list: TWO, platforms });
	assert.equal(there.code, 1);
	assert.match(there.out, /platform ship not found on Beta/);
});

test("Lua errors and transport failures are reported, never an empty success", async () => {
	const platforms = { 11: { success: false, error: "attempt to index nil" }, 22: new Error("rcon timeout\nstack") };
	const listed = await runMain(["--json"], { list: TWO, platforms });
	assert.equal(listed.code, 1);
	const report = JSON.parse(listed.out);
	assert.deepEqual(report.problems, ["Alpha (11): platform query failed: attempt to index nil", "Beta (22): platform query failed: rcon timeout"]);
	assert.ok(report.instances.every(entry => entry.observation === "unavailable" && entry.platforms === undefined));
	const cargo = await runMain([], { list: ONE, platforms: { 11: listing([platform()]) }, cargo: { 11: { success: false, error: "platform 4 on surface 9 is gone" } } });
	assert.equal(cargo.code, 1);
	assert.match(cargo.out, /Alpha #4 ship: UNREADABLE \(cargo count failed: platform 4 on surface 9 is gone\)/);
	const out = sink(), err = sink();
	assert.equal(await main([], { out, err, read: async () => { throw new Error("controller unreachable"); } }), 1);
	assert.match(err.text(), /^dev: controller unreachable/);
});

test("--out writes the JSON report", async () => {
	const written = [];
	const out = sink();
	const read = (cluster, filters) => readPlatforms(cluster, filters, { run: fakeRun({ list: ONE }) });
	assert.equal(await main(["--out", "state.json"], { out, err: sink(), read, write: (file, text) => written.push([file, text]) }), 0);
	assert.equal(written[0][0], "state.json");
	assert.equal(JSON.parse(written[0][1]).cluster, "dev");
	assert.match(out.text(), /saved state\.json/);
});
