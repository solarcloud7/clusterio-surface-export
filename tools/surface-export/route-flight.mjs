#!/usr/bin/env node
// requires: Node 24 or newer (through planet-directory.mjs it imports the plugin's shared TypeScript); a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); two running instances on the same surface_export module version with the get_planet_directory_json remote; --dry-run, or --yes (plus --allow-remote on a cluster other than dev, and --allow-players while any player is connected to either instance); the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write
// produces: a JSON record of the preconditions, read per instance by id from the module's planet directory (get_planet_directory_json) plus its module version, connected players and route-flight- platforms (the two instances linked in the controller's gateways listing, planet installed on both, unavailable on --from under its applied policy with a known default planet, the directory on --from listing exactly one online server with the planet and it is --to, the route's own verdict on --from is routed (otherwise its reason, such as not researched or the Gateway locked), the planet unlocked for the player force on --to, no route-flight- platform on either, the connected player counts; a build without the directory remote fails "state readable" with "this build has no planet directory"); with --yes, one throwaway route-flight-<hex> platform on --from (starter pack, foundation, one fuelled thruster, a known hub cargo) given a single stop at the planet and followed with wall-clock times and instance ticks through the temporary Gateway stop, departure, arrival at the Gateway (observed by poll or reported by the module's log line, named in arrivalEvidence), the controller's transfer record, absence on --from, presence on --to with the planet as current stop and an independent item and hub/thruster census on both sides (thruster fluids burn in flight and are excluded); the platform is removed through the guarded probe cleanup after a PASS or after a failure before any transfer started, and otherwise kept and named for inspection (--keep keeps it always, --remove-on-failure removes a completed transfer's destination copy after a failure); exit 0 PASS, 1 FAIL, failed cleanup, an unknown or unreachable cluster or a held workflow lock, 2 usage or refused cluster, 3 unmet precondition
// does not: send a game command to anything but an instance id (never read as a seeded host number), evaluate planet policy, research or routing itself (only the route's first reason is reported), unlock, research or reconfigure anything to meet a precondition, retry or re-send a transfer, unlock a platform, clear a protection, remove a platform that is locked, mid-transfer, on both instances or not named route-flight-<hex>, remove the source copy once a lock, Gateway arrival, the module's transfer log line or a controller transfer row naming it was seen, or the log or transfer list could not be read, remove a destination copy whose receipt lineage differs from the one predicted at creation, count items on the ground, on belts or in inserter hands, compare fluids or tiles, keep players from joining mid-run, prove a natural-speed flight when --shorten-flight is given, or authorize running on a shared or production cluster
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import url from "node:url";
import { instanceByNameOrId, parseCtlJson } from "../shared/cluster-instances.mjs";
import { assertLinked } from "../shared/gateway-links.mjs";
import { lastLine } from "../shared/cluster-transport.mjs";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";
import { withWorkflowLock } from "../shared/workflow-lock.mjs";
import { array, checked, destinationReceiptLua, identity, listPlatforms, quote, unique, waitForTransfer } from "./platform-transfer.mjs";
import { DIRECTORY_CALL, DIRECTORY_CHECK, parseDirectory } from "./planet-directory.mjs";
import { MODULE_CHECK } from "./platform-state.mjs";
import { cleanupProbe } from "./transfer-probe.mjs";

export const NAME_PREFIX = "route-flight-";
export const NAME_PATTERN = /^route-flight-[0-9a-f]{8}$/;
export const GATEWAY_HUB = "surfexp_gateway_hub";
export const CARGO = Object.freeze([["iron-plate", 437], ["copper-plate", 211], ["electronic-circuit", 53]]);
export const COMPARED_ENTITIES = Object.freeze(["space-platform-hub", "thruster"]);
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TIMEOUT_SECONDS = 3600;
export const POLL_MS = 250;
export const MAX_COMMAND_BYTES = 3900;
export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_READY = 3;
export const FLUIDS_EXCLUDED = "thruster fuel and oxidizer burn in flight; fluids are reported but not compared";

const TRANSPORT_WRAPPER_BYTES = 200;
const REMOVE_HINT = "remove it through the guarded cleanup in tests/lab-gallery/fixture-cleanup.mjs (cleanupProbe in tools/surface-export/transfer-probe.mjs) once no transfer owns it";

const USAGE = `usage: node tools/surface-export/route-flight.mjs --from <instance> --to <instance> --planet <name> (--dry-run | --yes) [--cluster dev|<name>] [--allow-remote] [--shorten-flight] [--timeout-seconds ${DEFAULT_TIMEOUT_SECONDS}] [--allow-players] [--keep] [--remove-on-failure] [--out <file>]

Checks that a platform on --from with a stop at --planet would be routed through the Gateway to --to, and
with --yes flies one throwaway ${NAME_PREFIX}<hex> platform that way and compares its cargo on both sides.
--dry-run only checks. --shorten-flight moves the platform close to the Gateway once it is on the connection.
A failure after a completed transfer keeps the destination copy for inspection unless --remove-on-failure is given.
Exit 0 PASS, 1 FAIL (also a failed cleanup, an unknown or unreachable cluster, or a held workflow lock),
2 usage or a refused cluster, ${EXIT_NOT_READY} an unmet precondition (also players connected without --allow-players).`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, from: null, to: null, planet: null, dryRun: false, yes: false, allowRemote: false,
		shortenFlight: false, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS, keep: false, removeOnFailure: false, allowPlayers: false, out: null, help: false };
	const flags = { "--dry-run": "dryRun", "--yes": "yes", "--allow-remote": "allowRemote", "--shorten-flight": "shortenFlight", "--keep": "keep",
		"--remove-on-failure": "removeOnFailure", "--allow-players": "allowPlayers" };
	const valued = { "--cluster": "cluster", "--from": "from", "--to": "to", "--planet": "planet", "--timeout-seconds": "timeoutSeconds", "--out": "out" };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (Object.hasOwn(flags, name) && value === undefined) { options[flags[name]] = true; continue; }
		if (!Object.hasOwn(valued, name)) throw new Error(`unsupported argument: ${argv[index]}`);
		if (value === undefined) {
			value = argv[++index];
			if (value === undefined || value.startsWith("-")) throw new Error(`${name} needs a value`);
		} else if (value === "") throw new Error(`${name} needs a value`);
		if (seen.has(name)) throw new Error(`${name} was given more than once`);
		seen.add(name);
		options[valued[name]] = value;
	}
	if (options.help) return options;
	for (const name of ["--from", "--to", "--planet"]) if (options[valued[name]] === null) throw new Error(`${name} is required`);
	if (options.from === options.to) throw new Error("--from and --to must name different instances");
	if (!/^[a-z0-9_-]+$/i.test(options.planet)) throw new Error(`--planet must be a planet prototype name, not ${JSON.stringify(options.planet)}`);
	const seconds = Number(options.timeoutSeconds);
	if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
		throw new Error(`--timeout-seconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}, not ${JSON.stringify(options.timeoutSeconds)}`);
	}
	options.timeoutSeconds = seconds;
	if (options.dryRun === options.yes) throw new Error("give exactly one of --dry-run and --yes");
	return options;
}

export function sized(body) {
	const text = body.replace(/\s*\n\s*/g, " ").trim();
	const bytes = Buffer.byteLength(text, "utf8") + TRANSPORT_WRAPPER_BYTES;
	if (bytes > MAX_COMMAND_BYTES) throw new Error(`RCON command is about ${bytes} bytes; the limit is ${MAX_COMMAND_BYTES}`);
	return text;
}

export function platformName(random = randomBytes) {
	return `${NAME_PREFIX}${random(4).toString("hex")}`;
}

const byId = io => ({ lua: (id, body, options) => io.luaById(id, body, options) });

function platformAt(index, name) {
	assert.ok(Number.isSafeInteger(index) && index > 0, "Invalid platform index");
	return `local p = game.forces.player.platforms[${index}]
if not (p and p.valid and p.name == ${quote(name)} and p.surface and p.surface.valid) then p = nil end`;
}

export function precheckLua() {
	return sized(`${MODULE_CHECK.replace("success = false,", "success = false, kind = \"precheck\",")}
${DIRECTORY_CHECK.replace("success = false,", "success = false, kind = \"precheck\",")}
local prefixed = {}
for _, q in pairs(game.forces.player.platforms) do
if q.valid and string.sub(q.name, 1, ${NAME_PREFIX.length}) == ${quote(NAME_PREFIX)} then prefixed[#prefixed + 1] = q.name end
end
return {success = true, kind = "precheck", tick = game.tick, version = remote.call("surface_export", "get_module_version"),
prefixed = prefixed, players = #game.connected_players, directory = ${DIRECTORY_CALL}}`);
}

export function precheckState(raw, planet) {
	if (raw?.success !== true) {
		return { success: false, kind: "precheck", no_directory: raw?.no_directory === true, error: raw?.error ?? "the game returned no result" };
	}
	let directory;
	try { directory = parseDirectory(raw.directory); }
	catch (error) { return { success: false, kind: "precheck", error: error.message }; }
	const entry = directory.planets.find(candidate => candidate.planet === planet) ?? null;
	return { success: true, kind: "precheck", tick: raw.tick ?? null, version: raw.version ?? null, players: raw.players ?? null, prefixed: raw.prefixed ?? [],
		policy_applied: directory.policy_applied === true, directory_present: directory.directory_present === true,
		default_planet: directory.planets.find(candidate => candidate.default === true)?.planet ?? null,
		planet_installed: entry !== null, disabled: entry !== null && entry.here === false, unlocked: entry?.unlocked === true, planet: entry };
}

export function createLua(name, origin) {
	assert.ok(NAME_PATTERN.test(name), "Refusing a platform name without the route-flight prefix");
	const cargo = CARGO.map(([item, count]) => `{${quote(item)}, ${count}}`).join(", ");
	return sized(`local force = game.forces.player
for _, q in pairs(force.platforms) do assert(not (q.valid and q.name == ${quote(name)}), "platform name already in use") end
local p = force.create_space_platform{name = ${quote(name)}, planet = ${quote(origin)}, starter_pack = "space-platform-starter-pack"}
assert(p and p.valid, "create_space_platform returned no platform")
local fluids = {}
local ok, err = pcall(function()
p.apply_starter_pack()
assert(p.hub and p.hub.valid, "the starter pack left no hub")
local tiles = {}
for x = -8, 8 do for y = -8, 20 do tiles[#tiles + 1] = {name = "space-platform-foundation", position = {x, y}} end end
p.surface.set_tiles(tiles)
local thruster = p.surface.create_entity{name = "thruster", position = {0, 16}, force = force}
assert(thruster and thruster.valid, "the thruster could not be placed")
fluids.fuel = thruster.insert_fluid{name = "thruster-fuel", amount = 500}
fluids.oxidizer = thruster.insert_fluid{name = "thruster-oxidizer", amount = 500}
assert(fluids.fuel > 0 and fluids.oxidizer > 0, "the thruster took no fuel or oxidizer")
for _, stack in ipairs({${cargo}}) do
assert(p.hub.insert{name = stack[1], count = stack[2]} == stack[2], "the hub did not take all " .. stack[1])
end
p.paused = true
end)
return {success = ok, kind = "create", error = not ok and tostring(err) or nil, platform_index = p.index, tick = game.tick, fluids_inserted = fluids,
recovery_epoch = storage.source_recovery_epoch, hub_unit_number = p.hub and p.hub.valid and p.hub.unit_number or nil}`);
}

export function countLua(index, name) {
	return sized(`${platformAt(index, name)}
assert(p, "platform unavailable for the census")
local items, fluids, entities = {}, {}, {}
for _, e in pairs(p.surface.find_entities()) do
entities[e.name] = (entities[e.name] or 0) + 1
for i = 1, e.get_max_inventory_index() do
local inv = e.get_inventory(i)
if inv then for _, s in pairs(inv.get_contents()) do
local key = s.name .. "/" .. (s.quality or "normal")
items[key] = (items[key] or 0) + s.count
end end
end
for fluid, amount in pairs(e.get_fluid_contents()) do fluids[fluid] = (fluids[fluid] or 0) + amount end
end
return {success = true, kind = "count", tick = game.tick, items = items, fluids = fluids, entities = entities}`);
}

export function goLua(index, name, planet) {
	return sized(`${platformAt(index, name)}
assert(p, "platform unavailable")
assert(p.paused, "platform is not paused")
p.schedule = {current = 1, records = {{station = ${quote(planet)}}}}
p.paused = false
return {success = true, kind = "go", tick = game.tick}`);
}

export function viewLua(index, name) {
	return sized(`${platformAt(index, name)}
if not p then
local elsewhere = false
for _, q in pairs(game.forces.player.platforms) do if q.valid and q.name == ${quote(name)} then elsewhere = true end end
return {success = true, kind = "view", absent = true, same_name_elsewhere = elsewhere, tick = game.tick}
end
local schedule = p.get_schedule()
local records = schedule and schedule.get_records() or {}
local current = schedule and schedule.current or nil
local record = current and records[current] or nil
local after = current and records[current + 1] or nil
local state = nil
for key, value in pairs(defines.space_platform_state) do if value == p.state then state = key end end
local lock = (storage.locked_platforms or {})[p.index]
local alert = (storage.surface_export_route_alerts or {})["player:" .. p.index]
return {success = true, kind = "view", absent = false, tick = game.tick, state = state, paused = p.paused,
location = p.space_location and p.space_location.name or nil, connection = p.space_connection and p.space_connection.name or nil,
distance = p.space_connection and p.distance or nil, current = current, record_count = #records,
current_station = record and record.station or nil, current_temporary = record ~= nil and record.temporary == true,
next_station = after and after.station or nil, locked = lock ~= nil, lock_kind = lock and lock.kind or nil,
lock_job_id = lock and lock.transfer_job_id or nil,
route_alert = alert and (tostring(alert.kind) .. ": " .. serpent.line(alert.reason)) or nil}`);
}

export function shortenLua(index, name) {
	return sized(`${platformAt(index, name)}
assert(p, "platform unavailable")
local c = p.space_connection
assert(c, "platform is not on a space connection")
local schedule = p.get_schedule()
local record = schedule.get_records()[schedule.current]
assert(record and record.temporary and record.station == ${quote(GATEWAY_HUB)}, "the current stop is not the temporary Gateway stop")
local toward_to = c.to.name == ${quote(GATEWAY_HUB)}
assert(toward_to or c.from.name == ${quote(GATEWAY_HUB)}, "the connection does not end at the Gateway")
local before = p.distance
p.distance = toward_to and 0.97 or 0.03
return {success = true, kind = "shorten", tick = game.tick, connection = c.name, distance_before = before, distance_after = p.distance}`);
}

export function compareItems(source, destination) {
	const differences = [];
	for (const key of [...new Set([...Object.keys(source ?? {}), ...Object.keys(destination ?? {})])].sort()) {
		const before = source?.[key] ?? 0;
		const after = destination?.[key] ?? 0;
		if (before !== after) differences.push({ item: key, source: before, destination: after });
	}
	return differences;
}

export function evaluatePreconditions({ planet, from, to, allowPlayers = false }) {
	const checks = [];
	const add = (check, ok, detail) => checks.push({ check, ok: ok === true, detail });
	for (const side of [from, to]) {
		add(`${side.role} instance resolved`, !side.error, side.error ?? `${side.name} (id ${side.id})`);
		if (side.error) continue;
		add(`${side.role} instance running`, side.status === "running", `${side.name} is ${side.status || "in an unknown state"}`);
		add(`${side.role} state readable`, side.state?.success === true, side.state?.success === true ? `tick ${side.state.tick}` : side.state?.error ?? "not read");
	}
	const fs = from.state?.success === true ? from.state : null;
	const ts = to.state?.success === true ? to.state : null;
	if (!fs || !ts) return checks;
	add("same module version", typeof fs.version === "string" && fs.version === ts.version, `${from.name} ${fs.version}, ${to.name} ${ts.version}`);
	add(`planet installed on both`, fs.planet_installed === true && ts.planet_installed === true, `${from.name} ${fs.planet_installed}, ${to.name} ${ts.planet_installed}`);
	add(`${planet} unavailable on ${from.name} under its applied policy`, fs.policy_applied === true && fs.disabled === true,
		fs.policy_applied ? `default ${fs.default_planet}; ${planet} ${fs.disabled ? "disabled" : "not disabled"}` : "no planet policy is applied");
	add(`default planet known on ${from.name}`, typeof fs.default_planet === "string", fs.default_planet ?? "the directory names no default planet");
	const owners = array(fs.planet?.other_servers ?? []);
	add(`Gateway directory on ${from.name} lists exactly one server with ${planet}`, owners.length === 1,
		owners.map(server => `${server.name} (id ${server.id})`).join(", ") || "none");
	if (owners.length === 1) {
		add(`that server is ${to.name}`, owners[0].id === to.id, `${owners[0].name} (id ${owners[0].id})`);
		add(`${owners[0].name} is online in the directory`, owners[0].online === true, owners[0].online ? "online" : "offline");
	}
	const route = fs.planet ?? {};
	add(`the route on ${from.name} sends a stop at ${planet} through the Gateway`, route.status === "routed",
		`${route.status ?? "not listed"}${route.target ? ` to ${route.target}` : ""}${route.reason ? `: ${route.reason}` : ""}`);
	add(`${planet} unlocked for the player force on ${to.name}`, ts.unlocked === true, ts.unlocked ? "unlocked" : "locked");
	const prefixed = [...array(fs.prefixed).map(name => `${name} on ${from.name}`), ...array(ts.prefixed).map(name => `${name} on ${to.name}`)];
	add(`no ${NAME_PREFIX} platform on either instance`, prefixed.length === 0, prefixed.join(", ") || "none");
	const players = `${from.name} ${fs.players ?? "unknown"}, ${to.name} ${ts.players ?? "unknown"}`;
	add(allowPlayers ? "connected players allowed by --allow-players" : "no player connected to either instance",
		allowPlayers || (fs.players === 0 && ts.players === 0), players);
	return checks;
}

export async function guardedCleanup(io, instance, platform, name) {
	const found = platform?.platform_name;
	assert.ok(NAME_PATTERN.test(found ?? ""), `Refusing to remove ${JSON.stringify(found)}: not a ${NAME_PREFIX} platform`);
	assert.equal(found, name, `Refusing to remove ${JSON.stringify(found)}: not this run's platform ${name}`);
	return cleanupProbe(byId(io), String(instance.id), identity(platform));
}

async function resolveInstance(io, role, value) {
	try {
		const row = instanceByNameOrId(parseCtlJson(await io.ctl("instance", "list", "--output", "json"), "instance list"), value);
		return { role, name: row.name, id: row.id, status: row.status };
	} catch (error) {
		return { role, name: value, error: error.message };
	}
}

async function readState(io, side, planet) {
	if (side.error) return side;
	try {
		return { ...side, state: precheckState(await io.luaById(String(side.id), precheckLua()), planet) };
	} catch (error) {
		return { ...side, state: { success: false, error: error.message } };
	}
}

async function linkCheck(io, from, to) {
	const check = `${from.name} and ${to.name} are linked`;
	try {
		await assertLinked(io.ctl, from.id, to.id);
		return { check, ok: true, detail: "linked" };
	} catch (error) {
		return { check, ok: false, detail: error.message };
	}
}

async function moduleLog(io, instance, name, planet) {
	const rows = parseCtlJson(await io.ctl("log", "query", "--instance", String(instance.id), "--limit", "5000", "--output", "json"), "log query");
	const marks = {
		gateway_stop_inserted: `[Gateway] Planet route: platform '${name}' sent to the Gateway for '${planet}'`,
		arrived_at_gateway: `[Gateway] Planet route transfer started: platform '${name}' for '${planet}'`,
	};
	const found = {};
	for (const row of rows) {
		for (const [event, text] of Object.entries(marks)) {
			if (!found[event] && String(row?.message ?? "").includes(text)) found[event] = { at: row.timestamp, message: String(row.message).trim() };
		}
	}
	return found;
}

export async function runFlight(io, options, { now, err, name }) {
	const { planet } = options;
	const record = { cluster: options.cluster, planet, mode: options.dryRun ? "dry-run" : "yes", shortenFlight: options.shortenFlight,
		timeoutSeconds: options.timeoutSeconds, fluids: FLUIDS_EXCLUDED, checks: [], observations: [], failures: [] };
	let from = await resolveInstance(io, "from", options.from);
	let to = await resolveInstance(io, "to", options.to);
	record.from = { name: from.name, id: from.id ?? null };
	record.to = { name: to.name, id: to.id ?? null };
	err.write(`route-flight on cluster ${options.cluster}: from ${JSON.stringify(from.name)} (id ${from.id ?? "unresolved"}) to ${JSON.stringify(to.name)} (id ${to.id ?? "unresolved"}), planet ${planet}, ${options.dryRun ? "dry run (creates nothing)" : `--yes${options.shortenFlight ? " --shorten-flight" : ""}`}\n`);
	if (!from.error && !to.error && from.id === to.id) {
		record.checks.push({ check: "--from and --to are different instances", ok: false, detail: `both resolve to id ${from.id}` });
	} else {
		from = await readState(io, from, planet);
		to = await readState(io, to, planet);
		record.checks = evaluatePreconditions({ planet, from, to, allowPlayers: options.allowPlayers });
		if (!from.error && !to.error) record.checks.unshift(await linkCheck(io, from, to));
		record.players = { [from.name]: from.state?.players ?? null, [to.name]: to.state?.players ?? null };
		record.from.precheck = from.state ?? null;
		record.to.precheck = to.state ?? null;
	}
	for (const check of record.checks) err.write(`${check.ok ? "ok  " : "FAIL"} ${check.check}: ${check.detail}\n`);
	if (record.checks.some(check => !check.ok)) {
		record.verdict = "NOT READY";
		return { record, code: EXIT_NOT_READY };
	}
	if (options.dryRun) {
		record.verdict = "READY";
		return { record, code: EXIT_PASS };
	}
	return fly(io, options, { now, err, name, record, from, to });
}

async function fly(io, options, { now, err, name, record, from, to }) {
	const { planet } = options;
	const fromId = String(from.id);
	const toId = String(to.id);
	const seen = {};
	const observe = (event, instance, tick, detail = {}) => {
		if (seen[event]) return;
		seen[event] = true;
		const entry = { event, at: new Date(now()).toISOString(), instance, tick: tick ?? null, ...detail };
		record.observations.push(entry);
		err.write(`${entry.at} ${event} on ${instance}${tick === undefined || tick === null ? "" : ` at tick ${tick}`}\n`);
	};
	const fail = message => { record.failures.push(message); err.write(`FAIL ${message}\n`); };
	assert.ok(NAME_PATTERN.test(name), "Refusing a platform name without the route-flight prefix");
	record.platform = { name };
	let created = null;
	let lastSeen = null;
	let transferId = null;
	let completed = false;
	let destination = null;
	try {
		let reply;
		try {
			reply = await io.luaById(fromId, createLua(name, from.state.default_planet));
		} catch (error) {
			reply = { success: false, error: error.message };
		}
		record.create = { success: reply?.success === true, error: reply?.error ?? null, platform_index: reply?.platform_index ?? null };
		if (Number.isSafeInteger(reply?.platform_index)) {
			created = unique((await listPlatforms(byId(io), fromId)).filter(p => p.platform_name === name), p => p.platform_index === reply.platform_index, "created platform") ?? null;
		}
		if (reply?.success !== true) throw new Error(`creating the platform failed: ${reply?.error ?? JSON.stringify(reply)}`);
		assert.ok(created, "the created platform is not listed on --from at the index the create reply named");
		identity(created);
		const predicted = typeof reply.recovery_epoch === "string" && Number.isSafeInteger(reply.hub_unit_number) ? `lineage:${reply.recovery_epoch}:${reply.hub_unit_number}` : null;
		record.platform.source = { platform_index: created.platform_index, platform_uid: created.platform_uid, surface_index: created.surface_index,
			lineage: created.lineage ?? predicted, lineage_source: created.lineage ? "list_platforms" : "predicted from the recovery epoch and hub unit number" };
		record.fluidsInserted = reply.fluids_inserted;
		observe("created", from.name, reply.tick, { platform_index: created.platform_index, origin: from.state.default_planet });
		const before = checked(await io.luaById(fromId, countLua(created.platform_index, name)));
		record.cargo = { source: { tick: before.tick, items: before.items, entities: before.entities, fluids: before.fluids } };
		for (const [item, count] of CARGO) {
			assert.equal(before.items?.[`${item}/normal`], count, `the source census does not show the ${count} ${item} loaded into the hub`);
		}
		for (const entity of COMPARED_ENTITIES) assert.equal(before.entities?.[entity], 1, `the source census does not show one ${entity}`);
		const started = checked(await io.luaById(fromId, goLua(created.platform_index, name, planet)));
		observe("unpaused", from.name, started.tick, { stop: planet });
		const deadline = now() + options.timeoutSeconds * 1000;
		let jobId = null;
		for (;;) {
			if (now() >= deadline) throw new Error(`timed out after ${options.timeoutSeconds} s before the transfer began`);
			const view = checked(await io.luaById(fromId, viewLua(created.platform_index, name)));
			lastSeen = { instance: from.name, ...view };
			if (view.absent) break;
			if (view.current_temporary && view.current_station === GATEWAY_HUB && view.next_station === planet) {
				observe("gateway_stop_inserted", from.name, view.tick, { records: view.record_count });
			}
			if (view.connection && view.state === "on_the_path") observe("departed", from.name, view.tick, { connection: view.connection, distance: view.distance });
			if (options.shortenFlight && !seen.flight_shortened && view.connection && view.current_temporary && view.current_station === GATEWAY_HUB) {
				const shortened = checked(await io.luaById(fromId, shortenLua(created.platform_index, name)));
				observe("flight_shortened", from.name, shortened.tick, { connection: shortened.connection, distance_before: shortened.distance_before, distance_after: shortened.distance_after });
			}
			if (view.location === GATEWAY_HUB && !view.connection) observe("arrived_at_gateway", from.name, view.tick, { evidence: "poll", state: view.state, paused: view.paused, locked: view.locked });
			if (view.locked) {
				jobId = view.lock_job_id ?? null;
				observe("source_locked", from.name, view.tick, { lock_kind: view.lock_kind, job_id: jobId });
				break;
			}
			await io.sleep(POLL_MS);
		}
		const read = () => transferRows(io);
		let row;
		for (;;) {
			row = unique(await read(), r => r.platformName === name && r.sourceInstanceId === from.id && r.operationType === "transfer", "transfer record");
			if (row) break;
			if (now() >= deadline) throw new Error(`timed out after ${options.timeoutSeconds} s: no transfer record for ${name} from ${from.name}`);
			await io.sleep(POLL_MS);
		}
		transferId = row.transferId;
		record.transfer = { transferId, status: row.status };
		if (jobId !== null) assert.equal(transferId, `${from.id}:${jobId}`, "The transfer record does not belong to the observed source lock");
		observe("transfer_record_seen", "controller", null, { transferId, status: row.status, startedAt: row.startedAt ?? null });
		const summary = await waitForTransfer({ read, transferId, sourceId: from.id, targetId: to.id,
			timeoutMs: Math.max(1, deadline - now()), sleep: io.sleep, now });
		completed = true;
		record.transfer = { transferId, status: summary.status, startedAt: summary.startedAt ?? null, completedAt: summary.completedAt };
		observe("transfer_completed", "controller", null, { transferId, completedAt: summary.completedAt });
		const receipt = checked(await io.luaById(toId, destinationReceiptLua(transferId))).receipt;
		assert.equal(receipt?.transfer_id, transferId, "Destination release receipt unavailable");
		const listed = identity(unique(await listPlatforms(byId(io), toId), p => p.platform_index === receipt.platform_index, "destination platform"));
		record.platform.destination = { platform_index: listed.platform_index, platform_uid: listed.platform_uid, surface_index: listed.surface_index,
			lineage: receipt.lineage ?? null, generation: receipt.generation ?? null };
		for (const field of ["platform_uid", "surface_index", "force_name"]) assert.equal(listed[field], receipt[field], `Destination ${field} differs from its receipt`);
		assert.equal(listed.platform_name, name, "The destination platform has another name");
		const expected = record.platform.source.lineage;
		assert.ok(typeof expected === "string" && receipt.lineage === expected,
			`Destination lineage ${receipt.lineage ?? "missing"} is not the lineage ${expected ?? "unknown"} of the platform this run created`);
		destination = listed;
		const remaining = (await listPlatforms(byId(io), fromId)).filter(p => p.platform_name === name || p.platform_uid === created.platform_uid);
		assert.equal(remaining.length, 0, `${name} is still listed on ${from.name}`);
		const gone = checked(await io.luaById(fromId, viewLua(created.platform_index, name)));
		assert.ok(gone.absent && !gone.same_name_elsewhere, `${name} is still present on ${from.name}`);
		observe("absent_on_source", from.name, gone.tick);
		const arrived = checked(await io.luaById(toId, viewLua(destination.platform_index, name)));
		lastSeen = { instance: to.name, ...arrived };
		assert.ok(!arrived.absent, `${name} is not present on ${to.name}`);
		assert.ok(arrived.current_station === planet && !arrived.current_temporary,
			`${name} on ${to.name} has ${arrived.current_temporary ? "a temporary " : ""}stop ${arrived.current_station ?? "none"} as current stop, not ${planet}`);
		observe("present_on_destination", to.name, arrived.tick, { current_stop: arrived.current_station, state: arrived.state, connection: arrived.connection, location: arrived.location });
		const after = checked(await io.luaById(toId, countLua(destination.platform_index, name)));
		record.cargo.destination = { tick: after.tick, items: after.items, entities: after.entities, fluids: after.fluids };
		record.cargo.differences = compareItems(record.cargo.source.items, after.items);
		const pick = entities => Object.fromEntries(COMPARED_ENTITIES.map(entity => [entity, entities?.[entity] ?? 0]));
		record.cargo.entityDifferences = compareItems(pick(record.cargo.source.entities), pick(after.entities));
		const differing = [...record.cargo.differences, ...record.cargo.entityDifferences];
		if (differing.length === 0) observe("cargo_matched", to.name, after.tick, { itemKinds: Object.keys(after.items ?? {}).length, entities: pick(after.entities) });
		else fail(`totals differ: ${differing.map(d => `${d.item} ${d.source} -> ${d.destination}`).join(", ")}`);
	} catch (error) {
		record.failures.push(error.message);
		err.write(`FAIL ${error.message}\n`);
	}
	if (created && !seen.arrived_at_gateway) {
		try {
			const logged = await moduleLog(io, from, name, planet);
			record.moduleLog = logged;
			if (logged.arrived_at_gateway) observe("arrived_at_gateway", from.name, null, { evidence: "instance log", logged_at: logged.arrived_at_gateway.at, message: logged.arrived_at_gateway.message });
			if (logged.gateway_stop_inserted && !seen.gateway_stop_inserted) observe("gateway_stop_inserted", from.name, null, { evidence: "instance log", logged_at: logged.gateway_stop_inserted.at });
		} catch (error) {
			record.moduleLog = { error: error.message };
		}
	}
	record.arrivalEvidence = record.observations.find(entry => entry.event === "arrived_at_gateway")?.evidence ?? null;
	record.lastSeen = lastSeen;
	record.flightShortened = seen.flight_shortened === true;
	const required = ["gateway_stop_inserted", "departed", "arrived_at_gateway", "transfer_completed", "absent_on_source", "present_on_destination", "cargo_matched"];
	record.missing = created ? required.filter(event => !seen[event]) : required;
	if (record.missing.length && record.failures.length === 0) fail(`not observed: ${record.missing.join(", ")}`);
	const transferEvidenced = seen.source_locked === true || seen.arrived_at_gateway === true || seen.transfer_record_seen === true || record.moduleLog?.error !== undefined;
	const passed = record.failures.length === 0 && record.missing.length === 0;
	record.cleanup = await settle(io, options, { name, from, to, created, destination, completed, transferId, transferEvidenced, passed, fail, err });
	record.verdict = record.failures.length === 0 && record.missing.length === 0 ? "PASS" : "FAIL";
	return { record, code: record.verdict === "PASS" ? EXIT_PASS : EXIT_FAIL };
}

async function locate(io, name, instances) {
	const found = [];
	for (const instance of instances) {
		try {
			for (const p of (await listPlatforms(byId(io), String(instance.id))).filter(p => p.platform_name === name)) {
				found.push({ instance: instance.name, platform_index: p.platform_index, is_locked: p.is_locked === true, lock_kind: p.lock_kind ?? null, state: p.state ?? null, space_location: p.space_location ?? null });
			}
		} catch (error) {
			found.push({ instance: instance.name, unreadable: error.message });
		}
	}
	return found;
}

async function transferRows(io) {
	return array(JSON.parse(lastLine(await io.ctl("surface-export", "list-transfers", "500"))));
}

async function settle(io, options, { name, from, to, created, destination, completed, transferId, transferEvidenced, passed, fail, err }) {
	if (!created) {
		const stray = await locate(io, name, [from, to]);
		if (stray.length) fail(`CLEANUP FAILED: ${name} exists but its creation was not confirmed; left in place: ${JSON.stringify(stray)}`);
		return { action: "none", remaining: stray };
	}
	if (options.keep) return { action: "kept", remaining: await locate(io, name, [from, to]) };
	const where = await locate(io, name, [from, to]);
	const leave = reason => {
		fail(`CLEANUP FAILED: ${name} left in place (${reason}): ${JSON.stringify(where)}`);
		for (const entry of where) err.write(`left: ${name} on ${entry.instance} at platform index ${entry.platform_index}; ${REMOVE_HINT}
`);
		return { action: "left", reason, remaining: where };
	};
	if (where.some(entry => entry.unreadable)) return leave("a platform listing was unreadable");
	if (where.length !== 1) return leave(where.length ? "it is listed more than once" : "it is not listed on either instance");
	const [entry] = where;
	if (entry.is_locked) return leave(`it is locked (${entry.lock_kind ?? "unknown"}) on ${entry.instance}`);
	let target;
	let platform;
	if (entry.instance === from.name && entry.platform_index === created.platform_index && transferId === null) {
		if (transferEvidenced) return leave("a transfer may have started (source lock, Gateway arrival or the module's log line seen, or the log unreadable) and has no completed record");
		let rows;
		try {
			rows = await transferRows(io);
		} catch (error) {
			return leave(`the controller transfer list could not be read: ${error.message}`);
		}
		const named = rows.filter(row => row?.sourceInstanceId === from.id && (row.platformName === name || row.platformName === `platform #${created.platform_index}`));
		if (named.length) return leave(`the controller lists ${named.map(row => `${row.transferId} (${row.status})`).join(", ")} for it`);
		target = from;
		platform = created;
	} else if (entry.instance === to.name && completed && destination && entry.platform_index === destination.platform_index) {
		if (!passed && !options.removeOnFailure) {
			const reason = "the run failed after a completed transfer; the destination copy is the failure artifact";
			err.write(`kept: ${name} on ${to.name} at platform index ${destination.platform_index} (${reason}); ${REMOVE_HINT}
`);
			return { action: "kept", reason, instance: to.name, platform_index: destination.platform_index, name, remaining: where };
		}
		target = to;
		platform = destination;
	} else {
		return leave(transferId ? `transfer ${transferId} is not completed with a released destination` : "its location does not match an identity this run established");
	}
	try {
		const swept = await guardedCleanup(io, target, platform, name);
		const remaining = await locate(io, name, [from, to]);
		if (remaining.length) fail(`CLEANUP FAILED: ${name} is still listed after cleanup: ${JSON.stringify(remaining)}`);
		return { action: "removed", instance: target.name, swept: swept.swept, remaining };
	} catch (error) {
		fail(`CLEANUP FAILED: ${name} on ${target.name}: ${error.message}`);
		return { action: "refused", instance: target.name, error: error.message, remaining: await locate(io, name, [from, to]) };
	}
}

function report(stream, context, error, code) {
	stream.write(`${context}${String(error?.stderr || error?.message || error).trim()}\n`);
	return code;
}

export async function main(argv, { out = process.stdout, err = process.stderr, run = withCluster, now = Date.now, lock = withWorkflowLock,
	write = writeFileSync, makeName = platformName } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, EXIT_USAGE); }
	if (options.help) { out.write(`${USAGE}\n`); return EXIT_PASS; }
	if (options.yes && options.cluster !== DEVELOPMENT && !options.allowRemote) {
		err.write(`Refusing --yes on cluster ${options.cluster}: it would create and fly a platform from ${options.from} to ${options.to} there. Add --allow-remote only with authorization for that cluster.\n`);
		return EXIT_USAGE;
	}
	let result;
	try {
		const work = () => run(options.cluster, io => runFlight(io, options, { now, err, name: makeName() }));
		result = options.yes ? await lock(work) : await work();
	} catch (error) {
		return report(err, `${options.from} -> ${options.to} on ${options.cluster}: `, error, EXIT_FAIL);
	}
	const text = `${JSON.stringify(result.record, null, 2)}\n`;
	out.write(text);
	if (options.out) write(options.out, text);
	err.write(`${result.record.verdict}${result.record.failures?.length ? `: ${result.record.failures.join("; ")}` : ""}\n`);
	return result.code;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
