import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
	CARGO, EXIT_FAIL, EXIT_NOT_READY, EXIT_PASS, EXIT_USAGE, GATEWAY_HUB, MAX_COMMAND_BYTES, NAME_PATTERN,
	compareItems, countLua, createLua, goLua, guardedCleanup, main, parseArgs, platformName, precheckLua, shortenLua, sized, viewLua,
} from "../../tools/surface-export/route-flight.mjs";

const require = createRequire(import.meta.url);
const luaparse = require("../../docker/seed-data/external_plugins/surface_export/scripts/vendor/luaparse.cjs");

const NAME = "route-flight-0a1b2c3d";
const FROM = { name: "Dev One", id: 1001 };
const TO = { name: "Dev Two", id: 2002 };
const ITEMS = { "iron-plate/normal": 437, "copper-plate/normal": 211, "electronic-circuit/normal": 53, "space-platform-foundation/normal": 10 };
const MUTATING = ["create_space_platform", "p.paused = false", "p.distance =", "delete_surface", "unlock_platform"];

function capture() {
	const text = { out: "", err: "" };
	return { text, out: { write: s => { text.out += s; } }, err: { write: s => { text.err += s; } } };
}

function precheck(id, changes = {}) {
	const base = id === FROM.id
		? { default_planet: "nauvis", disabled: true, unlocked: false, researched: true, prior_unlocked: true,
			targets: [{ instance_id: TO.id, instance_name: TO.name, online: true, lists_planet: true }] }
		: { default_planet: "nauvis", disabled: false, unlocked: true, researched: true, prior_unlocked: false,
			targets: [{ instance_id: FROM.id, instance_name: FROM.name, online: true, lists_planet: false }] };
	return { success: true, kind: "precheck", tick: 100, version: "0.13.0-beta.2", planet_installed: true, policy_applied: true,
		hub_unlocked: true, prefixed: {}, players: 0, ...base, ...changes };
}

function world(script = {}) {
	const state = {
		clock: 1_000_000, calls: [], ctl: [], status: { [FROM.id]: "running", [TO.id]: "running" },
		precheck: { [FROM.id]: precheck(FROM.id, script.fromPrecheck), [TO.id]: precheck(TO.id, script.toPrecheck) },
		source: null, destination: null, transfers: [], step: 0,
		flight: script.flight ?? ["inserted", "flying", "hub", "locked", "gone"],
		destinationItems: script.destinationItems ?? ITEMS, cleanupRefused: script.cleanupRefused ?? false,
		transferStatus: script.transferStatus ?? "completed", log: script.log ?? [],
	};
	const row = (p, id) => ({ platform_index: p.index, platform_uid: p.uid, surface_index: p.index + 100, platform_name: p.name, force_name: "player",
		is_locked: p.locked === true, lock_kind: p.locked ? "transfer" : null, state: "on_the_path", space_location: null, instance: id });
	const views = {
		inserted: { state: "on_the_path", connection: "surfexp_gateway_link_hub", distance: 0, current_station: GATEWAY_HUB, current_temporary: true, next_station: "vulcanus" },
		flying: { state: "on_the_path", connection: "surfexp_gateway_link_hub", distance: 0.98, current_station: GATEWAY_HUB, current_temporary: true, next_station: "vulcanus" },
		hub: { state: "paused", location: GATEWAY_HUB, current_station: GATEWAY_HUB, current_temporary: true, next_station: "vulcanus" },
		locked: { state: "paused", location: GATEWAY_HUB, locked: true, lock_kind: "transfer", lock_job_id: script.lockJob ?? "export_9", current_station: GATEWAY_HUB, current_temporary: true },
	};
	const start = () => {
		state.source.locked = true;
		if (script.noRow) return;
		state.transfers = [{ transferId: `${FROM.id}:export_9`, operationType: "transfer", platformName: NAME, sourceInstanceId: FROM.id, targetInstanceId: TO.id,
			status: "transporting", startedAt: state.clock, completedAt: null }];
	};
	const finish = () => {
		const completed = state.transferStatus === "completed";
		if (completed) {
			state.destination = { index: 4, uid: "uid-dest", name: state.source.name };
			if (script.sourceStays) state.source.locked = false;
			else state.source = null;
		} else state.source.locked = false;
		state.transfers = [{ ...state.transfers[0], status: state.transferStatus, completedAt: completed ? state.clock : null,
			error: completed ? null : "destination validation failed" }];
	};
	const advance = () => {
		const step = state.flight[Math.min(state.step, state.flight.length - 1)];
		state.step++;
		if (step === "locked") start();
		if (step === "gone") {
			start();
			finish();
			if (!state.source) return { absent: true, same_name_elsewhere: false };
		}
		return views[step];
	};
	const io = {
		state,
		sleep: async ms => { state.clock += ms; },
		now: () => state.clock,
		ctl: async (...args) => {
			state.ctl.push(args);
			if (args[0] === "instance" && args[1] === "list") {
				return JSON.stringify([{ ...FROM, status: state.status[FROM.id], assignedHost: 1 }, { ...TO, status: state.status[TO.id], assignedHost: 2 }]);
			}
			if (args[0] === "surface-export" && args[1] === "list-transfers") {
				if (state.transfers[0]?.status === "transporting" && !script.stuck) finish();
				if (script.noRow && state.source) state.source.locked = false;
				return `${JSON.stringify(state.transfers)}\n`;
			}
			if (args[0] === "log" && args[1] === "query") return JSON.stringify(state.log);
			throw new Error(`unexpected ctl ${args.join(" ")}`);
		},
		lua: async (instance, body) => {
			const id = Number(instance);
			state.calls.push({ id, body });
			state.clock += 100;
			if (body.includes("delete_surface")) {
				if (state.cleanupRefused) return { success: false, swept: 0, errors: [{ index: 4, error: "Probe platform is locked; preserve it" }] };
				if (id === FROM.id) state.source = null;
				else state.destination = null;
				return { success: true, swept: 1, errors: {} };
			}
			if (body.includes('kind = "precheck"')) return state.precheck[id];
			if (body.includes("list_platforms")) {
				const p = id === FROM.id ? state.source : state.destination;
				return { success: true, platforms: p ? [row(p, id)] : {} };
			}
			if (body.includes('kind = "create"')) {
				state.source = { index: 7, uid: "uid-src", name: NAME };
				if (script.createLost) throw new Error("lost reply from the create command");
				return { success: true, kind: "create", platform_index: 7, tick: 500, fluids_inserted: { fuel: 500, oxidizer: 500 } };
			}
			if (body.includes('kind = "count"')) {
				return { success: true, kind: "count", tick: 600, items: id === FROM.id ? script.sourceItems ?? ITEMS : state.destinationItems,
					fluids: { "thruster-fuel": id === FROM.id ? 500 : 3.5 }, entities: id === TO.id && script.destinationEntities ? script.destinationEntities : { "space-platform-hub": 1, thruster: 1 } };
			}
			if (body.includes('kind = "go"')) return { success: true, kind: "go", tick: 700 };
			if (body.includes('kind = "shorten"')) return { success: true, kind: "shorten", tick: 800, connection: "surfexp_gateway_link_hub", distance_before: 0.01, distance_after: 0.97 };
			if (body.includes('kind = "view"')) {
				if (id === FROM.id) {
					if (!state.source) return { success: true, kind: "view", absent: true, same_name_elsewhere: false, tick: 900 };
					return { success: true, kind: "view", absent: false, tick: 900, locked: false, ...advance() };
				}
				return state.destination
					? { success: true, kind: "view", absent: false, tick: 50, state: "on_the_path", connection: "surfexp_gateway_link_hub_vulcanus", current_station: script.destinationStop ?? "vulcanus", current_temporary: script.destinationStop === GATEWAY_HUB }
					: { success: true, kind: "view", absent: true, tick: 50 };
			}
			if (body.includes("destination_live")) {
				return { success: true, receipt: state.destination
					? { transfer_id: `${FROM.id}:export_9`, platform_index: 4, platform_uid: "uid-dest", surface_index: 104, force_name: "player" } : null };
			}
			throw new Error(`unexpected Lua: ${body.slice(0, 120)}`);
		},
	};
	return io;
}

async function runMain(argv, io, extra = {}) {
	const c = capture();
	const runs = [];
	const code = await main(argv, {
		out: c.out, err: c.err, now: io.now, makeName: () => NAME, lock: work => work(), write: () => {},
		run: async (cluster, fn) => { runs.push(cluster); return fn(io); }, ...extra,
	});
	const record = c.text.out ? JSON.parse(c.text.out) : null;
	return { code, record, text: c.text, runs };
}

const YES = ["--from", FROM.name, "--to", TO.name, "--planet", "vulcanus", "--yes", "--shorten-flight"];
const DRY = ["--from", FROM.name, "--to", TO.name, "--planet", "vulcanus", "--dry-run"];
const mutations = io => io.state.calls.filter(call => MUTATING.some(marker => call.body.includes(marker)));

test("arguments: both instances, the planet and exactly one of --dry-run and --yes are required; values are validated", () => {
	const options = parseArgs(YES);
	assert.equal(options.from, FROM.name);
	assert.equal(options.shortenFlight, true);
	assert.equal(options.timeoutSeconds, 300);
	assert.equal(options.cluster, "dev");
	assert.equal(parseArgs([...DRY, "--timeout-seconds=60", "--cluster", "vm", "--keep", "--out", "x.json"]).timeoutSeconds, 60);
	for (const argv of [[], ["--from", "A", "--to", "B", "--planet", "vulcanus"], [...DRY, "--yes"], ["--from", "A", "--to", "A", "--planet", "vulcanus", "--yes"],
		[...DRY, "--timeout-seconds", "0"], [...DRY, "--timeout-seconds", "1.5"], ["--from", "A", "--to", "B", "--planet", "vulcanus; game", "--yes"],
		[...DRY, "--from", "C"], [...DRY, "--bogus"], ["--from", "A", "--to", "B", "--planet", "--yes"]]) {
		assert.throws(() => parseArgs(argv), Error, argv.join(" "));
	}
});

test("every Lua command is one line under the byte cap and parses as Lua 5.2 with lowercase_underscore locals", () => {
	for (const body of [precheckLua("vulcanus"), createLua(NAME, "nauvis"), countLua(7, NAME), goLua(7, NAME, "vulcanus"), viewLua(7, NAME), shortenLua(7, NAME)]) {
		assert.ok(!body.includes("\n"));
		assert.ok(Buffer.byteLength(body, "utf8") < MAX_COMMAND_BYTES);
		const ast = luaparse.parse(`local function command() ${body} end`, { luaVersion: "5.2", comments: true });
		assert.deepEqual(ast.comments, []);
		assert.ok(!/local [a-z]*[A-Z]/.test(body));
	}
	const create = createLua(NAME, "nauvis");
	for (const [item, count] of CARGO) assert.ok(create.includes(`{"${item}", ${count}}`));
	assert.ok(create.includes('planet = "nauvis"') && create.includes("p.paused = true"));
	assert.throws(() => createLua("lab-omnibus-state-v1", "nauvis"), /route-flight prefix/);
	assert.throws(() => sized("x".repeat(MAX_COMMAND_BYTES)), /bytes; the limit is/);
	assert.match(platformName(), NAME_PATTERN);
});

test("item totals are compared in both directions and exactly", () => {
	assert.deepEqual(compareItems(ITEMS, { ...ITEMS }), []);
	assert.deepEqual(compareItems({ a: 1 }, { a: 1, b: 2 }), [{ item: "b", source: 0, destination: 2 }]);
	assert.deepEqual(compareItems({ a: 2 }, {}), [{ item: "a", source: 2, destination: 0 }]);
	assert.deepEqual(compareItems({ a: 2 }, { a: 1 }), [{ item: "a", source: 2, destination: 1 }]);
});

const unmet = [
	["from not running", io => { io.state.status[FROM.id] = "stopped"; }, /from instance running/],
	["to not running", io => { io.state.status[TO.id] = "starting"; }, /to instance running/],
	["module versions differ", io => { io.state.precheck[TO.id].version = "0.13.0-beta.1"; }, /same module version/],
	["state unreadable", io => { io.state.precheck[TO.id] = { success: false, error: "remote interface surface_export missing" }; }, /to state readable/],
	["no policy on --from", io => { io.state.precheck[FROM.id].policy_applied = false; }, /vulcanus unavailable on Dev One/],
	["planet enabled on --from", io => { io.state.precheck[FROM.id].disabled = false; }, /vulcanus unavailable on Dev One/],
	["no server lists the planet", io => { io.state.precheck[FROM.id].targets = {}; }, /lists exactly one server/],
	["two servers list the planet", io => { io.state.precheck[FROM.id].targets.push({ instance_id: 3003, instance_name: "Dev Three", online: true, lists_planet: true }); }, /lists exactly one server/],
	["the listed server is not --to", io => { io.state.precheck[FROM.id].targets = [{ instance_id: 3003, instance_name: "Dev Three", online: true, lists_planet: true }]; }, /that server is Dev Two/],
	["--to offline in the directory", io => { io.state.precheck[FROM.id].targets[0].online = false; }, /is online in the directory/],
	["Gateway locked on --from", io => { io.state.precheck[FROM.id].hub_unlocked = false; }, /Gateway available on Dev One/],
	["planet not researched on --from", io => { Object.assign(io.state.precheck[FROM.id], { researched: false, prior_unlocked: false }); }, /researched or previously unlocked/],
	["planet locked on --to", io => { io.state.precheck[TO.id].unlocked = false; }, /unlocked for the player force on Dev Two/],
	["planet missing", io => { io.state.precheck[TO.id].planet_installed = false; }, /planet installed on both/],
	["a route-flight platform exists", io => { io.state.precheck[TO.id].prefixed = ["route-flight-ffffffff"]; }, /no route-flight- platform/],
];

for (const [label, change, check] of unmet) {
	test(`unmet precondition (${label}) exits ${EXIT_NOT_READY} before anything is created`, async () => {
		const io = world();
		change(io);
		const { code, record, text } = await runMain(YES, io);
		assert.equal(code, EXIT_NOT_READY);
		assert.equal(record.verdict, "NOT READY");
		assert.ok(record.checks.some(c => !c.ok && check.test(c.check)), JSON.stringify(record.checks));
		assert.deepEqual(mutations(io), []);
		assert.match(text.err, /route-flight on cluster dev: from "Dev One" \(id 1001\) to "Dev Two" \(id 2002\)/);
	});
}

test("an unknown instance is an unmet precondition", async () => {
	const io = world();
	const { code, record } = await runMain(["--from", "Nobody", "--to", TO.name, "--planet", "vulcanus", "--yes"], io);
	assert.equal(code, EXIT_NOT_READY);
	assert.ok(record.checks.some(c => c.check === "from instance resolved" && !c.ok));
	assert.deepEqual(mutations(io), []);
});

test("a dry run reports READY and sends no mutating command", async () => {
	const io = world();
	const { code, record } = await runMain(DRY, io);
	assert.equal(code, EXIT_PASS);
	assert.equal(record.verdict, "READY");
	assert.ok(record.checks.length > 10 && record.checks.every(c => c.ok));
	assert.deepEqual(mutations(io), []);
	assert.ok(io.state.calls.every(call => call.body.includes('kind = "precheck"')));
	assert.equal(io.state.source, null);
});

test("PASS: every observation is recorded, the cargo matches, fluids are excluded and the destination copy is removed by identity", async () => {
	const io = world();
	const { code, record, text } = await runMain(YES, io);
	assert.equal(code, EXIT_PASS, text.err);
	assert.equal(record.verdict, "PASS");
	assert.deepEqual(record.failures, []);
	assert.deepEqual(record.missing, []);
	const events = record.observations.map(o => o.event);
	for (const event of ["created", "unpaused", "gateway_stop_inserted", "departed", "flight_shortened", "arrived_at_gateway", "source_locked",
		"transfer_started", "transfer_completed", "absent_on_source", "present_on_destination", "cargo_matched"]) {
		assert.ok(events.includes(event), event);
	}
	assert.equal(record.observations.find(o => o.event === "arrived_at_gateway").evidence, "poll");
	assert.ok(record.observations.every(o => !Number.isNaN(Date.parse(o.at))));
	assert.equal(record.flightShortened, true);
	assert.equal(record.shortenFlight, true);
	assert.match(record.fluids, /not compared/);
	assert.deepEqual(record.cargo.differences, []);
	assert.equal(record.transfer.transferId, `${FROM.id}:export_9`);
	assert.deepEqual(record.cleanup, { action: "removed", instance: TO.name, swept: 1, remaining: [] });
	const cleanup = io.state.calls.filter(call => call.body.includes("delete_surface"));
	assert.equal(cleanup.length, 1);
	assert.equal(cleanup[0].id, TO.id);
	assert.ok(cleanup[0].body.includes("q.index==4") && cleanup[0].body.includes('"uid-dest"'));
	assert.ok(!io.state.calls.some(call => call.body.includes("export_platform")), "the tool never starts a transfer itself");
});

test("a missed arrival sample is taken from the module's instance log line and labelled as such", async () => {
	const io = world({ flight: ["inserted", "flying", "gone"], log: [{ timestamp: "2026-12-05T10:00:00.000Z",
		message: `Script @__level__/modules/surface_export/core/planet-route.lua:96: [Gateway] Planet route transfer started: platform '${NAME}' for 'vulcanus' -> instance ${TO.id}` }] });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_PASS);
	const arrival = record.observations.find(o => o.event === "arrived_at_gateway");
	assert.equal(arrival.evidence, "instance log");
	assert.equal(arrival.logged_at, "2026-12-05T10:00:00.000Z");
});

test("without an arrival sample or log line the run fails even though the transfer completed", async () => {
	const io = world({ flight: ["inserted", "flying", "gone"] });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.deepEqual(record.missing, ["arrived_at_gateway"]);
	assert.equal(record.cleanup.action, "removed");
});

test("a cargo mismatch fails with the differing items and still removes the platform", async () => {
	const io = world({ destinationItems: { ...ITEMS, "iron-plate/normal": 436 } });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.verdict, "FAIL");
	assert.deepEqual(record.cargo.differences, [{ item: "iron-plate/normal", source: 437, destination: 436 }]);
	assert.ok(record.missing.includes("cargo_matched"));
	assert.equal(record.cleanup.action, "removed");
});

test("a timeout before the transfer fails with the last sample and removes the idle source platform", async () => {
	const io = world({ flight: ["inserted", "flying"] });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "5"], io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /timed out after 5 s before the transfer began/.test(f)));
	assert.equal(record.lastSeen.instance, FROM.name);
	assert.equal(record.lastSeen.connection, "surfexp_gateway_link_hub");
	assert.deepEqual(record.cleanup, { action: "removed", instance: FROM.name, swept: 1, remaining: [] });
	assert.ok(!io.state.ctl.some(args => args[1] === "list-transfers"));
});

test("a timeout while the source is locked mid-transfer leaves it in place and fails", async () => {
	const io = world({ flight: ["inserted", "flying", "hub", "locked"], stuck: true });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.cleanup.action, "left");
	assert.match(record.cleanup.reason, /locked/);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface") || call.body.includes("unlock_platform")));
	assert.ok(record.failures.some(f => /CLEANUP FAILED: route-flight-0a1b2c3d left in place/.test(f)));
});

test("a failed transfer is reported and never retried; the platform is left alone", async () => {
	const io = world({ transferStatus: "failed" });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /failed: destination validation failed/.test(f)));
	assert.ok(!io.state.calls.some(call => call.body.includes("export_platform") || call.body.includes("delete_surface")));
	assert.equal(record.cleanup.action, "left");
});

test("a destination copy whose current stop is not the planet fails the run", async () => {
	const io = world({ destinationStop: GATEWAY_HUB });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /has a temporary stop surfexp_gateway_hub as current stop, not vulcanus/.test(f)));
	assert.ok(record.missing.includes("present_on_destination"));
	assert.equal(record.cleanup.action, "removed");
});

test("a source copy still listed after completion fails the run and neither copy is removed", async () => {
	const io = world({ sourceStays: true });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /still listed on Dev One/.test(f)));
	assert.equal(record.cleanup.action, "left");
	assert.match(record.cleanup.reason, /listed more than once/);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("without --shorten-flight the distance is never written and the record says so", async () => {
	const io = world();
	const { code, record } = await runMain(YES.filter(arg => arg !== "--shorten-flight"), io);
	assert.equal(code, EXIT_PASS);
	assert.equal(record.shortenFlight, false);
	assert.equal(record.flightShortened, false);
	assert.ok(!io.state.calls.some(call => call.body.includes('kind = "shorten"')));
});

test("a source that was seen locked is never removed when no transfer record appears, even after it unlocks", async () => {
	const io = world({ flight: ["inserted", "flying", "locked"], noRow: true });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /no transfer record/.test(f)));
	assert.equal(io.state.source.locked, false);
	assert.equal(record.cleanup.action, "left");
	assert.match(record.cleanup.reason, /a transfer may have started/);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("a source census that does not show the loaded cargo fails before the platform is unpaused", async () => {
	const io = world({ sourceItems: {} });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /source census does not show the 437 iron-plate/.test(f)));
	assert.ok(!io.state.calls.some(call => call.body.includes('kind = "go"')));
	assert.deepEqual(record.cleanup, { action: "removed", instance: FROM.name, swept: 1, remaining: [] });
});

test("a missing thruster on the destination fails even when the items match", async () => {
	const io = world({ destinationEntities: { "space-platform-hub": 1 } });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.deepEqual(record.cargo.entityDifferences, [{ item: "thruster", source: 1, destination: 0 }]);
	assert.ok(record.missing.includes("cargo_matched"));
});

test("a lost create reply does not adopt a platform by name; it is reported and left", async () => {
	const io = world({ createLost: true });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.create.error, "lost reply from the create command");
	assert.ok(record.failures.some(f => /creation was not confirmed; left in place/.test(f)));
	assert.equal(record.cleanup.action, "none");
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface") || call.body.includes('kind = "go"')));
});

test("a transfer record that does not match the sampled source lock fails and nothing is removed", async () => {
	const io = world({ lockJob: "export_8" });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /does not belong to the observed source lock/.test(f)));
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("a module log line about another platform is not arrival evidence", async () => {
	const io = world({ flight: ["inserted", "flying", "gone"], log: [{ timestamp: "2026-12-05T10:00:00.000Z",
		message: `[Gateway] Planet route transfer started: platform 'route-flight-ffffffff' for 'vulcanus' -> instance ${TO.id}` }] });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.deepEqual(record.missing, ["arrived_at_gateway"]);
});

test("a refused cleanup fails the run and names the platform and its instance", async () => {
	const io = world({ cleanupRefused: true });
	const { code, record, text } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.cleanup.action, "refused");
	assert.equal(record.cleanup.instance, TO.name);
	assert.match(text.err, /CLEANUP FAILED: route-flight-0a1b2c3d on Dev Two: .*Probe platform is locked/);
});

test("--keep leaves the platform and reports where it is", async () => {
	const io = world();
	const { code, record } = await runMain([...YES, "--keep"], io);
	assert.equal(code, EXIT_PASS);
	assert.equal(record.cleanup.action, "kept");
	assert.equal(record.cleanup.remaining[0].instance, TO.name);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("--yes on a cluster other than dev is refused before any connection unless --allow-remote is given", async () => {
	const io = world();
	const refused = await runMain([...YES, "--cluster", "vm"], io);
	assert.equal(refused.code, EXIT_USAGE);
	assert.deepEqual(refused.runs, []);
	assert.match(refused.text.err, /Refusing --yes on cluster vm/);
	const dry = await runMain([...DRY, "--cluster", "vm"], world());
	assert.deepEqual(dry.runs, ["vm"]);
	const allowed = await runMain([...YES, "--cluster", "vm", "--allow-remote"], world());
	assert.deepEqual(allowed.runs, ["vm"]);
	assert.equal(allowed.code, EXIT_PASS);
});

test("cleanup refuses a platform without the route-flight prefix or with another run's name before any command is sent", async () => {
	const calls = [];
	const io = { lua: async (...args) => { calls.push(args); return { success: true, swept: 1 }; } };
	const platform = name => ({ platform_index: 3, surface_index: 9, platform_uid: "uid-x", platform_name: name, force_name: "player" });
	await assert.rejects(guardedCleanup(io, FROM, platform("lab-omnibus-state-v1"), "lab-omnibus-state-v1"), /not a route-flight- platform/);
	await assert.rejects(guardedCleanup(io, FROM, platform("route-flight-ffffffff"), NAME), /not this run's platform/);
	await assert.rejects(guardedCleanup(io, FROM, platform("route-flight-x"), "route-flight-x"), /not a route-flight- platform/);
	assert.deepEqual(calls, []);
});
