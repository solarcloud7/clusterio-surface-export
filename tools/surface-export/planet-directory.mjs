#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); clusterioctl "instance config list" for every instance; for the game side, running instances that load the surface_export module and the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write, used here only for reads
// produces: per instance, its configured surface_export.planets, default_planet and disabled_planets with the planets the controller lists for it, the planet policy its game applied, each planet's player-force unlock and research state (no technology unlocks it, not researched, researched), the Gateway directory the game holds (target instance, online, planets), the loaded module version and the connected player count; then each planet with the servers that list it, flagged when none or several do, and each server flagged when its game applied a policy other than its configuration (edited but not restarted), applied none, or lacks a configured planet; a report, or JSON with --json and in --out; exit 1 when an instance's configuration or game could not be read, 3 when every instance was read and something is flagged
// does not: change configuration or game state, print or keep any instance setting other than instance.name, surface_export.load_plugin and the three planet settings, read instances at the same instant, decide whether a flagged planet matters (a planet no schedule stops at can be listed by none), check that the controller pushed the current directory, or authorize running it on a shared or production cluster
import { writeFileSync } from "node:fs";
import url from "node:url";
import { parseConfigList } from "../clusterio/reconcile.mjs";
import { DEVELOPMENT, parseInstanceList, withCluster } from "../shared/remote-cluster.mjs";
import { array } from "./platform-transfer.mjs";

export const EXIT_FLAGGED = 3;
export const GATEWAY_HUB = "surfexp_gateway_hub";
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

export function planetList(value) {
	return typeof value === "string" ? value.split(",").map(name => name.trim()).filter(Boolean) : [];
}

export function planetSettings(planets, defaultPlanet, disabledPlanets) {
	const enabledPlanets = [...new Set(planetList(planets))];
	if (enabledPlanets.length) return { defaultPlanet: enabledPlanets[0], disabledPlanets: [], enabledPlanets };
	return { defaultPlanet: String(defaultPlanet ?? "nauvis").trim(), disabledPlanets: planetList(disabledPlanets), enabledPlanets };
}

export function listedPlanets(settings) {
	return settings.enabledPlanets.length ? settings.enabledPlanets : [settings.defaultPlanet];
}

export function keptSettings(config) {
	return Object.fromEntries(KEPT_SETTINGS.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));
}

export function gameLua() {
	return `local f = game.forces.player
local pol = storage.surface_export_planet_policy
local research = {}
for _, t in pairs(f.technologies) do
for _, e in pairs(t.prototype.effects) do
if e.type == "unlock-space-location" then
local r = research[e.space_location] or {researched = false, technologies = {}}
research[e.space_location] = r
r.researched = r.researched or t.researched
r.technologies[#r.technologies + 1] = t.name
end
end
end
local prior = pol and pol.previous and pol.previous[f.index] or {}
local planets = {}
for name, planet in pairs(game.planets) do
local r = research[name]
planets[#planets + 1] = {name = name, hidden = planet.prototype.hidden, unlocked = f.is_space_location_unlocked(name),
researched = r and r.researched, technologies = r and r.technologies, prior_unlocked = prior[name] and prior[name].unlocked}
end
local policy = nil
if pol then
local disabled = {}
for name, v in pairs(pol.disabled or {}) do if v then disabled[#disabled + 1] = name end end
policy = {default_planet = pol.default_planet, disabled = disabled, instance_name = pol.instance_name}
end
local cfg = storage.surface_export_config
local hub = cfg and cfg.gateways and cfg.gateways.${GATEWAY_HUB}
local directory = nil
if type(hub) == "table" then
directory = {}
for _, t in ipairs(type(hub.targets) == "table" and hub.targets or {}) do
directory[#directory + 1] = {instance_name = t.instanceName, instance_id = t.instanceId, online = t.online == true,
planets = t.planets, has_planets = type(t.planets) == "table"}
end
end
local ok, version = pcall(remote.call, "surface_export", "get_module_version")
return {success = true, tick = game.tick, version = ok and version or nil, version_error = not ok and tostring(version) or nil,
players = #game.connected_players, gateway_unlocked = prototypes.space_location.${GATEWAY_HUB} ~= nil and f.is_space_location_unlocked("${GATEWAY_HUB}") or nil,
planets = planets, policy = policy, directory = directory}`.replace(/\s*\n\s*/g, " ");
}

const message = error => String(error?.stderr || error?.message || error).trim().split("\n")[0];

export function normalizeGame(raw) {
	return {
		tick: raw.tick ?? null,
		version: raw.version ?? null,
		versionError: raw.version_error ?? null,
		players: raw.players ?? 0,
		gatewayUnlocked: raw.gateway_unlocked ?? null,
		planets: array(raw.planets ?? []).map(planet => ({
			name: planet.name, hidden: planet.hidden === true, unlocked: planet.unlocked === true,
			research: planet.researched === undefined || planet.researched === null ? "no technology" : planet.researched ? "researched" : "not researched",
			technologies: array(planet.technologies ?? []), priorUnlocked: planet.prior_unlocked ?? null,
		})).sort((a, b) => a.name.localeCompare(b.name)),
		policy: raw.policy ? {
			defaultPlanet: raw.policy.default_planet ?? null,
			disabled: array(raw.policy.disabled ?? []).slice().sort(),
			instanceName: raw.policy.instance_name ?? null,
		} : null,
		directory: raw.directory === undefined || raw.directory === null ? null : array(raw.directory).map(target => ({
			instanceName: target.instance_name ?? null, instanceId: target.instance_id ?? null, online: target.online === true,
			planets: target.has_planets ? array(target.planets ?? []) : null,
		})),
	};
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

export function policyDifferences(entry) {
	const game = entry.game;
	if (!game || !entry.settings) return [];
	if (!game.policy) return ["its game applied no planet policy"];
	const settings = entry.settings;
	const differences = [];
	if (game.policy.defaultPlanet !== settings.defaultPlanet) {
		differences.push(`default planet is ${settings.defaultPlanet} in the configuration but ${game.policy.defaultPlanet} in the game`);
	}
	const expected = settings.enabledPlanets.length
		? game.planets.filter(planet => !planet.hidden && !settings.enabledPlanets.includes(planet.name)).map(planet => planet.name)
		: [...new Set(settings.disabledPlanets)];
	if (!sameSet(expected, game.policy.disabled)) {
		const missing = expected.filter(name => !game.policy.disabled.includes(name));
		const extra = game.policy.disabled.filter(name => !expected.includes(name));
		differences.push(`unavailable planets differ from the configuration (${[
			missing.length ? `configured but available in the game: ${missing.join(", ")}` : null,
			extra.length ? `unavailable in the game but not configured: ${extra.join(", ")}` : null,
		].filter(Boolean).join("; ")})`);
	}
	if (game.policy.instanceName !== null && entry.name !== null && game.policy.instanceName !== entry.name) {
		differences.push(`the game's policy names instance ${game.policy.instanceName}`);
	}
	const installed = new Set(game.planets.map(planet => planet.name));
	const absent = listedPlanets(settings).filter(name => !installed.has(name));
	if (absent.length) differences.push(`configured planets not installed in the game: ${absent.join(", ")}`);
	return differences;
}

export function summarize(instances) {
	const servers = instances.filter(entry => entry.settings && entry.loadPlugin);
	const names = new Set();
	for (const entry of instances) for (const planet of entry.game?.planets ?? []) if (!planet.hidden) names.add(planet.name);
	for (const entry of servers) for (const name of listedPlanets(entry.settings)) names.add(name);
	const planets = [...names].sort().map(name => {
		const listedBy = servers.filter(entry => listedPlanets(entry.settings).includes(name)).map(entry => entry.name);
		const flag = listedBy.length === 0 ? "listed by no server" : listedBy.length > 1 ? "listed by more than one server" : null;
		return { name, listedBy, flag };
	});
	const serverFlags = instances.map(entry => ({ name: entry.name, differences: policyDifferences(entry) })).filter(entry => entry.differences.length);
	return { planets, servers: serverFlags, flagged: planets.some(planet => planet.flag) || serverFlags.length > 0 };
}

export async function readDirectory(cluster, { run = withCluster } = {}) {
	return run(cluster, async io => {
		const problems = [];
		const instances = [];
		const rows = parseInstanceList(io.ctl("instance", "list"));
		if (rows.length === 0) problems.push("the controller listed no instances");
		for (const row of rows) {
			const entry = { name: row.name, id: row.id ?? null, status: row.status || "unknown", config: null, settings: null, loadPlugin: null, game: null };
			instances.push(entry);
			try {
				entry.config = keptSettings(parseConfigList(io.ctl("instance", "config", "list", row.id || row.name)));
				entry.settings = planetSettings(entry.config["surface_export.planets"], entry.config["surface_export.default_planet"], entry.config["surface_export.disabled_planets"]);
				entry.loadPlugin = entry.config["surface_export.load_plugin"] !== false;
				entry.listed = listedPlanets(entry.settings);
			} catch (error) {
				problems.push(`${row.name}: configuration unreadable: ${message(error)}`);
			}
			if (row.status !== "running") {
				entry.gameReason = `instance ${row.status || "status unknown"}`;
				problems.push(`${row.name}: ${entry.gameReason}; its game was not read`);
				continue;
			}
			let raw;
			try { raw = await io.lua(row.name, gameLua()); }
			catch (error) { raw = { success: false, error: message(error) }; }
			if (raw?.success !== true) {
				entry.gameReason = `game query failed: ${raw?.error ?? "the game returned no result"}`;
				problems.push(`${row.name}: ${entry.gameReason}`);
				continue;
			}
			entry.game = normalizeGame(raw);
		}
		return { cluster, takenAt: new Date().toISOString(), instances, summary: summarize(instances), problems };
	});
}

export function formatReport(report) {
	const lines = [];
	for (const entry of report.instances) {
		lines.push(`${entry.name} (${entry.status})`);
		if (entry.settings) {
			const c = entry.config;
			lines.push(`  configured: planets ${JSON.stringify(c["surface_export.planets"] ?? "")}, default_planet ${JSON.stringify(c["surface_export.default_planet"] ?? "")}, disabled_planets ${JSON.stringify(c["surface_export.disabled_planets"] ?? "")} -> lists ${entry.listed.join(", ")}${entry.loadPlugin ? "" : " (plugin not loaded: not in the Gateway directory)"}`);
		}
		if (!entry.game) { if (entry.gameReason) lines.push(`  game: UNAVAILABLE (${entry.gameReason})`); continue; }
		const g = entry.game;
		lines.push(`  game: tick ${g.tick}, module ${g.version ?? `unknown (${g.versionError})`}, ${g.players} player${g.players === 1 ? "" : "s"} connected, Gateway ${g.gatewayUnlocked === null ? "not installed" : g.gatewayUnlocked ? "unlocked" : "locked"}`);
		lines.push(g.policy ? `  applied policy: default ${g.policy.defaultPlanet}, unavailable ${g.policy.disabled.join(", ") || "none"}` : "  applied policy: NONE");
		for (const planet of g.planets) {
			const unavailable = g.policy?.disabled.includes(planet.name);
			lines.push(`    ${planet.name}${planet.hidden ? " (hidden)" : ""}: ${planet.unlocked ? "unlocked" : "locked"}, ${planet.research}${unavailable ? ", unavailable here" : ""}${planet.priorUnlocked !== null ? `, unlocked before the policy: ${planet.priorUnlocked}` : ""}`);
		}
		if (g.directory === null) lines.push("  Gateway directory: none received");
		else if (g.directory.length === 0) lines.push("  Gateway directory: empty");
		else for (const target of g.directory) {
			lines.push(`  Gateway -> ${target.instanceName} (${target.instanceId}) ${target.online ? "online" : "OFFLINE"}: ${target.planets === null ? "no planets field" : target.planets.join(", ") || "no planets"}`);
		}
	}
	lines.push("planets:");
	for (const planet of report.summary.planets) {
		lines.push(`  ${planet.name}: ${planet.listedBy.join(", ") || "-"}${planet.flag ? `  FLAG: ${planet.flag}` : ""}`);
	}
	for (const server of report.summary.servers) for (const difference of server.differences) lines.push(`FLAG: ${server.name}: ${difference}`);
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
