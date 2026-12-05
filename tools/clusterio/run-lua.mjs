#!/usr/bin/env node
// requires: a reachable cluster (dev, or a remote named in tools/clusterio/remote-clusters.local.json); a running instance; a Lua chunk in a file; --write, because the same "instance send-rcon" that tools/clusterio/ctl.mjs gates behind --write can change game state
// produces: the chunk run once on that running instance (checked in the instance list first) with its @KEY@ placeholders replaced by the raw --set text, its first return value as JSON (exit 0), a Lua error or a reply without the result line as {ok: false, error} (exit 1), a failure before the command was sent reported as nothing sent (exit 1), lines the chunk printed with rcon.print, a reminder line naming the cluster and instance on any cluster other than dev, and one JSON line per run appended to --out; exit 2 for usage, a missing --write, a placeholder problem, a command over the byte limit or an --out file that cannot be appended, all before anything is sent; exit 5 when the command was sent but its --out record could not be written
// does not: read Lua from the command line, run without --write, escape or quote --set values (they are inserted as Lua source text), run a chunk with a placeholder left over or a --set that matches nothing, split or truncate a command over the RCON byte limit, keep more than the first return value, return Lua objects (helpers.table_to_json turned a returned LuaSurface into null on 2.1.25), tell whether the chunk ran when the command failed after it was sent (a timeout or a lost reply; check before repeating a chunk that changes state), retry, undo what the chunk changed, or authorize running it on a shared or production cluster
import { appendFileSync, readFileSync } from "node:fs";
import url from "node:url";
import { parseCtlJson } from "../shared/cluster-instances.mjs";
import { DEVELOPMENT, withCluster } from "../shared/remote-cluster.mjs";

export const MAX_COMMAND_BYTES = 3900;
export const EXIT_RECORD_FAILED = 5;
export const RESULT_MARKER = "run-lua:";
const PLACEHOLDER = /@([A-Za-z_][A-Za-z0-9_]*)@/g;
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

const USAGE = `usage: node tools/clusterio/run-lua.mjs --instance <name|id> --file <path.lua> --write [--cluster dev|<name>] [--set KEY=value ...] [--json] [--out <file.jsonl>]

Runs the Lua chunk in --file once on the running instance as a function body, after replacing each @KEY@ with
the text given by --set KEY=value. Values are inserted as Lua source, not escaped: quote strings in the chunk
("@NAME@"). The chunk's first return value is printed as JSON; lines it prints with rcon.print come first.
Running Lua can change game state, so --write is required. --json prints {ok, value | error, output} instead.
--out appends one JSON line per run and is checked for appending before anything is sent.
Exit 0 when the chunk returned; 1 when it raised an error, the reply had no result, nothing could be sent, or
the command failed after it was sent (then whether the chunk ran is not known); 2 for usage, a missing --write,
a placeholder problem, a command over ${MAX_COMMAND_BYTES} bytes or an --out file that cannot be appended, with nothing sent;
${EXIT_RECORD_FAILED} when the command was sent but its --out record could not be written (stderr says whether the chunk ran).`;

export function parseArgs(argv) {
	const options = { cluster: DEVELOPMENT, instance: null, file: null, set: {}, write: false, json: false, out: null, help: false };
	const seen = new Set();
	for (let index = 0; index < argv.length; index++) {
		let [name, value] = argv[index].startsWith("--") && argv[index].includes("=") ? argv[index].split(/=(.*)/s) : [argv[index], undefined];
		if (name === "--help" || name === "-h") { options.help = true; continue; }
		if (name === "--write" || name === "--json") {
			if (value !== undefined) throw new Error(`${name} takes no value`);
			options[name.slice(2)] = true;
			continue;
		}
		if (!["--cluster", "--instance", "--file", "--set", "--out"].includes(name)) throw new Error(`unsupported argument: ${argv[index]}`);
		if (value === undefined) {
			value = argv[++index];
			if (value === undefined || value.startsWith("-")) throw new Error(`${name} needs a value`);
		}
		if (value === "" || value.startsWith("-")) throw new Error(`${name} needs a value`);
		if (name === "--set") {
			const at = value.indexOf("=");
			const key = at < 0 ? value : value.slice(0, at);
			if (at < 0 || !KEY.test(key)) throw new Error(`--set needs KEY=value with a Lua-identifier KEY, not ${JSON.stringify(value)}`);
			if (Object.hasOwn(options.set, key)) throw new Error(`--set ${key} was given more than once`);
			options.set[key] = value.slice(at + 1);
			continue;
		}
		if (seen.has(name)) throw new Error(`${name} was given more than once`);
		seen.add(name);
		options[name.slice(2)] = value;
	}
	if (options.help) return options;
	if (options.instance === null) throw new Error("--instance is required");
	if (options.file === null) throw new Error("--file is required");
	return options;
}

export function substitute(text, values) {
	const missing = new Set();
	const used = new Set();
	const result = text.replace(PLACEHOLDER, (match, key) => {
		if (!Object.hasOwn(values, key)) { missing.add(key); return match; }
		used.add(key);
		return values[key];
	});
	if (missing.size) throw new Error(`no --set for placeholder${missing.size === 1 ? "" : "s"} ${[...missing].map(key => `@${key}@`).join(", ")}`);
	const unused = Object.keys(values).filter(key => !used.has(key));
	if (unused.length) throw new Error(`--set ${unused.join(", ")} matches no @KEY@ placeholder in the chunk`);
	return result;
}

export function wrapChunk(chunk) {
	return `/sc local run_lua_ok, run_lua_value = pcall(function() ${chunk}\nend)\n`
		+ "local run_lua_reply "
		+ "if run_lua_ok then "
		+ "local encoded_ok, encoded = pcall(helpers.table_to_json, {ok = true, value = run_lua_value}) "
		+ "if encoded_ok then run_lua_reply = encoded "
		+ "else run_lua_reply = helpers.table_to_json({ok = false, error = \"the return value cannot be encoded as JSON: \" .. tostring(encoded)}) end "
		+ "else run_lua_reply = helpers.table_to_json({ok = false, error = tostring(run_lua_value)}) end "
		+ `rcon.print("${RESULT_MARKER}" .. run_lua_reply)`;
}

export function buildCommand(source, values) {
	const chunk = substitute(String(source).replace(/^﻿/, "").replace(/\r\n?/g, "\n"), values);
	if (chunk.trim() === "") throw new Error("the chunk is empty");
	const command = wrapChunk(chunk);
	const bytes = Buffer.byteLength(command, "utf8");
	if (bytes > MAX_COMMAND_BYTES) {
		throw new Error(`the wrapped command is ${bytes} bytes; the RCON limit is ${MAX_COMMAND_BYTES}. Shorten the chunk; it is not split or truncated.`);
	}
	return command;
}

export function parseRunReply(text) {
	const lines = String(text).split(/\r?\n/).filter(line => line.trim() !== "");
	const index = lines.findLastIndex(line => line.trim().startsWith(RESULT_MARKER));
	const output = lines.filter((_, position) => position !== index);
	if (index < 0) return { ok: false, ran: null, error: `the instance replied without a result, so whether the chunk ran is not known: ${lines.join("\n").trim().slice(0, 2000) || "(empty)"}`, output: [] };
	let reply;
	try { reply = JSON.parse(lines[index].trim().slice(RESULT_MARKER.length)); }
	catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return { ok: false, ran: true, error: `the result line is not JSON: ${error.message}`, output };
	}
	if (reply?.ok === true) return { ok: true, ran: true, value: reply.value ?? null, output };
	if (reply?.ok === false) return { ok: false, ran: true, error: String(reply.error), output };
	return { ok: false, ran: true, error: `the result line has no ok flag: ${lines[index].slice(0, 500)}`, output };
}

export function findRunningInstance(listOutput, wanted) {
	const rows = parseCtlJson(listOutput, "instance list");
	const byId = /^\d+$/.test(wanted) ? rows.filter(row => String(row?.id) === wanted) : [];
	const matches = byId.length ? byId : rows.filter(row => row?.name === wanted);
	if (matches.length !== 1) {
		throw new Error(`${matches.length ? `${matches.length} instances match` : "no instance matches"} ${JSON.stringify(wanted)}; `
			+ `instances: ${rows.map(row => `${row?.name} (id ${row?.id}, ${row?.status})`).join(", ") || "none"}`);
	}
	const [row] = matches;
	if (row.status !== "running") throw new Error(`instance ${row.name} (id ${row.id}) is ${row.status || "of unknown status"}, not running`);
	return row;
}

function ranSentence(ran) {
	if (ran === true) return "The chunk DID run; do not run it again to recreate the record.";
	if (ran === false) return "Nothing was sent.";
	return "Whether the chunk ran is not known.";
}

function report(stream, context, error, code) {
	stream.write(`${context}${String(error?.stderr || error?.message || error).trim()}\n`);
	return code;
}

export async function main(argv, { run = withCluster, out = process.stdout, err = process.stderr,
	read = readFileSync, append = appendFileSync, now = () => new Date() } = {}) {
	let options;
	try { options = parseArgs(argv); }
	catch (error) { return report(err, `${USAGE}\n\n`, error, 2); }
	if (options.help) { out.write(`${USAGE}\n`); return 0; }
	const { cluster, instance, file } = options;
	if (!options.write) {
		err.write(`Refusing to run ${file} on ${instance} (${cluster}) without --write: a Lua chunk can change game state.\n`);
		return 2;
	}
	let command;
	try { command = buildCommand(read(file, "utf8"), options.set); }
	catch (error) { return report(err, `${file}: `, error, 2); }
	if (options.out) {
		try { append(options.out, ""); }
		catch (error) { return report(err, `${options.out}: the run record cannot be appended, so nothing was sent: `, error, 2); }
	}
	if (cluster !== DEVELOPMENT) err.write(`run-lua: running ${file} on instance ${instance} of cluster ${cluster}\n`);
	let sent = false;
	let result;
	try {
		result = parseRunReply(await run(cluster, async transport => {
			const row = findRunningInstance(await transport.ctl("instance", "list", "--output", "json"), instance);
			sent = true;
			return transport.ctl("instance", "send-rcon", String(row.id), command);
		}));
	} catch (error) {
		const context = sent ? "the command failed after it was sent, so whether the chunk ran is not known: " : "nothing was sent: ";
		result = { ok: false, ran: sent ? null : false, error: `${context}${String(error?.stderr || error?.message || error).trim()}`, output: [] };
	}
	let recordFailed = false;
	if (options.out) {
		const record = { at: now().toISOString(), cluster, instance, file, set: options.set, ...result };
		try { append(options.out, `${JSON.stringify(record)}\n`); }
		catch (error) {
			recordFailed = sent;
			result = { ...result, recordError: String(error?.message || error) };
			report(err, `${options.out}: the run record was not written (${ranSentence(result.ran)}): `, error, EXIT_RECORD_FAILED);
		}
	}
	if (options.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
	else {
		if (result.output.length) out.write(`${result.output.join("\n")}\n`);
		if (result.ok) out.write(`${JSON.stringify(result.value, null, 2)}\n`);
	}
	if (!result.ok) err.write(`${instance} on ${cluster}: ${result.error}\n`);
	if (recordFailed) return EXIT_RECORD_FAILED;
	return result.ok ? 0 : 1;
}

if (process.argv[1] && url.pathToFileURL(process.argv[1]).href === import.meta.url) {
	process.exitCode = await main(process.argv.slice(2));
}
