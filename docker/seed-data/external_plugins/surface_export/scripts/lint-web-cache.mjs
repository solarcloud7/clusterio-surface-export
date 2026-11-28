#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(SCRIPT_DIR, "..");
const TARGET = process.argv[2] ?? join(PLUGIN_DIR, "vite.config.js");
const ALLOW_MARKER = "lint-web-cache:allow";
const REQUIRED = ["entryFileNames", "chunkFileNames", "assetFileNames"];

const ASSIGN = /\b(entryFileNames|chunkFileNames|assetFileNames)\s*:\s*(["'`])([^"'`]*)\2/g;
const HASH = /\[hash(:\d+)?\]/;

function stripLineComment(line) {
	const idx = line.indexOf("//");
	return idx === -1 ? line : line.slice(0, idx);
}

function main() {
	let src;
	try {
		src = readFileSync(TARGET, "utf8");
	} catch (err) {
		console.error(`lint:web-cache — cannot read ${TARGET}: ${err.message}`);
		process.exit(1);
	}

	const lines = src.split(/\r?\n/);
	const violations = [];
	const seen = new Set();

	lines.forEach((rawLine, i) => {
		const code = stripLineComment(rawLine);
		for (const m of code.matchAll(ASSIGN)) {
			const [, key, , value] = m;
			seen.add(key);
			if (rawLine.includes(ALLOW_MARKER)) continue;
			if (!HASH.test(value)) {
				violations.push({ line: i + 1, col: m.index + 1, key, value, text: rawLine.trim() });
			}
		}
	});

	const rel = relative(PLUGIN_DIR, TARGET).replace(/\\/g, "/") || TARGET;
	const missing = REQUIRED.filter(key => !seen.has(key));
	const hex = /\bhashCharacters\s*:\s*(["'`])hex\1/.test(src);

	if (violations.length === 0 && missing.length === 0 && hex) {
		console.log(`lint:web-cache — OK (${rel}: entry, chunk and asset filenames carry a hex content hash)`);
		process.exit(0);
	}

	console.error(`lint:web-cache — ${rel} does not guarantee immutable web asset names:\n`);
	for (const v of violations) {
		console.error(`  ${rel}:${v.line}:${v.col}  output.${v.key} = "${v.value}"`);
		console.error(`    ${v.text}`);
		console.error("    → The controller serves /static with a one-year immutable cache, so a fixed name keeps a");
		console.error("      stale file on returning users. Add a [hash] token.\n");
	}
	for (const key of missing) {
		console.error(`  ${rel}: output.${key} is not set; scripts/web-assets.mjs refuses names without a hex hash.\n`);
	}
	if (!hex) {
		console.error(`  ${rel}: output.hashCharacters is not "hex"; scripts/web-assets.mjs refuses any other hash alphabet.\n`);
	}
	console.error(`Fix the above, or add a "${ALLOW_MARKER} <reason>" comment on the line if it is a verified exception.`);
	process.exit(1);
}

main();