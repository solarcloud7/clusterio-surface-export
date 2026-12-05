#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); clusterioctl instance list --output json; for each running instance, one fixed read-only Lua command sent with instance send-rcon
// produces: every instance's status from the instance list and, for each running instance, its connected player names and whether its game is tick-paused, as a table or JSON; exit 0, 3 with --require-empty when anyone is online, 4 when any instance's state could not be read or, with --require-empty, when the controller lists no instances (printed as 0 instances listed), 1 when the instance list could not be read, 2 for usage
// does not: run a command given on the command line, change game state, count a running instance whose reply failed, a starting, stopping, unassigned or unknown instance, or an empty instance list as evidence that nobody is online, see players who connect after their instance was read, or authorize stopping or deploying a cluster
import url from "node:url";
import { parseCtlJson } from "../shared/cluster-instances.mjs";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";

export const EXIT_ONLINE = 3;
export const EXIT_UNKNOWN = 4;

export const PLAYERS_COMMAND = "/sc local names = {} for _, player in pairs(game.connected_players) do names[#names + 1] = player.name end "
	+ "rcon.print(helpers.table_to_json({count = #game.connected_players, players = names, paused = game.tick_paused, tick = game.tick}))";

const USAGE = `usage: node tools/clusterio/online-players.mjs [--cluster dev|<name>] [--json] [--require-empty]

Lists every instance with its status and, for each running instance, the connected players and whether the
game is tick-paused. A stopped instance counts as empty; a running instance whose reply could not be read and
any instance that is neither running nor stopped is UNKNOWN, never empty.
Exit 0; ${EXIT_ONLINE} with --require-empty when any player is online (it wins over unknown); ${EXIT_UNKNOWN} when any instance's
state is unknown, or with --require-empty when the controller lists no instances (no evidence);
1 when the instance list cannot be read; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, json: false, requireEmpty: false, help: false };
	let clusterSeen = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") options.help = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--require-empty") options.requireEmpty = true;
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

export function parsePlayersReply(text) {
	const lines = String(text).split(/\r?\n/).map(part => part.trim()).filter(Boolean);
	const reply = lines.map(jsonObject).findLast(Boolean);
	if (!reply) throw new Error(`the instance replied without JSON: ${lines.at(-1)?.slice(0, 300) || "(empty)"}`);
	const players = Array.isArray(reply.players) ? reply.players
		: reply.players && typeof reply.players === "object" && Object.keys(reply.players).length === 0 ? [] : null;
	if (!Number.isSafeInteger(reply.count) || reply.count < 0 || players === null || players.length !== reply.count
		|| players.some(name => typeof name !== "string") || typeof reply.paused !== "boolean") {
		throw new Error(`the instance replied with an unexpected shape: ${JSON.stringify(reply).slice(0, 300)}`);
	}
	return { players, tickPaused: reply.paused, tick: Number.isSafeInteger(reply.tick) ? reply.tick : null };
}

function firstLine(error) {
	return String(error?.stderr || error?.message || error).trim().split(/\r?\n/)[0];
}

export async function readOnlinePlayers(cluster, { run = withCluster } = {}) {
	return run(cluster, async transport => {
		const rows = parseCtlJson(await transport.ctl("instance", "list", "--output", "json"), "instance list");
		const instances = [];
		for (const row of rows) {
			const base = { name: String(row?.name), id: row?.id ?? null, status: String(row?.status ?? "") };
			if (base.status === "stopped") { instances.push({ ...base, state: "stopped", players: [], tickPaused: null, tick: null }); continue; }
			if (base.status !== "running") {
				instances.push({ ...base, state: "unknown", players: null, tickPaused: null, tick: null, reason: `instance status is ${base.status || "missing"}` });
				continue;
			}
			try {
				const reply = parsePlayersReply(await transport.ctl("instance", "send-rcon", String(base.id), PLAYERS_COMMAND));
				instances.push({ ...base, state: "read", ...reply });
			} catch (error) {
				instances.push({ ...base, state: "unknown", players: null, tickPaused: null, tick: null, reason: `query failed: ${firstLine(error)}` });
			}
		}
		return summarize(cluster, instances);
	});
}

export function summarize(cluster, instances) {
	const online = instances.reduce((sum, row) => sum + (row.players?.length ?? 0), 0);
	const unknown = instances.filter(row => row.state === "unknown").length;
	return { cluster, online, unknown, instances };
}

export function exitCode(summary, { requireEmpty }) {
	if (requireEmpty && summary.online > 0) return EXIT_ONLINE;
	if (requireEmpty && summary.instances.length === 0) return EXIT_UNKNOWN;
	if (summary.unknown > 0) return EXIT_UNKNOWN;
	return 0;
}

export function formatTable(summary) {
	const rows = [["instance", "id", "status", "paused", "players"], ...summary.instances.map(row => [
		row.name, String(row.id ?? ""), row.status || "?",
		row.tickPaused === null ? (row.state === "unknown" ? "?" : "-") : row.tickPaused ? "yes" : "no",
		row.state === "unknown" ? `UNKNOWN: ${row.reason}` : row.players.length ? row.players.join(", ") : row.state === "stopped" ? "none (stopped)" : "none",
	])];
	const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
	const lines = rows.map(row => row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column])).join("  ").trimEnd());
	if (summary.instances.length === 0) return `${summary.cluster}: 0 instances listed
`;
	lines.push(`${summary.cluster}: ${summary.online} player${summary.online === 1 ? "" : "s"} online; `
		+ `${summary.unknown} of ${summary.instances.length} instance${summary.instances.length === 1 ? "" : "s"} unknown`);
	return `${lines.join("\n")}\n`;
}

function report(stream, context, error, code) {
	stream.write(`${context}${String(error?.stderr || error?.message || error).trim()}\n`);
	return code;
}

export async function main(argv, { run = withCluster, out = process.stdout, err = process.stderr } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let summary;
	try { summary = await readOnlinePlayers(options.cluster, { run }); }
	catch (error) { return report(err, `${options.cluster}: the instance list could not be read, so nobody is known to be offline: `, error, 1); }
	out.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : formatTable(summary));
	const code = exitCode(summary, options);
	if (code === EXIT_ONLINE) err.write(`NOT EMPTY: ${summary.online} player${summary.online === 1 ? "" : "s"} online on ${options.cluster}\n`);
	if (code === EXIT_UNKNOWN && summary.instances.length === 0) err.write(`UNKNOWN: ${options.cluster} listed 0 instances, so there is no evidence that nobody is online
`);
	else if (code === EXIT_UNKNOWN) err.write(`UNKNOWN: ${summary.unknown} instance${summary.unknown === 1 ? "" : "s"} on ${options.cluster} could not be read\n`);
	return code;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
