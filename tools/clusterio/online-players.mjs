#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); clusterioctl instance list --output json; for each running instance, one fixed read-only Lua command sent with instance send-rcon; for --require-idle, Surface Export 0.13.0-beta.3 or later in each game
// produces: every instance's status from the instance list and, for each running instance (all asked at the same time), its connected player names and whether its game is tick-paused; with --require-idle also its plugin version, locked ships, running jobs, unfinished import uploads, destination holds, latch re-arm jobs, pending arrivals and every ship; a table or JSON, ending with a verdict that names each instance in the way and why; exit 0, 3 with --require-empty or --require-idle when anyone is online, 5 with --require-idle when work is unfinished, 4 when any instance's state could not be read or, with either option, when the controller lists no instances (printed as 0 instances listed), 1 when the instance list could not be read, 2 for usage
// does not: run a command given on the command line, change game state, count a running instance whose reply failed, a starting, stopping, unassigned or unknown instance, or an empty instance list as evidence that nobody is online, count a stopped instance, a missing plugin or an unreadable value as idle, see players or transfers that start after their instance was read, or authorize stopping or deploying a cluster
import url from "node:url";
import { parseCtlJson } from "../shared/cluster-instances.mjs";
import { report } from "../shared/cluster-transport.mjs";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";

export const EXIT_ONLINE = 3;
export const EXIT_UNKNOWN = 4;
export const EXIT_BUSY = 5;

const READ_PLAYERS = "/sc local names = {} for _, player in pairs(game.connected_players) do names[#names + 1] = player.name end "
	+ "local reply = {count = #game.connected_players, players = names, paused = game.tick_paused, tick = game.tick} ";
const PRINT_REPLY = "rcon.print(helpers.table_to_json(reply))";
export const PLAYERS_COMMAND = READ_PLAYERS + PRINT_REPLY;

// The storage tables of unfinished work, with the name of the count and what one entry is.
const WORK = {
	locked_platforms: ["lockedShips", "locked ship"],
	async_jobs: ["jobs", "running export or import job"],
	import_sessions: ["uploads", "unfinished import upload"],
	destination_holds: ["holds", "destination hold"],
	latch_rearm_jobs: ["latchJobs", "latch re-arm job"],
	surface_export_pending_arrivals: ["pendingArrivals", "pending arrival"],
};

// The plugin creates async_jobs at every server start and the other tables on first use, so only async_jobs must exist.
// An import has no job until its last chunk has arrived; import_sessions keeps the finished uploads as receipts.
export const IDLE_COMMAND = READ_PLAYERS + `
local ok, problem = pcall(function()
local module = remote.interfaces["surface_export"]
if not (module and module.get_module_version) then error("the surface_export plugin is not loaded in this game", 0) end
reply.version = remote.call("surface_export", "get_module_version")
reply.work, reply.locks, reply.ships = {}, {}, {}
for _, key in pairs({${Object.keys(WORK).map(key => `"${key}"`).join(", ")}}) do
local entries = storage[key]
if key == "import_sessions" and entries then
local open = {}
for _, upload in pairs(entries.records) do
if upload.state == "receiving" or upload.state == "admitting" then open[#open + 1] = upload end
end
entries = open
end
if entries == nil and key ~= "async_jobs" then entries = {} end
if type(entries) == "table" then reply.work[key] = table_size(entries) end
end
if reply.work.locked_platforms then
for index, lock in pairs(storage.locked_platforms or {}) do
reply.locks[#reply.locks + 1] = tostring(type(lock) == "table" and lock.platform_name or index)
end
end
for _, force in pairs(game.forces) do for _, ship in pairs(force.platforms) do
local surface, hub = ship.surface, ship.hub
reply.ships[#reply.ships + 1] = {force = force.name, index = ship.index, name = ship.name, paused = ship.paused,
hub = hub ~= nil and hub.valid, location = ship.space_location and ship.space_location.name, surface = surface and surface.name,
entities = surface and surface.count_entities_filtered({}),
foundation = surface and surface.count_tiles_filtered({name = "space-platform-foundation"})}
end end
end)
if not ok then reply.problem = tostring(problem) end
`.replace(/\s*\n\s*/g, " ").trimStart() + PRINT_REPLY;

const USAGE = `usage: node tools/clusterio/online-players.mjs [--cluster dev|<name>] [--json] [--require-empty] [--require-idle]

Lists every instance with its status and, for each running instance, the connected players and whether the
game is tick-paused. A stopped instance counts as empty; a running instance whose reply could not be read and
any instance that is neither running nor stopped is UNKNOWN, never empty.
With --require-idle it also reads the locked ships, running export and import jobs, imports still being
received, destination holds, latch re-arm jobs, pending arrivals and every ship. Then a stopped instance, a
missing plugin and any value that could not be read are UNKNOWN too. The last line is the verdict and names each instance in the way, with the reason.
Exit 0; ${EXIT_ONLINE} with --require-empty or --require-idle when any player is online (it wins over busy and unknown);
${EXIT_BUSY} with --require-idle when any instance has unfinished work (it wins over unknown); ${EXIT_UNKNOWN} when any instance's
state is unknown, or with either option when the controller lists no instances (no evidence);
1 when the instance list cannot be read; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, json: false, requireEmpty: false, requireIdle: false, help: false };
	let clusterSeen = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--require-empty") options.requireEmpty = true;
		else if (arg === "--require-idle") options.requireIdle = true;
		else if (arg === "--cluster" || arg.startsWith("--cluster=")) {
			const value = arg === "--cluster" ? argv[++index] : arg.slice("--cluster=".length);
			if (value === undefined || value === "" || value.startsWith("-")) throw new Error("--cluster needs a name");
			if (clusterSeen) throw new Error("--cluster was given more than once");
			clusterSeen = true;
			options.cluster = value;
		} else throw new Error(`unsupported argument: ${arg}`);
	}
	return options;
}

function jsonObject(line) {
	if (!line.startsWith("{")) return null;
	try {
		const value = JSON.parse(line);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return null;
	}
}

function parseReply(text) {
	const lines = String(text).split(/\r?\n/).map(part => part.trim()).filter(Boolean);
	const reply = lines.map(jsonObject).findLast(Boolean);
	if (!reply) throw new Error(`the instance replied without JSON: ${lines.at(-1)?.slice(0, 300) || "(empty)"}`);
	return reply;
}

// Lua writes an empty list as {}.
const list = value => Array.isArray(value) ? value : value && typeof value === "object" && Object.keys(value).length === 0 ? [] : null;

export function parsePlayersReply(text) {
	const reply = parseReply(text);
	const players = list(reply.players);
	if (!Number.isSafeInteger(reply.count) || reply.count < 0 || players === null || players.length !== reply.count
		|| players.some(name => typeof name !== "string") || typeof reply.paused !== "boolean") {
		throw new Error(`the instance replied with an unexpected shape: ${JSON.stringify(reply).slice(0, 300)}`);
	}
	return { players, tickPaused: reply.paused, tick: Number.isSafeInteger(reply.tick) ? reply.tick : null };
}

const isCount = value => Number.isSafeInteger(value) && value >= 0;

function parseShip(ship) {
	const { force, index, name, paused, hub, location = null, surface = null, entities = null, foundation = null } = ship ?? {};
	const read = typeof force === "string" && Number.isSafeInteger(index) && typeof name === "string" && typeof paused === "boolean" && typeof hub === "boolean"
		&& (surface === null || (typeof surface === "string" && isCount(entities) && isCount(foundation)));
	return read ? { force, index, name, surface, entities, foundation, location, paused, hub } : null;
}

// A count that is missing from the reply stays null, and the reason says which one.
export function parseWorkReply(text) {
	const reply = parseReply(text);
	const work = Object.fromEntries(Object.entries(WORK).map(([key, [field]]) => [field, isCount(reply.work?.[key]) ? reply.work[key] : null]));
	const unread = Object.keys(WORK).filter(key => work[WORK[key][0]] === null);
	const version = typeof reply.version === "string" ? reply.version : null;
	const ships = list(reply.ships)?.map(parseShip);
	const complete = ships?.every(Boolean) ? ships : null;
	const reason = reply.problem ? String(reply.problem) : version === null ? "the plugin reported no version"
		: unread.length ? `could not read storage.${unread.join(", storage.")}` : complete === null ? "could not read the ships" : null;
	return { version, work, lockedShips: list(reply.locks) ?? [], ships: complete, ...(reason && { reason }) };
}

async function readInstance(transport, row, requireIdle) {
	const base = { name: String(row?.name), id: row?.id ?? null, status: String(row?.status ?? "") };
	const unread = { ...base, state: "unknown", players: null, tickPaused: null, tick: null };
	if (base.status === "stopped") {
		return { ...unread, state: "stopped", players: [], ...(requireIdle && { reason: "the instance is stopped, so its ships and jobs could not be read" }) };
	}
	if (base.status !== "running") return { ...unread, reason: `instance status is ${base.status || "missing"}` };
	try {
		const text = await transport.ctlAsync("instance", "send-rcon", String(base.id), requireIdle ? IDLE_COMMAND : PLAYERS_COMMAND);
		return { ...base, state: "read", ...parsePlayersReply(text), ...(requireIdle && parseWorkReply(text)) };
	} catch (error) {
		return { ...unread, reason: `query failed: ${error.message}` };
	}
}

export async function readOnlinePlayers(cluster, { run = withCluster, ...gates } = {}) {
	return run(cluster, async transport => {
		const rows = parseCtlJson(await transport.ctlAsync("instance", "list", "--output", "json"), "instance list");
		return summarize(cluster, await Promise.all(rows.map(row => readInstance(transport, row, gates.requireIdle))), gates);
	});
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function unfinishedWork(row) {
	return Object.values(WORK).filter(([field]) => row.work?.[field] > 0).map(([field, noun]) => plural(row.work[field], noun)
		+ (field === "lockedShips" && row.lockedShips.length ? ` (${row.lockedShips.join(", ")})` : ""));
}

export function summarize(cluster, instances, { requireEmpty = false, requireIdle = false } = {}) {
	const online = instances.reduce((sum, row) => sum + (row.players?.length ?? 0), 0);
	const unknown = instances.filter(row => row.reason).length;
	const busy = instances.filter(row => unfinishedWork(row).length).length;
	const inTheWay = instances.map(row => [row.name, [
		...(row.players?.length ? [`${row.players.join(", ")} online`] : []), ...unfinishedWork(row), ...(row.reason ? [`UNKNOWN, ${row.reason}`] : []),
	]]).filter(([, reasons]) => reasons.length).map(([name, reasons]) => `${name}: ${reasons.join(", ")}`).join("; ");
	const verdict = instances.length === 0 ? `${cluster}: 0 instances listed${requireEmpty || requireIdle ? ", so there is no evidence that nobody is online" : ""}`
		: `${cluster}: ${plural(online, "player")} online; ${unknown} of ${plural(instances.length, "instance")} unknown${requireIdle ? `; ${busy} busy` : ""}`
			+ (inTheWay ? `. ${requireIdle ? "NOT IDLE. " : ""}${inTheWay}` : requireIdle ? ". IDLE: every instance was read and none has unfinished work" : "");
	return { cluster, online, unknown, ...(requireIdle && { busy }), verdict, instances };
}

export function exitCode(summary, { requireEmpty, requireIdle }) {
	const gated = requireEmpty || requireIdle;
	if (gated && summary.online > 0) return EXIT_ONLINE;
	if (requireIdle && summary.busy > 0) return EXIT_BUSY;
	if (summary.unknown > 0 || (gated && summary.instances.length === 0)) return EXIT_UNKNOWN;
	return 0;
}

function columns(rows) {
	const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
	return rows.map(row => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd());
}

export function formatTable(summary) {
	if (summary.instances.length === 0) return `${summary.verdict}\n`;
	const idle = summary.busy !== undefined;
	const lines = columns([["instance", "id", "status", "paused", "players", ...(idle ? ["plugin", "unfinished work"] : [])], ...summary.instances.map(row => {
		const unknown = row.reason ? [`UNKNOWN: ${row.reason}`] : [];
		const players = row.players === null ? idle ? "?" : unknown[0] : row.players.join(", ") || (row.state === "stopped" ? "none (stopped)" : "none");
		return [row.name, String(row.id ?? ""), row.status || "?",
			row.tickPaused === null ? (row.state === "unknown" ? "?" : "-") : row.tickPaused ? "yes" : "no", players,
			...(idle ? [row.version ?? "?", [...unfinishedWork(row), ...unknown].join(", ") || "none"] : [])];
	})]);
	const ships = summary.instances.flatMap(row => (row.ships ?? []).map(ship => [row.name, ship.force, String(ship.index), ship.name,
		ship.surface ?? "none (not built yet)", String(ship.entities ?? "-"), String(ship.foundation ?? "-"),
		ship.location ?? (ship.surface === null ? "-" : "in transit"), ship.paused ? "yes" : "no", ship.hub ? "yes" : "no"]));
	if (ships.length) lines.push("", ...columns([["instance", "force", "index", "ship", "surface", "entities", "foundation", "location", "paused", "hub"], ...ships]), "");
	return `${[...lines, summary.verdict].join("\n")}\n`;
}

export async function main(argv, { run = withCluster, out = process.stdout, err = process.stderr } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let summary;
	try { summary = await readOnlinePlayers(options.cluster, { run, ...options }); }
	catch (error) { return report(err, `${options.cluster}: the instance list could not be read, so nobody is known to be offline: `, error, 1); }
	out.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : formatTable(summary));
	const code = exitCode(summary, options);
	if (code) err.write(`${{ [EXIT_ONLINE]: "NOT EMPTY", [EXIT_BUSY]: "BUSY", [EXIT_UNKNOWN]: "UNKNOWN" }[code]}: ${summary.verdict}\n`);
	return code;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
