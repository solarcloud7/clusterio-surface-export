#!/usr/bin/env node
// requires: a subcommand and its arguments. Probe needs Docker, the Gallery engine cache and the host image.
// produces: the subcommand's report on stdout; probe answers Lua questions from a disposable copy of a save; api queries the pinned Factorio 2.1 API index offline; exit 0 on a pass, 1 on a failed question, 2 on a usage error or an unknown API name
// does not: contact a running cluster or prove that a transfer keeps a property
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { lookup, formatLookup } from "./api-oracle.mjs";

const [, , command, ...rest] = process.argv;
const flag = name => rest.includes(name);

function fail(message, code = 2) { console.error(message); process.exit(code); }

async function cmdProbe() {
	const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
		offline: { type: "boolean" }, save: { type: "string" }, wait: { type: "string", default: "0" },
	} });
	const wait = Number(values.wait);
	if (!values.offline || !positionals.length || !(wait >= 0 && wait <= 60)) {
		fail("usage: probe --offline [--save <file.zip>] [--wait <seconds between questions>] <lua or file.lua> [...]\n"
			+ "  e.g. probe --offline \"return game.tick\"");
	}
	const { ask } = await import("../../../tests/lab-gallery/reference-save.mjs");
	if (values.save) console.log("Loaded with the base game, Space Age and surfexp_gateways only. Factorio removed anything from other mods.");
	const answers = await ask(positionals.map(q => q.endsWith(".lua") ? readFileSync(q, "utf8") : q), { save: values.save, wait });
	for (const a of answers) {
		console.log("tick " + a.tick + (a.ok ? " " : " FAILED ") + (a.value === undefined ? "(nothing returned)" : JSON.stringify(a.value, null, 2)));
	}
	process.exit(answers.length === positionals.length && answers.every(a => a.ok) ? 0 : 1);
}

async function cmdApi() {
	const query = rest[0];
	if (!query) fail("usage: api <Class[.member]>   e.g. api LuaEntity.driver_is_gunner");
	const result = lookup(query);
	if (flag("--json")) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		console.log(formatLookup(result));
	}
	process.exit(result.ok ? 0 : 2);
}

const COMMANDS = { probe: cmdProbe, api: cmdApi };
if (!COMMANDS[command]) {
	fail(`usage: node tools/tests/testkit/cli.mjs <${Object.keys(COMMANDS).join("|")}> [...]`);
}
COMMANDS[command]().catch(error => fail(`testkit ${command} failed: ${error.message}`, 2));
