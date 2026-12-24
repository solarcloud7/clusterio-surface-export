#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json) whose running instances load the surface_export module; the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write, used here only for reads and addressed by instance id
// produces: for every player-force platform on every running instance (or the --instance and --platform named): name, index, surface index, state by its defines.space_platform_state name, paused, location, space connection and distance, scheduled-for-deletion tick, the schedule's current index and records (station, temporary, wait-condition count); the lock stored at its index (always counted as locked, as the module's index lookup does), checked against the platform the way SurfaceLock.matches_platform does: shown as another platform's lock only when its platform index, surface or platform identity positively differs, and as this index's lock with its identity marked unverified, and why, when the lock or the platform carries no readable identity (a startup lock may legally have none), with kind, phase as the module reads it, job id, quarantine owner and reason, resolution request and effective expiry; every destination hold that owns it; its stored route alert, marked stale where the module's next refresh drops or clears it; and, unless --no-cargo, the entity count, cargo pods still on its surface and item totals per item and quality across entity inventories including those pods; a table, or JSON with --json and in --out; duplicate instance names are reported; exit 1 when an instance is unknown or not running, its game lacks the surface_export module, a query or the game's Lua fails, the controller lists no instances, or a named platform is found on no instance
// does not: change game state, count items on belts, in inserter hands, on the ground, in cargo pods that already left the platform surface, or fluids, read instances at the same instant (each is read in turn, and a platform moving between instances mid-run can be seen twice or not at all), avoid the game stall of the cargo count (one full entity scan per platform in a single tick; --no-cargo skips it), read lock, hold or alert state through a module interface (it reads storage, which can lag the module's own refresh), or authorize running it on a shared or production cluster
import { writeFileSync } from "node:fs";
import url from "node:url";
import { DEVELOPMENT, parseInstanceList, withCluster } from "../shared/remote-cluster.mjs";
import { array } from "./platform-transfer.mjs";

export const MAX_LUA_BYTES = 3700;
export const EXPORT_LOCK_TTL_TICKS = 36000;

const USAGE = `usage: node tools/surface-export/platform-state.mjs [--cluster dev|<name>] [--instance <name|id>] [--platform <name>] [--no-cargo] [--json] [--out <file>]

Reads every player-force platform on every running instance, or only the instance and platform named.
A --platform without --instance is looked up on every instance; it is reported absent where it is not,
and the run fails only when no instance has it. The cargo count scans every entity of each platform in
one game tick; --no-cargo skips it. Exit 0 when everything asked for was read; 1 when an instance is
unknown or not running, its game lacks the surface_export module, a query or the game's Lua fails, or
a named platform is found nowhere; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, instance: null, platform: null, cargo: true, json: false, out: null, help: false };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (name === "--json") { options.json = true; continue; }
		if (name === "--no-cargo") { options.cargo = false; continue; }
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

export function flat(body) {
	const text = body.replace(/\s*\n\s*/g, " ").trim();
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > MAX_LUA_BYTES) throw new Error(`Lua body is ${bytes} bytes; the limit is ${MAX_LUA_BYTES}`);
	return text;
}

export const MODULE_CHECK = `if not remote.interfaces["surface_export"] then return {success = false, error = "the surface_export module is not loaded in this game"} end`;

export function platformsLua() {
	return flat(`${MODULE_CHECK}
local states = {}
for k, v in pairs(defines.space_platform_state) do states[#states + 1] = {name = k, value = v} end
local ids = storage.source_recovery_identities or {}
local epochs = storage.source_recovery_surface_epochs or {}
local jobs = storage.async_jobs or {}
local holds = storage.destination_holds or {}
local alerts = storage.surface_export_route_alerts or {}
local locks = {}
for key, lock in pairs(storage.locked_platforms or {}) do
local index = key
if type(key) ~= "number" and type(lock) == "table" then index = lock.platform_index end
if index ~= nil then locks[index] = lock end
end
local function uid_of(p, s)
local hub = p.hub
if not (s and hub and hub.valid) then return nil end
local r = ids[p.index]
if r and r.surface_index == s.index and r.hub_unit_number == hub.unit_number then return r.uid end
local e = epochs[s.index]
if e and hub.unit_number then return e .. ":" .. tostring(hub.unit_number) end
return nil
end
local function lock_view(lock, p, s)
if type(lock) ~= "table" then return {identity = "unreadable", unreadable = tostring(lock)} end
local uid = uid_of(p, s)
local identity = "ok"
if lock.platform_index ~= p.index then identity = "index"
elseif not s or lock.surface_index ~= s.index then identity = "surface"
elseif type(lock.platform_uid) ~= "string" or lock.platform_uid == "" then identity = "no_uid"
elseif uid == nil then identity = "uid_unknown"
elseif uid ~= lock.platform_uid then identity = "uid_differs" end
local q = type(lock.quarantine) == "table" and lock.quarantine or nil
local view = {identity = identity, kind = lock.kind, phase = lock.phase, job_id = lock.transfer_job_id, locked_tick = lock.locked_tick,
expires_tick = lock.expires_tick, job_running = lock.transfer_job_id ~= nil and jobs[lock.transfer_job_id] ~= nil,
platform_name = lock.platform_name, surface_index = lock.surface_index, resolution_request_id = lock.resolution_request_id}
if q then view.quarantine = {reason = q.reason, owner_job_id = q.owner_job_id, holder_instance_id = q.holder_instance_id} end
return view
end
local out = {}
for _, p in pairs(game.forces.player.platforms) do
if p.valid then
local s = p.surface
if not (s and s.valid) then s = nil end
local held = {}
for id, h in pairs(holds) do
if type(h) == "table" and s and h.surface_index == s.index and h.platform_index == p.index then held[#held + 1] = tostring(id) end
end
local a = alerts["player:" .. p.index]
local alert = nil
if type(a) == "table" then alert = {kind = a.kind, icon = a.icon, reason = a.reason, platform_name = a.platform_name} end
local schedule = nil
local ok, sch = pcall(p.get_schedule)
if not ok then schedule = {error = tostring(sch)}
elseif sch then
local records = {}
for _, r in pairs(sch.get_records() or {}) do
records[#records + 1] = {station = r.station, temporary = r.temporary == true, wait_conditions = #(r.wait_conditions or {})}
end
schedule = {current = sch.current, records = records}
end
local row = {name = p.name, index = p.index, state = p.state, paused = p.paused, distance = p.distance,
scheduled_for_deletion = p.scheduled_for_deletion, schedule = schedule, holds = held, alert = alert}
if s then row.surface_index = s.index end
if p.space_location then row.location = p.space_location.name end
if p.space_connection then row.connection = p.space_connection.name end
if locks[p.index] ~= nil then row.lock = lock_view(locks[p.index], p, s) end
out[#out + 1] = row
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
local totals, entities, pods = {}, 0, 0
local function add(inv)
if not inv then return end
for _, c in pairs(inv.get_contents()) do
local q = c.quality or "normal"
totals[c.name] = totals[c.name] or {}
totals[c.name][q] = (totals[c.name][q] or 0) + c.count
end
end
for _, e in pairs(p.surface.find_entities()) do
entities = entities + 1
if e.type == "cargo-pod" then
pods = pods + 1
add(e.get_inventory(defines.inventory.cargo_unit))
else
for i = 1, e.get_max_inventory_index() do add(e.get_inventory(i)) end
end
end
local items = {}
for name, byq in pairs(totals) do for q, count in pairs(byq) do items[#items + 1] = {name = name, quality = q, count = count} end end
return {success = true, tick = game.tick, entities = entities, cargo_pods = pods, items = items}`);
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

export function effectivePhase(lock) {
	if (lock.kind === "transfer" && (lock.phase === undefined || lock.phase === null)) return "pre_commit";
	return lock.phase ?? null;
}

export function effectiveExpiry(lock) {
	if (lock.kind !== "transfer" && lock.kind !== "export") return "never (lock kind does not expire)";
	if (effectivePhase(lock) === "committed") return "never (committed)";
	if (lock.kind === "transfer") return "never (transfer locks do not expire)";
	if (lock.job_running) return "deferred while its export job runs";
	if (!Number.isFinite(lock.locked_tick)) return "never (no locked tick)";
	return Number.isFinite(lock.expires_tick) ? lock.expires_tick : lock.locked_tick + EXPORT_LOCK_TTL_TICKS;
}

export const LOCK_IDENTITY = {
	ok: "matches", index: "platform index differs", surface: "surface differs", no_uid: "lock has no platform identity",
	uid_unknown: "platform identity unavailable", uid_differs: "platform identity differs", unreadable: "unreadable lock record",
};

export const LOCK_MISMATCH = new Set(["index", "surface", "uid_differs"]);

export function identityStatus(code) {
	if (code === "ok") return "matches";
	return LOCK_MISMATCH.has(code) ? "differs" : "unverified";
}

export function normalizeLock(raw) {
	const reason = LOCK_IDENTITY[raw.identity] ?? `unknown identity check ${raw.identity}`;
	const status = identityStatus(raw.identity);
	return {
		identityStatus: status, identity: status === "unverified" ? `unverified (${reason})` : reason, kind: raw.kind ?? null, phase: effectivePhase(raw), jobId: raw.job_id ?? null,
		lockedTick: raw.locked_tick ?? null, expires: effectiveExpiry(raw),
		platformName: raw.platform_name ?? null, surfaceIndex: raw.surface_index ?? null,
		quarantine: raw.quarantine ? { reason: raw.quarantine.reason ?? null, ownerJobId: raw.quarantine.owner_job_id ?? null,
			holderInstanceId: raw.quarantine.holder_instance_id ?? null } : null,
		resolutionRequestId: raw.resolution_request_id ?? null,
		...(raw.unreadable ? { unreadable: raw.unreadable } : {}),
	};
}

export function alertStaleness(alert, platform, states) {
	const reasons = [];
	if (alert.platform_name !== platform.name) reasons.push(`recorded for ${alert.platform_name ?? "an unnamed platform"}`);
	if ((platform.scheduled_for_deletion ?? 0) !== 0) reasons.push("platform scheduled for deletion");
	if (alert.kind === "no_path") {
		if (!platform.lock && stateName(platform.state, states) !== "no_path") reasons.push("platform no longer has no path");
	} else if (platform.paused !== true) {
		reasons.push("platform no longer paused");
	}
	return reasons;
}

export function normalizePlatform(raw, states) {
	const schedule = raw.schedule && !raw.schedule.error
		? { current: raw.schedule.current ?? null, records: array(raw.schedule.records ?? []).map(record => ({
			station: record.station ?? null, temporary: record.temporary === true, waitConditions: Number(record.wait_conditions) || 0 })) }
		: raw.schedule?.error ? { error: raw.schedule.error } : null;
	const lock = raw.lock ? normalizeLock(raw.lock) : null;
	const stale = raw.alert ? alertStaleness(raw.alert, raw, states) : [];
	const alert = raw.alert ? {
		source: "stored record", kind: raw.alert.kind ?? null, icon: raw.alert.icon ?? null, reason: localised(raw.alert.reason),
		platformName: raw.alert.platform_name ?? null, stale: stale.length > 0, staleReasons: stale,
	} : null;
	return {
		name: raw.name, index: raw.index, surfaceIndex: raw.surface_index ?? null,
		state: stateName(raw.state, states), stateValue: raw.state ?? null, paused: raw.paused === true,
		location: raw.location ?? null, connection: raw.connection ?? null,
		distance: raw.connection ? raw.distance ?? null : null,
		scheduledForDeletion: raw.scheduled_for_deletion ?? 0,
		schedule,
		locked: lock !== null,
		lock: lock && lock.identityStatus !== "differs" ? lock : null,
		unmatchedLock: lock && lock.identityStatus === "differs" ? lock : null,
		destinationHolds: array(raw.holds ?? []),
		routeAlert: alert,
	};
}

export function listInstances(io) {
	const rows = parseInstanceList(io.ctl("instance", "list"));
	const byName = new Map();
	for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row.id]);
	const duplicates = [...byName].filter(([, ids]) => ids.length > 1).map(([name, ids]) => `instance name ${name} is used by ids ${ids.join(", ")}`);
	return { rows, duplicates };
}

export function instanceAddress(row) {
	if (!/^\d+$/.test(String(row.id ?? ""))) throw new Error(`instance ${row.name} has no numeric id in the instance list`);
	return String(row.id);
}

export async function readPlatforms(cluster, { instance = null, platform = null, cargo = true } = {}, { run = withCluster } = {}) {
	return run(cluster, async io => {
		const problems = [];
		let { rows, duplicates: notes } = listInstances(io);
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
			const label = `${row.name} (${row.id})`;
			if (row.status !== "running") {
				entry.observation = "unavailable";
				entry.reason = `instance ${row.status || "status unknown"}`;
				problems.push(`${label}: ${entry.reason}`);
				continue;
			}
			let listed;
			try { listed = await io.luaById(instanceAddress(row), platformsLua()); }
			catch (error) { listed = { success: false, error: message(error) }; }
			const listFailure = failure(listed, "platform query");
			if (listFailure) {
				entry.observation = "unavailable";
				entry.reason = listFailure;
				problems.push(`${label}: ${listFailure}`);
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
				if (!cargo) continue;
				let counted;
				try { counted = Number.isSafeInteger(raw.surface_index) ? await io.luaById(instanceAddress(row), cargoLua(raw.index, raw.surface_index)) : { success: false, error: "the platform has no valid surface" }; }
				catch (error) { counted = { success: false, error: message(error) }; }
				const cargoFailure = failure(counted, "cargo count");
				if (cargoFailure) {
					view.cargoError = cargoFailure;
					problems.push(`${label}: ${raw.name}: ${cargoFailure}`);
					continue;
				}
				view.entities = counted.entities ?? 0;
				view.cargoPods = counted.cargo_pods ?? 0;
				view.items = array(counted.items ?? []).map(item => ({ name: item.name, quality: item.quality ?? "normal", count: item.count }))
					.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.quality.localeCompare(b.quality));
			}
			if (platform !== null && entry.platforms.length === 0) entry.absent = platform;
		}
		if (platform !== null && found === 0 && !unresolved) {
			problems.push(`platform ${platform} not found on ${instance === null ? "any observed instance" : instance}`);
		}
		return { cluster, takenAt: new Date().toISOString(), instance, platform, cargo, instances, notes, problems };
	});
}

function itemLabel(item) {
	return `${item.name}${item.quality && item.quality !== "normal" ? `@${item.quality}` : ""} ${item.count}`;
}

const COLUMNS = ["instance", "tick", "index", "name", "surface", "state", "paused", "where", "deletion", "schedule", "lock", "holds", "stored route alert", "entities"];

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

export function lockLabel(p) {
	const describe = lock => [
		lock.kind ?? "plain", lock.phase, lock.jobId && `job ${lock.jobId}`,
		lock.quarantine && `quarantine ${lock.quarantine.reason ?? "?"}${lock.quarantine.ownerJobId ? ` owner job ${lock.quarantine.ownerJobId}` : ""}${lock.quarantine.holderInstanceId ? ` holder ${lock.quarantine.holderInstanceId}` : ""}`,
		lock.resolutionRequestId && `resolving ${lock.resolutionRequestId}`,
		`expires ${lock.expires}`, lock.unreadable && `unreadable ${lock.unreadable}`,
	].filter(Boolean).join(" ");
	if (p.lock && p.lock.identityStatus === "unverified") return `LOCK AT THIS INDEX, identity ${p.lock.identity}: ${describe(p.lock)}`;
	if (p.lock) return describe(p.lock);
	if (p.unmatchedLock) return `ANOTHER PLATFORM'S LOCK at this index (${p.unmatchedLock.identity}; for ${p.unmatchedLock.platformName ?? "?"} surface ${p.unmatchedLock.surfaceIndex ?? "?"}): ${describe(p.unmatchedLock)}`;
	return "-";
}

function platformRow(entry, p, cargo) {
	const where = p.connection ? `${p.connection} ${p.distance === null ? "?" : Number(p.distance).toFixed(3)}` : p.location ?? "?";
	const alert = p.routeAlert ? `${p.routeAlert.kind}: ${p.routeAlert.reason}${p.routeAlert.stale ? ` (STALE: ${p.routeAlert.staleReasons.join(", ")})` : ""}` : "-";
	const entities = !cargo ? "-" : p.cargoError ? "?" : `${p.entities}${p.cargoPods ? ` (${p.cargoPods} cargo pods)` : ""}`;
	return [entry.name, entry.tick, p.index, p.name, p.surfaceIndex ?? "?", p.state, p.paused ? "yes" : "no", where,
		p.scheduledForDeletion || "-", scheduleLabel(p.schedule), lockLabel(p), p.destinationHolds.join(", ") || "-", alert, entities];
}

export function formatReport(report) {
	const rows = [];
	const notes = [];
	const cargo = [];
	const counted = report.cargo !== false;
	for (const entry of report.instances) {
		if (entry.observation !== "observed") { notes.push(`${entry.name} (${entry.id}): UNAVAILABLE (${entry.reason})`); continue; }
		if (entry.absent !== undefined) { notes.push(`${entry.name} (tick ${entry.tick}): platform ${entry.absent} absent`); continue; }
		if (entry.platforms.length === 0) notes.push(`${entry.name} (tick ${entry.tick}): no platforms`);
		for (const p of entry.platforms) {
			rows.push(platformRow(entry, p, counted));
			if (!counted) continue;
			const items = p.cargoError ? `UNREADABLE (${p.cargoError})` : p.items.length ? p.items.map(itemLabel).join(", ") : "none";
			cargo.push(`  ${entry.name} #${p.index} ${p.name}: ${items}`);
		}
	}
	const lines = rows.length ? table(COLUMNS, rows) : [];
	if (cargo.length) lines.push("", "items across entity inventories and cargo pods on the platform surface:", ...cargo);
	if (rows.length && !counted) lines.push("", "cargo not counted (--no-cargo)");
	if (notes.length) lines.push(...(lines.length ? [""] : []), ...notes);
	for (const note of report.notes ?? []) lines.push(`NOTE: ${note}`);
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
	try { report = await read(options.cluster, { instance: options.instance, platform: options.platform, cargo: options.cargo }); }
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
