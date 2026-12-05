#!/usr/bin/env node
// requires: Node 24 or newer (it imports the plugin's shared/planets.ts and shared/dto.ts through type stripping); a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); clusterioctl "instance config list --output json" for every instance; for the game side, running instances whose surface_export module has the get_planet_directory_json remote, and the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write, used here only for reads and addressed by instance id
// produces: per instance, its configured surface_export.planets, default_planet and disabled_planets with the planets the controller lists for it (the plugin's own planetSettings rule); for a running game, the module's own planet directory for the player force (each installed planet with hidden, here, unlocked, default, the other servers that list it and the route's status, target and reason), the applied default and unavailable planets and the Gateway targets as read from that directory, whether the Gateway is installed and unlocked, the loaded module version and the connected player count; then each planet with the servers that list it, flagged when none or several do, and each server with the plugin loaded flagged when its game applied no policy, another default planet, keeps a configured planet unavailable or lacks it, or (disabled_planets form) has another unavailable set (edited but not restarted); duplicate instance names are reported; a report, or JSON with --json and in --out; exit 1 when an instance's configuration or game could not be read (including a configuration reply without instance.name, a game without the surface_export module while the plugin is loaded, and a game whose build has no planet directory), 3 when every instance was read and something is flagged
// does not: change configuration or game state, evaluate planet policy, research or routing itself (the game's directory is the only source), flag a planets-form game that keeps an unlisted planet available, show a Gateway target that lists no planet installed in that game, print or keep any instance setting other than instance.name, surface_export.load_plugin and the three planet settings, read instances at the same instant, decide whether a flagged planet matters (a planet no schedule stops at can be listed by none, so exit 3 carries little signal on a cluster that does not place every planet), check that the controller pushed the current directory, or authorize running it on a shared or production cluster
import { writeFileSync } from "node:fs";
import url from "node:url";
import { listedPlanets, planetList, planetSettings } from "../../docker/seed-data/external_plugins/surface_export/shared/planets.ts";
import { ONE_GATE_NAME } from "../../docker/seed-data/external_plugins/surface_export/shared/dto.ts";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";
import { array } from "./platform-transfer.mjs";
import { flat, instanceAddress, listInstances, MODULE_CHECK } from "./platform-state.mjs";

export { listedPlanets, planetList, planetSettings };
export const EXIT_FLAGGED = 3;
export const GATEWAY_HUB = ONE_GATE_NAME;
const KEPT_SETTINGS = ["instance.name", "surface_export.load_plugin", "surface_export.planets", "surface_export.default_planet", "surface_export.disabled_planets"];

const USAGE = `usage: node tools/surface-export/planet-directory.mjs [--cluster dev|<name>] [--json] [--out <file>]

Reads each instance's planet settings and, for a running instance, what its game applied and holds.
Exit 0 when everything was read and nothing is flagged; ${EXIT_FLAGGED} when everything was read and a planet is
listed by no server or by several, or a server's game applied something other than its configuration;
1 when an instance's configuration or game could not be read; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, json: false, out: null, help: false };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (name === "--json") { options.json = true; continue; }
		if (!["--cluster", "--out"].includes(name)) throw new Error(`unsupported argument: ${argv[index]}`);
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

export function keptSettings(config) {
	return Object.fromEntries(KEPT_SETTINGS.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));
}

export function parseConfigReply(text, expectedId) {
	const line = String(text).split(/\r?\n/).map(candidate => candidate.trim()).findLast(candidate => candidate.startsWith("{"));
	let config = null;
	if (line !== undefined) {
		try { config = JSON.parse(line); }
		catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}
	if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("the reply is not a JSON configuration object");
	if (typeof config["instance.name"] !== "string" || config["instance.name"] === "") throw new Error("the reply has no instance.name");
	if (expectedId !== undefined && config["instance.id"] !== undefined && String(config["instance.id"]) !== String(expectedId)) {
		throw new Error(`the reply is for instance id ${config["instance.id"]}, not ${expectedId}`);
	}
	return keptSettings(config);
}

export const NO_DIRECTORY = "this build has no planet directory";
export const DIRECTORY_CHECK = `if not remote.interfaces["surface_export"].get_planet_directory_json then return {success = false, no_directory = true, error = "${NO_DIRECTORY}"} end`;
export const DIRECTORY_CALL = `remote.call("surface_export", "get_planet_directory_json")`;

export function gameLua() {
	return flat(`${MODULE_CHECK.replace("success = false,", "success = false, module_missing = true,")}
${DIRECTORY_CHECK}
local result = {success = true, tick = game.tick, players = #game.connected_players, directory = ${DIRECTORY_CALL},
gateway_installed = prototypes.space_location["${GATEWAY_HUB}"] ~= nil}
if result.gateway_installed then result.gateway_unlocked = game.forces.player.is_space_location_unlocked("${GATEWAY_HUB}") end
local ok, version = pcall(remote.call, "surface_export", "get_module_version")
if ok then result.version = version else result.version_error = tostring(version) end
return result`);
}

const message = error => String(error?.stderr || error?.message || error).trim().split("\n")[0];

export function parseDirectory(text) {
	if (typeof text !== "string") throw new Error("the planet directory reply is not a JSON string");
	let directory;
	try { directory = JSON.parse(text); }
	catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new Error("the planet directory reply is not JSON");
	}
	if (directory && typeof directory === "object" && typeof directory.error === "string") throw new Error(`the planet directory refused: ${directory.error}`);
	if (!directory || typeof directory !== "object" || !Array.isArray(directory.planets)) throw new Error("the planet directory reply has no planet list");
	return directory;
}

function targetsOf(planets) {
	const targets = new Map();
	for (const planet of planets) {
		for (const server of planet.otherServers) {
			if (!targets.has(server.id)) targets.set(server.id, { instanceName: server.name, instanceId: server.id, online: server.online, planets: [] });
			targets.get(server.id).planets.push(planet.name);
		}
	}
	return [...targets.values()];
}

export function normalizeGame(raw) {
	const directory = parseDirectory(raw.directory);
	const planets = directory.planets.map(planet => ({
		name: planet.planet, hidden: planet.hidden === true, here: planet.here === true, unlocked: planet.unlocked === true, default: planet.default === true,
		status: planet.status ?? null, target: planet.target ?? null, reason: planet.reason ?? null,
		otherServers: array(planet.other_servers ?? []).map(server => ({ id: server.id ?? null, name: server.name ?? null, online: server.online === true })),
	})).sort((a, b) => a.name.localeCompare(b.name));
	const policyApplied = directory.policy_applied === true;
	const directoryPresent = directory.directory_present === true;
	return {
		tick: raw.tick ?? null,
		version: raw.version ?? null,
		versionError: raw.version_error ?? null,
		players: raw.players ?? 0,
		gatewayInstalled: raw.gateway_installed === true,
		gatewayUnlocked: raw.gateway_installed === true ? raw.gateway_unlocked === true : null,
		policyApplied,
		directoryPresent,
		planets,
		policy: policyApplied ? {
			defaultPlanet: planets.find(planet => planet.default)?.name ?? null,
			disabled: planets.filter(planet => !planet.here).map(planet => planet.name),
		} : null,
		directory: directoryPresent ? targetsOf(planets) : null,
	};
}

export function gatewayLabel(game) {
	if (!game.gatewayInstalled) return "not installed";
	return game.gatewayUnlocked ? "installed, unlocked" : "installed, LOCKED";
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

export function policyDifferences(entry) {
	const game = entry.game;
	if (!game || !entry.settings || entry.loadPlugin === false) return [];
	if (!game.policy) return ["its game applied no planet policy"];
	const settings = entry.settings;
	const differences = [];
	if (game.policy.defaultPlanet !== settings.defaultPlanet) {
		differences.push(`default planet is ${settings.defaultPlanet} in the configuration but ${game.policy.defaultPlanet} in the game`);
	}
	const byName = new Map(game.planets.map(planet => [planet.name, planet]));
	const listed = listedPlanets(settings);
	const unavailable = listed.filter(name => byName.get(name)?.here === false);
	if (unavailable.length) differences.push(`configured planets unavailable in the game: ${unavailable.join(", ")}`);
	if (!settings.enabledPlanets.length) {
		const expected = [...new Set(settings.disabledPlanets)];
		if (!sameSet(expected, game.policy.disabled)) {
			const missing = expected.filter(name => !game.policy.disabled.includes(name));
			const extra = game.policy.disabled.filter(name => !expected.includes(name));
			differences.push(`unavailable planets differ from the configuration (${[
				missing.length ? `configured but available in the game: ${missing.join(", ")}` : null,
				extra.length ? `unavailable in the game but not configured: ${extra.join(", ")}` : null,
			].filter(Boolean).join("; ")})`);
		}
	}
	const absent = listed.filter(name => !byName.has(name));
	if (absent.length) differences.push(`configured planets not installed in the game: ${absent.join(", ")}`);
	return differences;
}

export function summarize(instances) {
	const counts = new Map();
	for (const entry of instances) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
	const label = entry => counts.get(entry.name) > 1 ? `${entry.name} (${entry.id})` : entry.name;
	const servers = instances.filter(entry => entry.settings && entry.loadPlugin);
	const names = new Set();
	for (const entry of instances) for (const planet of entry.game?.planets ?? []) if (!planet.hidden) names.add(planet.name);
	for (const entry of servers) for (const name of listedPlanets(entry.settings)) names.add(name);
	const planets = [...names].sort().map(name => {
		const listedBy = servers.filter(entry => listedPlanets(entry.settings).includes(name)).map(label);
		const flag = listedBy.length === 0 ? "listed by no server" : listedBy.length > 1 ? "listed by more than one server" : null;
		return { name, listedBy, flag };
	});
	const serverFlags = instances.map(entry => ({ name: label(entry), differences: policyDifferences(entry) })).filter(entry => entry.differences.length);
	return { planets, servers: serverFlags, flagged: planets.some(planet => planet.flag) || serverFlags.length > 0 };
}

export async function readDirectory(cluster, { run = withCluster } = {}) {
	return run(cluster, async io => {
		const problems = [];
		const instances = [];
		const { rows, duplicates: notes } = listInstances(io);
		if (rows.length === 0) problems.push("the controller listed no instances");
		for (const row of rows) {
			const entry = { name: row.name, id: row.id ?? null, status: row.status || "unknown", config: null, settings: null, loadPlugin: null, game: null };
			instances.push(entry);
			const label = `${row.name} (${row.id})`;
			let address;
			try { address = instanceAddress(row); }
			catch (error) { problems.push(`${label}: ${message(error)}`); continue; }
			try {
				entry.config = parseConfigReply(io.ctl("instance", "config", "list", address, "--output", "json"), address);
				entry.settings = planetSettings(entry.config["surface_export.planets"], entry.config["surface_export.default_planet"], entry.config["surface_export.disabled_planets"]);
				entry.loadPlugin = entry.config["surface_export.load_plugin"] !== false;
				entry.listed = listedPlanets(entry.settings);
			} catch (error) {
				entry.config = null;
				problems.push(`${label}: configuration unreadable: ${message(error)}`);
			}
			if (row.status !== "running") {
				entry.gameReason = `instance ${row.status || "status unknown"}`;
				problems.push(`${label}: ${entry.gameReason}; its game was not read`);
				continue;
			}
			let raw;
			try { raw = await io.luaById(address, gameLua()); }
			catch (error) { raw = { success: false, error: message(error) }; }
			if (raw?.success !== true) {
				entry.gameReason = raw?.no_directory === true ? NO_DIRECTORY : `game query failed: ${raw?.error ?? "the game returned no result"}`;
				if (raw?.module_missing === true && entry.loadPlugin === false) {
					entry.gameReason = "the surface_export module is not loaded, and surface_export.load_plugin is false";
					continue;
				}
				problems.push(`${label}: ${entry.gameReason}`);
				continue;
			}
			try { entry.game = normalizeGame(raw); }
			catch (error) {
				entry.gameReason = `game query failed: ${message(error)}`;
				problems.push(`${label}: ${entry.gameReason}`);
			}
		}
		return { cluster, takenAt: new Date().toISOString(), instances, summary: summarize(instances), notes, problems };
	});
}

export function formatReport(report) {
	const lines = [];
	for (const entry of report.instances) {
		lines.push(`${entry.name} (id ${entry.id}, ${entry.status})`);
		if (entry.settings) {
			const c = entry.config;
			lines.push(`  configured: planets ${JSON.stringify(c["surface_export.planets"] ?? "")}, default_planet ${JSON.stringify(c["surface_export.default_planet"] ?? "")}, disabled_planets ${JSON.stringify(c["surface_export.disabled_planets"] ?? "")} -> lists ${entry.listed.join(", ")}${entry.loadPlugin ? "" : " (plugin not loaded: not in the Gateway directory)"}`);
		}
		if (!entry.game) { if (entry.gameReason) lines.push(`  game: UNAVAILABLE (${entry.gameReason})`); continue; }
		const g = entry.game;
		lines.push(`  game: tick ${g.tick}, module ${g.version ?? `unknown (${g.versionError})`}, ${g.players} player${g.players === 1 ? "" : "s"} connected, Gateway ${gatewayLabel(g)}`);
		lines.push(g.policy ? `  applied policy: default ${g.policy.defaultPlanet}, unavailable ${g.policy.disabled.join(", ") || "none"}` : "  applied policy: NONE");
		for (const planet of g.planets) {
			lines.push(`    ${planet.name}${planet.hidden ? " (hidden)" : ""}: ${planet.unlocked ? "unlocked" : "locked"}${planet.here ? "" : ", unavailable here"}, ${planet.status}${planet.target ? ` to ${planet.target}` : ""}${planet.reason ? ` (${planet.reason})` : ""}`);
		}
		if (g.directory === null) lines.push("  Gateway directory: none received");
		else if (g.directory.length === 0) lines.push("  Gateway directory: no other server lists a planet installed here");
		else for (const target of g.directory) {
			lines.push(`  Gateway -> ${target.instanceName} (${target.instanceId}) ${target.online ? "online" : "OFFLINE"}: ${target.planets.join(", ")}`);
		}
	}
	lines.push("planets:");
	for (const planet of report.summary.planets) {
		lines.push(`  ${planet.name}: ${planet.listedBy.join(", ") || "-"}${planet.flag ? `  FLAG: ${planet.flag}` : ""}`);
	}
	for (const server of report.summary.servers) for (const difference of server.differences) lines.push(`FLAG: ${server.name}: ${difference}`);
	for (const note of report.notes ?? []) lines.push(`NOTE: ${note}`);
	for (const problem of report.problems) lines.push(`PROBLEM: ${problem}`);
	return `${lines.join("\n")}\n`;
}

function fail(stream, context, error, code, suffix = "") {
	stream.write(`${context}${message(error)}\n${suffix}`);
	return code;
}

export async function main(argv, { out = process.stdout, err = process.stderr, read = readDirectory, write = writeFileSync } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return fail(err, "", error, 2, `${USAGE}\n`); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let report;
	try { report = await read(options.cluster); }
	catch (error) { return fail(err, `${options.cluster}: `, error, 1); }
	const json = JSON.stringify(report, null, 2);
	if (options.out) write(options.out, `${json}\n`);
	out.write(options.json ? `${json}\n` : formatReport(report));
	if (options.out && !options.json) out.write(`saved ${options.out}\n`);
	if (report.problems.length) return 1;
	return report.summary.flagged ? EXIT_FLAGGED : 0;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
