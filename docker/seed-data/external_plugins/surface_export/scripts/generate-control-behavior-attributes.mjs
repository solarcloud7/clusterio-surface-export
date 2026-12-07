#!/usr/bin/env node
// requires: scripts/factorio-api-index.json for the pinned engine (written by extract-factorio-api-index.mjs)
// produces: module/export_scanners/control-behavior-attributes.lua — for every class ending in ControlBehavior,
//          the sorted names of its writable attributes (inherited ones included), minus the exclusions below;
//          with --check, exit 1 when the file on disk differs from what the index yields, and nothing written
// does not: fetch the API, decide how a value is restored, or cover settings that are not control-behaviour attributes

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INDEX_PATH = path.join(HERE, "factorio-api-index.json");
export const OUTPUT_PATH = path.join(HERE, "..", "module", "export_scanners", "control-behavior-attributes.lua");

export const EXCLUDED = {
	LuaDisplayPanelControlBehavior: { records: "carried as display_panel_messages by the display-panel handler" },
	LuaRoboportControlBehavior: { read_logistics: "legacy alias of read_items_mode, which is carried" },
};

export function attributeTable(index) {
	const table = {};
	for (const [className, members] of Object.entries(index.classes)) {
		if (!className.endsWith("ControlBehavior")) continue;
		const excluded = EXCLUDED[className] || {};
		table[className] = Object.entries(members)
			.filter(([name, member]) => member.kind === "attribute" && member.write && !Object.hasOwn(excluded, name))
			.map(([name]) => name)
			.sort();
	}
	return table;
}

export function render(index) {
	const table = attributeTable(index);
	const lines = ["return {"];
	for (const className of Object.keys(table).sort()) {
		lines.push(`\t${className} = {`);
		for (const name of table[className]) lines.push(`\t\t"${name}",`);
		lines.push("\t},");
	}
	lines.push("}", "");
	return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
		console.error("usage: node scripts/generate-control-behavior-attributes.mjs [--check]");
		process.exit(2);
	}
	const wanted = render(JSON.parse(readFileSync(INDEX_PATH, "utf8")));
	if (args[0] === "--check") {
		let current = "";
		try { current = readFileSync(OUTPUT_PATH, "utf8"); }
		catch (error) { if (error.code !== "ENOENT") throw error; }
		if (current.replace(/\r\n/g, "\n") !== wanted) {
			console.error("control-behavior-attributes.lua does not match factorio-api-index.json; run this script without --check");
			process.exit(1);
		}
	} else {
		writeFileSync(OUTPUT_PATH, wanted);
		console.log(`wrote ${path.relative(process.cwd(), OUTPUT_PATH)}`);
	}
}
