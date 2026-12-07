#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); a running instance; a file holding one space-platform blueprint string (a string whose blueprint carries a space-platform-hub); --yes; the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write
// produces: a new, paused space platform at --planet built from the blueprint by the game engine (foundation tiles, entities with their wires, recipes, filters and control behaviour, and requested modules inserted), and a JSON report comparing built entities, tiles and inserted modules with the blueprint; when the blueprint names a newer game version than the instance runs, the version field is lowered to the running version and the report says so; the uploaded string is removed from storage afterwards
// does not: fill belts, chests, fuel or fluids, unpause or schedule-start the platform, transfer or export it, merge into an existing platform, save the game, or authorize running it on a shared or production cluster
import url from "node:url";
import { readFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";
import { DEFAULT_BATCH, HUB, importBlueprint, parseBlueprintJson, summarize } from "../../docker/seed-data/external_plugins/surface_export/shared/blueprint-import.ts";

export {
	MAX_COMMAND_BYTES, CHUNK_CHARS, DEFAULT_BATCH, STORAGE_KEY, versionParts, versionNumber, compareVersions, summarize, chunks, rconCommand,
	versionCommand, uploadCommand, clearCommand, buildCommand, reviveCommand, fulfillCommand, countCommand, compare,
} from "../../docker/seed-data/external_plugins/surface_export/shared/blueprint-import.ts";

const USAGE = `usage: node tools/surface-export/import-blueprint.mjs --instance <name|id> --blueprint <file> --yes [--cluster dev|<name>] [--planet nauvis] [--name <platform name>] [--batch ${DEFAULT_BATCH}]

Builds a new, paused space platform at --planet from a space-platform blueprint string, using the game's own
blueprint import and ghost revival, then prints a JSON report of built versus expected entities, tiles and
modules. The platform is structurally complete and empty: no belt items, chest contents, fuel or fluids.
Exit 0 when everything in the blueprint was built; 3 when something is missing; 1 when the cluster or the
game refuses; 2 for usage.`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, instance: null, blueprint: null, planet: "nauvis", name: null, batch: DEFAULT_BATCH, yes: false, help: false };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (name === "--yes") { options.yes = true; continue; }
		if (!["--cluster", "--instance", "--blueprint", "--planet", "--name", "--batch"].includes(name)) throw new Error(`unsupported argument: ${argv[index]}`);
		if (value === undefined) {
			value = argv[++index];
			if (value === undefined || value.startsWith("-")) throw new Error(`${name} needs a value`);
		}
		if (value === "") throw new Error(`${name} needs a value`);
		if (seen.has(name)) throw new Error(`${name} was given more than once`);
		seen.add(name);
		if (name === "--planet") {
			if (!/^[a-z0-9_-]+$/i.test(value)) throw new Error(`--planet must be a planet prototype name, not ${JSON.stringify(value)}`);
			options.planet = value;
		} else if (name === "--batch") {
			const batch = Number(value);
			if (!Number.isInteger(batch) || batch < 100 || batch > 5000) throw new Error(`--batch must be an integer from 100 to 5000, not ${JSON.stringify(value)}`);
			options.batch = batch;
		} else options[name.slice(2)] = value;
	}
	if (options.help) return options;
	if (options.instance === null) throw new Error("--instance is required");
	if (options.blueprint === null) throw new Error("--blueprint is required");
	if (!options.yes) throw new Error("building a platform changes the game; pass --yes");
	return options;
}

export function decodeBlueprint(text) {
	const trimmed = String(text).trim();
	if (!trimmed.startsWith("0")) throw new Error("not a blueprint string: it must start with the format version 0");
	let decoded;
	try { decoded = inflateSync(Buffer.from(trimmed.slice(1), "base64")).toString("utf8"); }
	catch (error) { throw new Error(`not a blueprint string: ${error.message}`); }
	return parseBlueprintJson(decoded);
}

export function encodeBlueprint(json) {
	return "0" + deflateSync(Buffer.from(JSON.stringify(json), "utf8"), { level: 9 }).toString("base64");
}

function report(stream, context, error, code) {
	stream.write(`${context}${String(error?.stderr || error?.message || error).trim()}\n`);
	return code;
}

export async function main(argv, { out = process.stdout, err = process.stderr, run = withCluster, read = readFileSync, now = Date.now } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	let text;
	let json;
	try {
		text = read(options.blueprint, "utf8");
		json = decodeBlueprint(text);
	} catch (error) { return report(err, "", error, 2); }
	const expected = summarize(json);
	if (!expected.entities[HUB]) { err.write("the blueprint has no space-platform-hub; only space-platform blueprints are supported\n"); return 2; }
	const name = options.name || `${expected.label || "Imported blueprint"} (import)`;
	const log = line => err.write(`${line}\n`);
	try {
		const result = await run(options.cluster, transport => {
			log(`importing into ${options.instance} on ${options.cluster}`);
			return importBlueprint({ text, name, planet: options.planet, batch: options.batch, now, log,
				send: body => transport.ctl("instance", "send-rcon", options.instance, body) });
		});
		if (result.report) out.write(`${JSON.stringify(result.report, null, 2)}\n`);
		if (!result.success) return report(err, `${options.instance} on ${options.cluster}: ${result.failedStep ? `${result.failedStep}: ` : ""}`, result.error, 1);
		if (!result.report.complete) err.write("INCOMPLETE: the platform is missing entities, modules or tiles from the blueprint\n");
		return result.report.complete ? 0 : 3;
	} catch (error) {
		return report(err, `${options.instance} on ${options.cluster}: `, error, 1);
	}
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
