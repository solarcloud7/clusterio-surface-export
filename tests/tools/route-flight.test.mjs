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
	const nauvis = { planet: "nauvis", hidden: false, here: true, unlocked: true, default: true, other_servers: [], status: "here" };
	const vulcanus = id === FROM.id
		? { planet: "vulcanus", hidden: false, here: false, unlocked: false, default: false, other_servers: [{ id: TO.id, name: TO.name, online: true }], status: "routed", target: TO.name }
		: { planet: "vulcanus", hidden: false, here: true, unlocked: true, default: false, other_servers: [], status: "here" };
	return { success: true, kind: "precheck", tick: 100, version: "0.13.0-beta.2", prefixed: {}, players: 0,
		directory: { force: "player", policy_applied: true, directory_present: true, planets: [nauvis, vulcanus] }, ...changes };
}

const entry = (io, id, name) => io.state.precheck[id].directory.planets.find(planet => planet.planet === name);

function world(script = {}) {
	const state = {
		clock: 1_000_000, calls: [], bare: [], ctl: [], status: { [FROM.id]: "running", [TO.id]: "running" },
		precheck: { [FROM.id]: precheck(FROM.id, script.fromPrecheck), [TO.id]: precheck(TO.id, script.toPrecheck) },
		source: null, destination: null, transfers: script.transfers ?? [], step: 0,
		flight: script.flight ?? ["inserted", "flying", "hub", "locked", "gone"],
		destinationItems: script.destinationItems ?? ITEMS, cleanupRefused: script.cleanupRefused ?? false,
		transferStatus: script.transferStatus ?? "completed", log: script.log ?? [], links: script.links ?? [[FROM.id, TO.id]],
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
		if (step === "vanish") {
			state.source = null;
			return { absent: true, same_name_elsewhere: false };
		}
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
			if (args[0] === "surface-export" && args[1] === "gateways") return `${JSON.stringify({ links: state.links })}\n`;
			if (args[0] === "surface-export" && args[1] === "list-transfers") {
				if (script.transfersThrow) throw new Error("controller unreachable");
				if (state.transfers[0]?.status === "transporting" && !script.stuck) finish();
				if (script.noRow && state.source) state.source.locked = false;
				return `${JSON.stringify(state.transfers)}\n`;
			}
			if (args[0] === "log" && args[1] === "query") {
				if (script.logThrow) throw new Error("log query refused");
				return JSON.stringify(state.log);
			}
			throw new Error(`unexpected ctl ${args.join(" ")}`);
		},
		lua: async (instance, body) => {
			state.bare.push({ instance, body });
			throw new Error(`bare io.lua(${instance}): a game must be addressed by id through luaById`);
		},
		luaById: async (instance, body) => {
			assert.equal(typeof instance, "string");
			assert.match(instance, /^\d+$/);
			const id = Number(instance);
			state.calls.push({ id, body, byId: true });
			state.clock += 100;
			if (body.includes('kind = "precheck"')) {
				const reply = state.precheck[id];
				return reply.success === true && typeof reply.directory !== "string" ? { ...reply, directory: JSON.stringify(reply.directory) } : reply;
			}
			if (body.includes("delete_surface")) {
				if (state.cleanupRefused || (id === FROM.id && script.sourceCleanupRefused)) return { success: false, swept: 0, errors: [{ index: 4, error: "Probe platform is locked; preserve it" }] };
				if (id === FROM.id) state.source = null;
				else state.destination = null;
				return { success: true, swept: 1, errors: {} };
			}
			if (body.includes("list_platforms")) {
				const p = id === FROM.id ? state.source : state.destination;
				return { success: true, platforms: p ? [row(p, id)] : {} };
			}
			if (body.includes('kind = "create"')) {
				state.source = { index: 7, uid: "uid-src", name: NAME };
				if (script.createLost) throw new Error("lost reply from the create command");
				return { success: true, kind: "create", platform_index: 7, tick: 500, fluids_inserted: { fuel: 500, oxidizer: 500 },
					recovery_epoch: "ep1", hub_unit_number: 77 };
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
					? { transfer_id: `${FROM.id}:export_9`, platform_index: 4, platform_uid: "uid-dest", surface_index: 104, force_name: "player",
						lineage: Object.hasOwn(script, "receiptLineage") ? script.receiptLineage : "lineage:ep1:77", generation: 1 } : null };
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
	assert.deepEqual(io.state.bare.map(call => `${call.instance}: ${call.body.slice(0, 60)}`), [], "every game command must be addressed by id through luaById");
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
	for (const body of [precheckLua(), createLua(NAME, "nauvis"), countLua(7, NAME), goLua(7, NAME, "vulcanus"), viewLua(7, NAME), shortenLua(7, NAME)]) {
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
	const precheck = precheckLua();
	assert.match(precheck, /^if not remote\.interfaces\["surface_export"\] then return \{success = false, kind = "precheck",/);
	assert.ok(precheck.includes('if not remote.interfaces["surface_export"].get_planet_directory_json then return {success = false, kind = "precheck", no_directory = true, error = "this build has no planet directory"} end'));
	assert.ok(precheck.includes('directory = remote.call("surface_export", "get_planet_directory_json")'));
	assert.doesNotMatch(precheck, /storage|technologies|game\.planets|is_space_location_unlocked/, "the route's rule is read from the module, not re-derived");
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
	["no planet directory on --to", io => { io.state.precheck[TO.id] = { success: false, kind: "precheck", no_directory: true, error: "this build has no planet directory" }; }, /to state readable/],
	["planet directory refused on --from", io => { io.state.precheck[FROM.id].directory = JSON.stringify({ error: "no force named player" }); }, /from state readable/],
	["planet directory without a planet list", io => { io.state.precheck[FROM.id].directory = "{}"; }, /from state readable/],
	["no policy on --from", io => { io.state.precheck[FROM.id].directory.policy_applied = false; }, /vulcanus unavailable on Dev One/],
	["planet enabled on --from", io => { entry(io, FROM.id, "vulcanus").here = true; }, /vulcanus unavailable on Dev One/],
	["no default planet on --from", io => { entry(io, FROM.id, "nauvis").default = false; }, /default planet known on Dev One/],
	["no server lists the planet", io => { entry(io, FROM.id, "vulcanus").other_servers = []; }, /lists exactly one server/],
	["two servers list the planet", io => { entry(io, FROM.id, "vulcanus").other_servers.push({ id: 3003, name: "Dev Three", online: true }); }, /lists exactly one server/],
	["the listed server is not --to", io => { entry(io, FROM.id, "vulcanus").other_servers = [{ id: 3003, name: "Dev Three", online: true }]; }, /that server is Dev Two/],
	["--to offline in the directory", io => { entry(io, FROM.id, "vulcanus").other_servers[0].online = false; }, /is online in the directory/],
	["Gateway locked on --from", io => { Object.assign(entry(io, FROM.id, "vulcanus"), { status: "waiting", target: undefined, reason: "the Gateway is not available on this server" }); }, /the route on Dev One sends a stop at vulcanus through the Gateway/],
	["planet not researched on --from", io => { Object.assign(entry(io, FROM.id, "vulcanus"), { status: "waiting", target: undefined, reason: "it is not researched" }); }, /the route on Dev One sends a stop at vulcanus through the Gateway/],
	["planet locked on --to", io => { entry(io, TO.id, "vulcanus").unlocked = false; }, /unlocked for the player force on Dev Two/],
	["planet missing", io => { io.state.precheck[TO.id].directory.planets.pop(); }, /planet installed on both/],
	["a route-flight platform exists", io => { io.state.precheck[TO.id].prefixed = ["route-flight-ffffffff"]; }, /no route-flight- platform/],
	["the two servers are not linked", io => { io.state.links = [[FROM.id, 3003]]; }, /^Dev One and Dev Two are linked$/],
];

test("an unlinked pair is reported by name before anything is created", async () => {
	const io = world({ links: [] });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_NOT_READY);
	const check = record.checks.find(c => c.check === "Dev One and Dev Two are linked");
	assert.equal(check.ok, false);
	assert.match(check.detail, /instance 1001 and instance 2002 are not linked/);
	assert.deepEqual(mutations(io), []);
});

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
	assert.ok(io.state.calls.every(call => call.body.includes('kind = "precheck"') && call.byId === true));
	assert.deepEqual(io.state.calls.map(call => call.id), [FROM.id, TO.id]);
	assert.equal(io.state.source, null);
	assert.deepEqual(record.from.precheck.planet, entry(io, FROM.id, "vulcanus"));
	assert.equal(record.from.precheck.default_planet, "nauvis");
	assert.equal(record.from.precheck.disabled, true);
	assert.equal(record.to.precheck.unlocked, true);
	assert.ok(record.checks.some(c => c.check === "the route on Dev One sends a stop at vulcanus through the Gateway" && c.ok && c.detail === "routed to Dev Two"));
});

test("a build without the planet directory and the route's own reason are reported in the check details", async () => {
	const old = world();
	old.state.precheck[TO.id] = { success: false, kind: "precheck", no_directory: true, error: "this build has no planet directory" };
	const missing = await runMain(DRY, old);
	assert.equal(missing.code, EXIT_NOT_READY);
	assert.deepEqual(missing.record.checks.find(c => c.check === "to state readable"), { check: "to state readable", ok: false, detail: "this build has no planet directory" });
	assert.equal(missing.record.to.precheck.no_directory, true);
	const locked = world();
	Object.assign(entry(locked, FROM.id, "vulcanus"), { status: "waiting", target: undefined, reason: "the Gateway is not available on this server" });
	const held = await runMain(DRY, locked);
	assert.equal(held.code, EXIT_NOT_READY);
	assert.deepEqual(held.record.checks.filter(c => !c.ok), [{ check: "the route on Dev One sends a stop at vulcanus through the Gateway", ok: false, detail: "waiting: the Gateway is not available on this server" }]);
	const empty = world();
	empty.state.precheck[FROM.id].directory = JSON.stringify({ planets: {} });
	const unlisted = await runMain(DRY, empty);
	assert.deepEqual(unlisted.record.checks.find(c => c.check === "from state readable"), { check: "from state readable", ok: false, detail: "the planet directory reply has no planet list" });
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
		"transfer_record_seen", "transfer_completed", "absent_on_source", "present_on_destination", "cargo_matched"]) {
		assert.ok(events.includes(event), event);
	}
	assert.equal(record.observations.find(o => o.event === "arrived_at_gateway").evidence, "poll");
	assert.equal(record.arrivalEvidence, "poll");
	assert.equal(record.platform.source.lineage, "lineage:ep1:77");
	assert.equal(record.platform.destination.lineage, "lineage:ep1:77");
	assert.deepEqual(record.players, { [FROM.name]: 0, [TO.name]: 0 });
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
	assert.equal(record.arrivalEvidence, "instance log");
});

test("without an arrival sample or log line the run fails even though the transfer completed", async () => {
	const io = world({ flight: ["inserted", "flying", "gone"] });
	const { code, record } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.deepEqual(record.missing, ["arrived_at_gateway"]);
	assert.equal(record.arrivalEvidence, null);
	assert.equal(record.cleanup.action, "kept");
});

test("a cargo mismatch fails with the differing items and keeps the destination copy as the failure artifact", async () => {
	const io = world({ destinationItems: { ...ITEMS, "iron-plate/normal": 436 } });
	const { code, record, text } = await runMain(YES, io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.verdict, "FAIL");
	assert.deepEqual(record.cargo.differences, [{ item: "iron-plate/normal", source: 437, destination: 436 }]);
	assert.ok(record.missing.includes("cargo_matched"));
	assert.deepEqual(record.cleanup, { action: "kept", reason: "the run failed after a completed transfer; the destination copy is the failure artifact",
		instance: TO.name, platform_index: 4, name: NAME, remaining: record.cleanup.remaining });
	assert.match(text.err, /kept: route-flight-0a1b2c3d on Dev Two at platform index 4 .*tests\/lab-gallery\/fixture-cleanup\.mjs/);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("--remove-on-failure removes the destination copy after a failed comparison", async () => {
	const io = world({ destinationItems: { ...ITEMS, "iron-plate/normal": 436 } });
	const { code, record } = await runMain([...YES, "--remove-on-failure"], io);
	assert.equal(code, EXIT_FAIL);
	assert.deepEqual(record.cleanup, { action: "removed", instance: TO.name, swept: 1, remaining: [] });
});

test("a timeout before the transfer fails with the last sample and removes the idle source platform", async () => {
	const io = world({ flight: ["inserted", "flying"] });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "5"], io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /timed out after 5 s before the transfer began/.test(f)));
	assert.equal(record.lastSeen.instance, FROM.name);
	assert.equal(record.lastSeen.connection, "surfexp_gateway_link_hub");
	assert.deepEqual(record.cleanup, { action: "removed", instance: FROM.name, swept: 1, remaining: [] });
	assert.equal(io.state.ctl.filter(args => args[1] === "list-transfers").length, 1, "cleanup reads the controller list once before removing the source");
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
	assert.equal(record.cleanup.action, "kept");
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

const removedSource = io => io.state.calls.some(call => call.id === FROM.id && call.body.includes("delete_surface"));

test("a transfer that started after the last poll and rolled back, with no log line yet, leaves the source in place", async () => {
	const io = world({ flight: ["inserted", "flying"], transfers: [{ transferId: `${FROM.id}:export_5`, operationType: "transfer", platformName: NAME,
		sourceInstanceId: FROM.id, targetInstanceId: TO.id, status: "rolled_back", startedAt: 1, completedAt: null }] });
	const { code, record, text } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.cleanup.action, "left");
	assert.match(record.cleanup.reason, /the controller lists 1001:export_5 \(rolled_back\)/);
	assert.match(text.err, /left: route-flight-0a1b2c3d on Dev One at platform index 7; remove it through the guarded cleanup in tests\/lab-gallery\/fixture-cleanup\.mjs/);
	assert.ok(!removedSource(io));
});

test("a rejected request recorded under the platform's index leaves the source in place", async () => {
	const io = world({ flight: ["inserted", "flying"], transfers: [{ transferId: "rejected-1", operationType: "transfer", platformName: "platform #7",
		sourceInstanceId: FROM.id, targetInstanceId: -1, status: "failed", error: "refused" }] });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.match(record.cleanup.reason, /rejected-1 \(failed\)/);
	assert.ok(!removedSource(io));
});

test("an unreadable controller transfer list leaves the source in place", async () => {
	const io = world({ flight: ["inserted", "flying"], transfersThrow: true });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.match(record.cleanup.reason, /controller transfer list could not be read: controller unreachable/);
	assert.ok(!removedSource(io));
});

test("an unreadable module log leaves the source in place", async () => {
	const io = world({ flight: ["inserted", "flying"], logThrow: true });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.moduleLog.error, "log query refused");
	assert.match(record.cleanup.reason, /a transfer may have started/);
	assert.ok(!removedSource(io));
});

test("a poll that saw the platform at the Gateway, with no lock and no transfer record, leaves it in place", async () => {
	const io = world({ flight: ["inserted", "flying", "hub"] });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.arrivalEvidence, "poll");
	assert.match(record.cleanup.reason, /a transfer may have started/);
	assert.ok(!removedSource(io));
});

test("a source that vanishes with no transfer record before the deadline fails and nothing is removed", async () => {
	const io = world({ flight: ["inserted", "flying", "vanish"] });
	const { code, record } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.ok(record.failures.some(f => /no transfer record for route-flight-0a1b2c3d/.test(f)));
	assert.equal(record.cleanup.action, "left");
	assert.match(record.cleanup.reason, /not listed on either instance/);
	assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
});

test("an atomic refusal on the source is reported as a cleanup failure", async () => {
	const io = world({ flight: ["inserted", "flying"], sourceCleanupRefused: true });
	const { code, record, text } = await runMain([...YES, "--timeout-seconds", "3"], io);
	assert.equal(code, EXIT_FAIL);
	assert.equal(record.cleanup.action, "refused");
	assert.equal(record.cleanup.instance, FROM.name);
	assert.match(text.err, /CLEANUP FAILED: route-flight-0a1b2c3d on Dev One: .*preserve it/);
});

test("connected players refuse --yes and a dry run unless --allow-players is given; the counts are recorded either way", async () => {
	const refused = world({ toPrecheck: { players: 2 } });
	const yes = await runMain(YES, refused);
	assert.equal(yes.code, EXIT_NOT_READY);
	assert.ok(yes.record.checks.some(c => c.check === "no player connected to either instance" && !c.ok && c.detail === "Dev One 0, Dev Two 2"));
	assert.deepEqual(yes.record.players, { [FROM.name]: 0, [TO.name]: 2 });
	assert.deepEqual(mutations(refused), []);
	const dry = await runMain(DRY, world({ fromPrecheck: { players: 1 } }));
	assert.equal(dry.code, EXIT_NOT_READY);
	const allowed = await runMain([...YES, "--allow-players"], world({ toPrecheck: { players: 2 } }));
	assert.equal(allowed.code, EXIT_PASS);
	assert.deepEqual(allowed.record.players, { [FROM.name]: 0, [TO.name]: 2 });
	assert.ok(allowed.record.checks.some(c => c.check === "connected players allowed by --allow-players" && c.ok));
});

for (const [label, receiptLineage] of [["a different", "lineage:other:77"], ["a missing", null]]) {
	test(`${label} destination lineage fails the run and the destination copy is not removed`, async () => {
		const io = world({ receiptLineage });
		const { code, record } = await runMain([...YES, "--remove-on-failure"], io);
		assert.equal(code, EXIT_FAIL);
		assert.ok(record.failures.some(f => /Destination lineage .* is not the lineage lineage:ep1:77 of the platform this run created/.test(f)));
		assert.equal(record.cleanup.action, "left");
		assert.ok(!io.state.calls.some(call => call.body.includes("delete_surface")));
	});
}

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
	const io = { lua: async (...args) => { calls.push(["bare", ...args]); throw new Error("a game must be addressed by id through luaById"); },
		luaById: async (...args) => { calls.push(args); return { success: true, swept: 1 }; } };
	const platform = name => ({ platform_index: 3, surface_index: 9, platform_uid: "uid-x", platform_name: name, force_name: "player" });
	await assert.rejects(guardedCleanup(io, FROM, platform("lab-omnibus-state-v1"), "lab-omnibus-state-v1"), /not a route-flight- platform/);
	await assert.rejects(guardedCleanup(io, FROM, platform("route-flight-ffffffff"), NAME), /not this run's platform/);
	await assert.rejects(guardedCleanup(io, FROM, platform("route-flight-x"), "route-flight-x"), /not a route-flight- platform/);
	assert.deepEqual(calls, []);
});
