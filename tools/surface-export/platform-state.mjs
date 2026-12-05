#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json) whose running instances load the surface_export module; the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write, used here only for reads
// produces: for every player-force platform on every running instance (or the --instance and --platform named): name, index, surface index, state by its defines.space_platform_state name, paused, location, space connection and distance, scheduled-for-deletion tick, the schedule's current index and records (station, temporary, wait-condition count), the stored transfer lock (kind, phase, job id, ticks), the destination hold that owns it, its route alert, the entity count and item totals per item and quality across entity inventories; a table, or JSON with --json and in --out; exit 1 when an instance is unknown or not running, a query or the game's Lua fails, or a named platform is found on no instance
// does not: change game state, count items on belts, in inserter hands, on the ground or in flight in cargo pods, count fluids, read instances at the same instant (each is read in turn, and a platform moving between instances mid-run can be seen twice or not at all), avoid the game stall of scanning a large platform's entities, or authorize running it on a shared or production cluster
import { writeFileSync } from "node:fs";
import url from "node:url";
import { DEVELOPMENT, parseInstanceList, withCluster } from "../shared/remote-cluster.mjs";
import { array } from "./platform-transfer.mjs";

export const MAX_LUA_BYTES = 3700;

const USAGE = `usage: node tools/surface-export/platform-state.mjs [--cluster dev|<name>] [--instance <name|id>] [--platform <name>] [--json] [--out <file>]

Reads every player-force platform on every running instance, or only the instance and platform named.
A --platform without --instance is looked up on every instance; it is reported absent where it is not,
and the run fails only when no instance has it. Exit 0 when everything asked for was read; 1 when an
instance is unknown or not running, a query or the game's Lua fails, or a named platform is found
nowhere; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, instance: null, platform: null, json: false, out: null, help: false };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (name === "--json") { options.json = true; continue; }
		if (!["--cluster", "--instance", "--platform", "--out"].includes(name)) throw new Error(`unsupported argument: ${argv[index]}`);
		if (value === undefined) {
			value = argv[++index];
			if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
		}
		if (value === "") throw new Error(`${name} needs a value`);
		if (seen.has(name)) throw new Error(`${name} was given more than once`);
		seen.add(name);
		options[name.slice(2)] = value;
	}
	return options;
}

function flat(body) {
	const text = body.replace(/\s*\n\s*/g, " ").trim();
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > MAX_LUA_BYTES) throw new Error(`Lua body is ${bytes} bytes; the limit is ${MAX_LUA_BYTES}`);
	return text;
}

export function platformsLua() {
	return flat(`local states = {}
for k, v in pairs(defines.space_platform_state) do states[#states + 1] = {name = k, value = v} end
local locks = {}
for key, lock in pairs(storage.locked_platforms or {}) do
local index = type(key) == "number" and key or type(lock) == "table" and lock.platform_index
if index then locks[index] = lock end
end
local holds = storage.destination_holds or {}
local alerts = storage.surface_export_route_alerts or {}
local out = {}
for _, p in pairs(game.forces.player.platforms) do
if p.valid then
local s = p.surface
local surface_index = s and s.valid and s.index or nil
local lock = locks[p.index]
local lock_view = nil
if type(lock) == "table" then
lock_view = {kind = lock.kind, phase = lock.phase, job_id = lock.transfer_job_id, locked_tick = lock.locked_tick, expires_tick = lock.expires_tick, platform_name = lock.platform_name, surface_index = lock.surface_index}
elseif lock ~= nil then lock_view = {unreadable = tostring(lock)} end
local hold = nil
for id, h in pairs(holds) do
if type(h) == "table" and surface_index and h.surface_index == surface_index and h.platform_index == p.index then hold = tostring(id) end
end
local a = alerts["player:" .. p.index]
local alert = nil
if type(a) == "table" then alert = {kind = a.kind, icon = a.icon, reason = a.reason, platform_name = a.platform_name} end
local schedule = nil
local ok, sch = pcall(function() return p.get_schedule() end)
if not ok then schedule = {error = tostring(sch)}
elseif sch then
local records = {}
for _, r in pairs(sch.get_records() or {}) do
records[#records + 1] = {station = r.station, temporary = r.temporary == true, wait_conditions = #(r.wait_conditions or {})}
end
schedule = {current = sch.current, records = records}
end
out[#out + 1] = {name = p.name, index = p.index, surface_index = surface_index, state = p.state, paused = p.paused,
location = p.space_location and p.space_location.name or nil, connection = p.space_connection and p.space_connection.name or nil,
distance = p.distance, scheduled_for_deletion = p.scheduled_for_deletion, schedule = schedule, lock = lock_view, hold = hold, alert = alert}
end
end
return {success = true, tick = game.tick, states = states, platforms = out}`);
}

export function cargoLua(platformIndex, surfaceIndex) {
	if (!Number.isSafeInteger(platformIndex) || platformIndex < 1) throw new Error(`Invalid platform index: ${platformIndex}`);
	if (!Number.isSafeInteger(surfaceIndex) || surfaceIndex < 1) throw new Error(`Invalid surface index: ${surfaceIndex}`);
	return flat(`local p = game.forces.player.platforms[${platformIndex}]
if not (p and p.valid and p.surface and p.surface.valid and p.surface.index == ${surfaceIndex}) then
return {success = false, error = "platform ${platformIndex} on surface ${surfaceIndex} is gone or changed since it was listed"}
end
local totals, entities = {}, 0
for _, e in pairs(p.surface.find_entities()) do
entities = entities + 1
for i = 1, e.get_max_inventory_index() do
local inv = e.get_inventory(i)
if inv then
for _, c in pairs(inv.get_contents()) do
local q = c.quality or "normal"
totals[c.name] = totals[c.name] or {}
totals[c.name][q] = (totals[c.name][q] or 0) + c.count
end
end
end
end
local items = {}
for name, byq in pairs(totals) do for q, count in pairs(byq) do items[#items + 1] = {name = name, quality = q, count = count} end end
return {success = true, tick = game.tick, entities = entities, items = items}`);
}

export function stateName(value, states) {
	const match = array(states ?? []).find(entry => entry?.value === value);
	if (match) return match.name;
	return value === undefined || value === null ? "unknown" : `unknown(${value})`;
}

export function localised(value) {
	if (typeof value === "string" || typeof value === "number") return String(value);
	if (!Array.isArray(value)) return value === undefined || value === null ? "" : JSON.stringify(value);
	const [key, ...parameters] = value;
	if (key === "") return parameters.map(localised).join("");
	if (typeof key === "string" && parameters.length === 0) return key.split(".").at(-1);
	return `${key}(${parameters.map(localised).join(", ")})`;
}

const failure = (raw, what) => raw?.success === true ? null : `${what} failed: ${raw?.error ?? "the game returned no result"}`;
const message = error => String(error?.stderr || error?.message || error).trim().split("\n")[0];

export function normalizePlatform(raw, states) {
	const schedule = raw.schedule && !raw.schedule.error
		? { current: raw.schedule.current ?? null, records: array(raw.schedule.records ?? []).map(record => ({
			station: record.station ?? null, temporary: record.temporary === true, waitConditions: Number(record.wait_conditions) || 0 })) }
		: raw.schedule?.error ? { error: raw.schedule.error } : null;
	const lock = raw.lock ? {
		kind: raw.lock.kind ?? null, phase: raw.lock.phase ?? null, jobId: raw.lock.job_id ?? null,
		lockedTick: raw.lock.locked_tick ?? null, expiresTick: raw.lock.expires_tick ?? null,
		platformName: raw.lock.platform_name ?? null, surfaceIndex: raw.lock.surface_index ?? null,
		...(raw.lock.unreadable ? { unreadable: raw.lock.unreadable } : {}),
	} : null;
	const alert = raw.alert ? {
		kind: raw.alert.kind ?? null, icon: raw.alert.icon ?? null, reason: localised(raw.alert.reason),
		platformName: raw.alert.platform_name ?? null, stale: raw.alert.platform_name !== raw.name,
	} : null;
	return {
		name: raw.name, index: raw.index, surfaceIndex: raw.surface_index ?? null,
		state: stateName(raw.state, states), stateValue: raw.state ?? null, paused: raw.paused === true,
		location: raw.location ?? null, connection: raw.connection ?? null,
		distance: raw.connection ? raw.distance ?? null : null,
		scheduledForDeletion: raw.scheduled_for_deletion ?? 0,
		schedule, locked: lock !== null, lock, destinationHold: raw.hold ?? null, routeAlert: alert,
	};
}

export async function readPlatforms(cluster, { instance = null, platform = null } = {}, { run = withCluster } = {}) {
	return run(cluster, async io => {
		const problems = [];
		let rows = parseInstanceList(io.ctl("instance", "list"));
		let unresolved = false;
		if (rows.length === 0) { problems.push("the controller listed no instances"); unresolved = true; }
		if (instance !== null) {
			rows = rows.filter(row => row.name === instance || row.id === instance);
			if (rows.length === 0) { problems.push(`instance ${instance} not found`); unresolved = true; }
			if (rows.length > 1) { problems.push(`instance ${instance} is ambiguous: ${rows.map(row => `${row.name} (${row.id})`).join(", ")}`); rows = []; unresolved = true; }
		}
		const instances = [];
		let found = 0;
		for (const row of rows) {
			const entry = { name: row.name, id: row.id ?? null, status: row.status || "unknown" };
			instances.push(entry);
			if (row.status !== "running") {
				entry.observation = "unavailable";
				entry.reason = `instance ${row.status || "status unknown"}`;
				problems.push(`${row.name}: ${entry.reason}`);
				continue;
			}
			let listed;
			try { listed = await io.lua(row.name, platformsLua()); }
			catch (error) { listed = { success: false, error: message(error) }; }
			const listFailure = failure(listed, "platform query");
			if (listFailure) {
				entry.observation = "unavailable";
				entry.reason = listFailure;
				problems.push(`${row.name}: ${listFailure}`);
				continue;
			}
			entry.observation = "observed";
			entry.tick = listed.tick ?? null;
			const selected = array(listed.platforms ?? []).filter(raw => platform === null || raw.name === platform);
			entry.platforms = [];
			for (const raw of selected.sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.index - b.index)) {
				const view = normalizePlatform(raw, listed.states);
				entry.platforms.push(view);
				found += 1;
				let cargo;
				try { cargo = Number.isSafeInteger(raw.surface_index) ? await io.lua(row.name, cargoLua(raw.index, raw.surface_index)) : { success: false, error: "the platform has no valid surface" }; }
				catch (error) { cargo = { success: false, error: message(error) }; }
				const cargoFailure = failure(cargo, "cargo count");
				if (cargoFailure) {
					view.cargoError = cargoFailure;
					problems.push(`${row.name}: ${raw.name}: ${cargoFailure}`);
					continue;
				}
				view.entities = cargo.entities ?? 0;
				view.items = array(cargo.items ?? []).map(item => ({ name: item.name, quality: item.quality ?? "normal", count: item.count }))
					.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.quality.localeCompare(b.quality));
			}
			if (platform !== null && entry.platforms.length === 0) entry.absent = platform;
		}
		if (platform !== null && found === 0 && !unresolved) {
			problems.push(`platform ${platform} not found on ${instance === null ? "any observed instance" : instance}`);
		}
		return { cluster, takenAt: new Date().toISOString(), instance, platform, instances, problems };
	});
}

function itemLabel(item) {
	return `${item.name}${item.quality && item.quality !== "normal" ? `@${item.quality}` : ""} ${item.count}`;
}

const COLUMNS = ["instance", "tick", "index", "name", "surface", "state", "paused", "where", "deletion", "schedule", "lock", "hold", "route alert", "entities"];

export function table(header, rows) {
	const widths = header.map((title, column) => Math.max(title.length, ...rows.map(row => String(row[column]).length)));
	const line = cells => cells.map((cell, column) => String(cell).padEnd(widths[column])).join(" | ").trimEnd();
	return [line(header), widths.map(width => "-".repeat(width)).join("-+-"), ...rows.map(line)];
}

function scheduleLabel(schedule) {
	if (schedule?.error) return `UNREADABLE (${schedule.error})`;
	if (!schedule || schedule.records.length === 0) return "none";
	return `@${schedule.current ?? "?"} ${schedule.records.map((r, i) => `${i + 1}.${r.temporary ? "~" : ""}${r.station ?? "?"}[${r.waitConditions}]`).join(" ")}`;
}

function platformRow(entry, p) {
	const where = p.connection ? `${p.connection} ${p.distance === null ? "?" : Number(p.distance).toFixed(3)}` : p.location ?? "?";
	const lock = p.lock ? [p.lock.kind ?? "plain", p.lock.phase, p.lock.jobId && `job ${p.lock.jobId}`, p.lock.unreadable && `unreadable ${p.lock.unreadable}`].filter(Boolean).join(" ") : "-";
	const alert = p.routeAlert ? `${p.routeAlert.kind}: ${p.routeAlert.reason}${p.routeAlert.stale ? ` (stale, for ${p.routeAlert.platformName})` : ""}` : "-";
	return [entry.name, entry.tick, p.index, p.name, p.surfaceIndex ?? "?", p.state, p.paused ? "yes" : "no", where,
		p.scheduledForDeletion || "-", scheduleLabel(p.schedule), lock, p.destinationHold ?? "-", alert, p.cargoError ? "?" : p.entities];
}

export function formatReport(report) {
	const rows = [];
	const notes = [];
	const cargo = [];
	for (const entry of report.instances) {
		if (entry.observation !== "observed") { notes.push(`${entry.name}: UNAVAILABLE (${entry.reason})`); continue; }
		if (entry.absent !== undefined) { notes.push(`${entry.name} (tick ${entry.tick}): platform ${entry.absent} absent`); continue; }
		if (entry.platforms.length === 0) notes.push(`${entry.name} (tick ${entry.tick}): no platforms`);
		for (const p of entry.platforms) {
			rows.push(platformRow(entry, p));
			const items = p.cargoError ? `UNREADABLE (${p.cargoError})` : p.items.length ? p.items.map(itemLabel).join(", ") : "none";
			cargo.push(`  ${entry.name} #${p.index} ${p.name}: ${items}`);
		}
	}
	const lines = rows.length ? table(COLUMNS, rows) : [];
	if (cargo.length) lines.push("", "items across entity inventories:", ...cargo);
	if (notes.length) lines.push(...(lines.length ? [""] : []), ...notes);
	for (const problem of report.problems) lines.push(`PROBLEM: ${problem}`);
	return `${lines.join("\n")}\n`;
}

function fail(stream, context, error, code, suffix = "") {
	stream.write(`${context}${message(error)}\n${suffix}`);
	return code;
}

export async function main(argv, { out = process.stdout, err = process.stderr, read = readPlatforms, write = writeFileSync } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return fail(err, "", error, 2, `${USAGE}\n`); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let report;
	try { report = await read(options.cluster, { instance: options.instance, platform: options.platform }); }
	catch (error) { return fail(err, `${options.cluster}: `, error, 1); }
	const json = JSON.stringify(report, null, 2);
	if (options.out) write(options.out, `${json}\n`);
	out.write(options.json ? `${json}\n` : formatReport(report));
	if (options.out && !options.json) out.write(`saved ${options.out}\n`);
	return report.problems.length ? 1 : 0;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
