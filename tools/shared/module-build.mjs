// requires: a development module directory with module.json and Lua sources.
// produces: with --stamp, a fresh local deployment ID. With --check, the ID if the files still match.
// does not: edit tracked sources, load the game or check which ID it reports.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

const STAMP = "local-build.lua";

// A second deployment of identical code still has to prove that both games restarted.
function buildId(dir, nonce) {
	const sources = [];
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/");
		if (entry.isSymbolicLink()) throw new Error(`Unexpected link in module: ${file}`);
		if (file === STAMP || (file !== "module.json" && !file.endsWith(".lua"))) continue;
		if (!entry.isFile()) throw new Error(`Invalid module file: ${file}`);
		sources.push(file);
	}
	if (!sources.includes("module.json") || sources.length < 2) throw new Error("Missing module.json or Lua sources");
	const hash = createHash("sha256").update(nonce);
	for (const file of sources.sort()) {
		const digest = createHash("sha256").update(readFileSync(join(dir, file))).digest();
		hash.update(file + "\0").update(digest);
	}
	return hash.digest("hex").slice(0, 32);
}

export function stampModule(dir) {
	const nonce = randomBytes(16).toString("hex");
	const id = buildId(dir, nonce);
	const temp = join(dir, `${STAMP}.${nonce}.tmp`);
	writeFileSync(temp, `return "${id}" -- nonce=${nonce}\n`, { flag: "wx" });
	renameSync(temp, join(dir, STAMP));
	return id;
}

export function expectedModuleBuild(dir) {
	const text = readFileSync(join(dir, STAMP), "utf8");
	const stamp = /^return "([a-f0-9]{32})" -- nonce=([a-f0-9]{32})\r?\n?$/.exec(text);
	if (!stamp) throw new Error(`Invalid deployment stamp in ${STAMP}`);
	const current = buildId(dir, stamp[2]);
	return { buildId: current, sourceChanged: current !== stamp[1] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [, , mode, dir] = process.argv;
	if (!dir || !["--stamp", "--check"].includes(mode)) throw new Error("Usage: module-build.mjs --stamp|--check <module-dir>");
	if (mode === "--stamp") console.log(stampModule(dir));
	else {
		const { buildId, sourceChanged } = expectedModuleBuild(dir);
		if (sourceChanged) throw new Error("The module files changed during deployment");
		console.log(buildId);
	}
}
