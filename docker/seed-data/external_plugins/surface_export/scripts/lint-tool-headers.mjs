#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = join(SCRIPT_DIR, "..", "..", "..", "..", "..");
const SCRIPT_EXTENSIONS = [".mjs", ".cjs", ".js", ".ps1", ".psm1", ".sh", ".py"];
const JS_EXTENSIONS = [".mjs", ".cjs", ".js"];
const HEADER_LINES = 40;
const MARKERS = [
	{ name: "requires:", key: "requires", contractKey: "(?:requires|\"requires\"|'requires')" },
	{ name: "produces:", key: "produces", contractKey: "(?:produces|\"produces\"|'produces')" },
	{ name: "does not:", key: "does not", contractKey: "(?:\"does not\"|'does not')" },
];

const isJavaScript = (path) => JS_EXTENSIONS.some((extension) => path.endsWith(extension));

export function isEntryPoint(relPath, source) {
	const path = relPath.replaceAll("\\", "/");
	if (source.startsWith("#!")) return true;
	if (isJavaScript(path)) return /process\.argv/.test(source);
	if (path.startsWith("tools/shared/")) return /^(?:param\s*\(|\[CmdletBinding)/im.test(source);
	return true;
}

function contractBody(source) {
	const match = /^(?:export const contract|module\.exports\.contract)\s*=\s*\{/m.exec(source);
	if (!match || source.slice(0, match.index).split("\n").length > HEADER_LINES) return "";
	let depth = 0;
	let quote = null;
	for (let i = match.index + match[0].length - 1; i < source.length; i++) {
		const char = source[i];
		if (quote) {
			if (char === "\\") i++;
			else if (char === quote) quote = null;
		} else if (char === "\"" || char === "'" || char === "`") quote = char;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return source.slice(match.index + match[0].length, i);
	}
	return "";
}

export function missingMarkers(relPath, source) {
	const comment = isJavaScript(relPath.replaceAll("\\", "/")) ? "\\/\\/" : "#";
	const head = source.split(/\r?\n/).slice(0, HEADER_LINES).join("\n");
	const contract = isJavaScript(relPath.replaceAll("\\", "/")) ? contractBody(source) : "";
	return MARKERS.filter((marker) => {
		const onCommentLine = new RegExp(`^[ \\t]*${comment}[ \\t]*${marker.key}:[ \\t]*\\S`, "m").test(head);
		const inContract = new RegExp(`(?:^|[\\s{,])${marker.contractKey}\\s*:\\s*\\[?\\s*(["'\`])[ \\t]*[^\\s"'\`]`).test(contract);
		return !onCommentLine && !inContract;
	}).map((marker) => marker.name);
}

function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist" || name === "__pycache__") continue;
		const file = join(dir, name);
		if (statSync(file).isDirectory()) walk(file, out);
		else if (SCRIPT_EXTENSIONS.some((extension) => name.endsWith(extension))) out.push(file);
	}
	return out;
}

export function scanTools(repoDir = REPO_DIR) {
	const files = walk(join(repoDir, "tools"));
	const entryPoints = [];
	const violations = [];
	for (const file of files) {
		const rel = relative(repoDir, file).replaceAll("\\", "/");
		const source = readFileSync(file, "utf8");
		if (!isEntryPoint(rel, source)) continue;
		entryPoints.push(rel);
		const missing = missingMarkers(rel, source);
		if (missing.length) violations.push({ file: rel, missing });
	}
	return { files: files.length, entryPoints, violations };
}

function main() {
	const toolsDir = join(REPO_DIR, "tools");
	if (!existsSync(toolsDir)) {
		if (/^([a-z]:)?\/clusterio\/external_plugins\//i.test(SCRIPT_DIR.replace(/\\/g, "/"))) {
			console.log("lint:tool-headers — SKIPPED (plugin-only container mount; repo tools/ not present)");
			return;
		}
		console.error(`lint:tool-headers — FAILED: missing scan directory ${toolsDir}. A missing scan surface is not a pass.`);
		process.exitCode = 1;
		return;
	}
	const { files, entryPoints, violations } = scanTools();
	if (entryPoints.length === 0) {
		console.error(`lint:tool-headers — FAILED: ${files} script file(s) under tools/ but zero entry points; discovery is broken.`);
		process.exitCode = 1;
		return;
	}
	if (violations.length) {
		console.error(`lint:tool-headers — ${violations.length} entry point(s) without the tool header:\n`);
		for (const violation of violations) console.error(`  ${violation.file}  missing ${violation.missing.join(", ")}`);
		console.error(`\nEach marker must open a comment line (// in JavaScript, # elsewhere) within the first ${HEADER_LINES} lines ` +
			"and be followed by text, or be a key with a non-empty string in an exported contract object (`export const contract` or `module.exports.contract`) " +
			"that starts within those lines. Libraries (JavaScript without a shebang that never reads process.argv, " +
			"and tools/shared/ files without a shebang or script-level param block) are exempt.");
		process.exitCode = 1;
		return;
	}
	console.log(`lint:tool-headers — OK (${entryPoints.length} entry point(s) of ${files} script file(s) under tools/ carry requires:, produces: and does not:)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
