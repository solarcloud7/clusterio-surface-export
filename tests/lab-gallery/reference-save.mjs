// node tests/lab-gallery/reference-save.mjs --check  reloads the pinned reference.
// --bake creates a candidate ZIP and manifest under ci-artifacts for review.
// ask() answers Lua questions from a private copy of a save. testkit probe --offline calls it.
// All need the local Gallery engine cache and host image. No cluster connection.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const archive = "docker/seed-data/lab-saves/lab-gallery-reference.zip";
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
const read = file => JSON.parse(readFileSync(file, "utf8"));

function manifest(source, sha256, prepared, first, last) {
	assert.ok(last.tick > first.tick && first.tick >= prepared.tick, "Expected an unpaused reload");
	for (const sample of [first, last]) {
		for (const key of ["mods", "platforms", "platformName", "readings", "entities", "entityTypes", "itemNames", "items"]) {
			assert.deepEqual(sample[key], prepared[key], "Reference drift on reload for " + key);
		}
	}
	const { mods, platformName, platforms, readings, entities, entityTypes, items, itemNames } = last;
	assert.equal(platformName, "oneofeach-fixture-v1");
	assert.deepEqual(readings, {
		ghosts: [
			{ tags: { label: "assembly-a", enabled: false, offset: 0 },
				requests: ["efficiency-module/uncommonx1", "speed-module/normalx1"], planLength: 2 },
			{ tags: { label: "assembly-b", nested: { enabled: true, order: [3, 1] } },
				requests: ["productivity-module/rarex2"], planLength: 1 },
		],
		rounds: [7, 3], left: false, right: true, artillery: false, loaderMode: "blacklist",
		wall: "reference-wall", loader: "reference-loader",
	});
	const names = Object.keys(entities).sort();
	assert.ok(names.every(name => entityTypes[name] && entities[name] > 0));
	const types = [...new Set(names.map(n => entityTypes[n]))].sort();
	const all = Object.keys(entityTypes).sort();
	const universe = [...new Set(Object.values(entityTypes))].sort();
	return {
		artifact: archive, sha256, source, engineVersion: mods.base, mods, platformName, platforms,
		ticks: { prepared: prepared.tick, reloaded: first.tick, later: last.tick }, readings,
		items: {
			scope: "One normal stack of one per item prototype. Sorted by name in 48-slot steel chests from (3.5,-8.5) eastward.",
			total: itemNames.length, present: items, absent: itemNames.filter(name => !items.includes(name)),
			placementErrors: prepared.failures,
		},
		entities: {
			scope: "All live entities on this platform, including engine-created segments and legs. Absence means unrepresented.",
			total: all.length, count: Object.values(entities).reduce((a, b) => a + b, 0),
			present: Object.fromEntries(names.map(n => [n, entities[n]])), absent: all.filter(n => !entities[n]),
			types: { total: universe.length, present: types, absent: universe.filter(t => !types.includes(t)) },
		},
	};
}

// Loaded from an escaped string, so a question may contain comments, quotes and line breaks.
// JSON turns a game object into null, which would read as an answer. Refuse it instead.
export function questionCommand(question) {
	const escaped = [...Buffer.from(question)].map(b => b < 32 || b > 126 || b === 34 || b === 92
		? "\\" + String(b).padStart(3, "0") : String.fromCharCode(b)).join("");
	return '/sc local f,value=load("' + escaped + '","=question") local ok=false if f then ok,value=pcall(f) end ' +
		"if not ok then value=tostring(value) end " +
		"local function check(v) local t=type(v) if t=='userdata' or t=='function' then error('Found a '..t..'.',0) end if t=='table' then for _,x in pairs(v) do check(x) end end end " +
		"local plain,text=pcall(function() check(value) return helpers.table_to_json({ok=ok,tick=game.tick,value=value}) end) " +
		"rcon.print(plain and text or helpers.table_to_json({ok=false,tick=game.tick,value='Return plain data. '..tostring(text)}))";
}

// Inside the offline disposable container. Only a private copy of the input can be autosaved.
async function standalone(mode) {
	const bake = mode === "prepare";
	const { Rcon } = createRequire(import.meta.url)("/clusterio/node_modules/rcon-client");
	const mods = read("/data/mods.json");
	const engine = "/opt/factorio/" + mods.base;
	mkdirSync("/work/saves", { recursive: true });
	cpSync("/data/mods", "/work/mods", { recursive: true });
	copyFileSync("/data/input.zip", "/work/saves/input.zip");
	writeFileSync("/work/config.ini", "[path]\nread-data=" + engine + "/data\nwrite-data=/work\n[other]\ncheck-updates=false\n");
	writeFileSync("/work/settings.json", JSON.stringify({
		...read(engine + "/data/server-settings.example.json"), name: "Gallery reference",
		visibility: { public: false, lan: false }, require_user_verification: false, auto_pause: bake,
		allow_commands: "true", autosave_interval: 0, non_blocking_saving: false,
	}));
	const password = randomBytes(24).toString("hex");
	const server = spawn(engine + "/bin/x64/factorio", ["--config", "/work/config.ini",
		"--mod-directory", "/work/mods", "--start-server", "/work/saves/input.zip",
		"--server-settings", "/work/settings.json", "--rcon-port", "27120", "--rcon-password", password,
		"--bind", "127.0.0.1:34197"], { cwd: "/work" });
	const stopped = new Promise(done => server.on("close", done));
	let ready = false, client;
	for (const stream of [server.stdout, server.stderr]) stream.on("data", data => {
		if (String(data).includes("Starting RCON")) ready = true;
		if (String(data).includes("Error")) console.error(String(data).replaceAll(password, "[redacted]"));
	});
	try {
		for (let i = 0; i < 300 && !ready && server.exitCode === null; i++) await sleep(200);
		assert.ok(ready, "Standalone Factorio did not start");
		await sleep(500);
		client = await Rcon.connect({ host: "127.0.0.1", port: 27120, password, timeout: 15000 });
		const lua = async body => {
			const command = "/sc local ok,value=pcall(function() " + body +
				" end) rcon.print(helpers.table_to_json({ok=ok,value=value}))";
			const result = JSON.parse(await client.send(command.replace(/^--.*$/gm, "").replace(/[\r\n\t]/g, " ")));
			assert.equal(result.ok, true, String(result.value));
			return result.value;
		};
		if (mode === "ask") {
			const { questions, wait } = read("/data/questions.json");
			const answers = [];
			// A save that never ran a command answers the first one with a warning.
			for (let i = 0; i < 2; i++) await client.send("/sc rcon.print('ready')");
			for (const question of questions) {
				if (answers.length) await sleep(wait * 1000);
				const reply = await client.send(questionCommand(question));
				assert.match(reply, /^\{/, "Unexpected reply " + reply);
				answers.push(JSON.parse(reply));
				if (!answers.at(-1).ok) break;
			}
			writeFileSync("/output/answers.json", JSON.stringify(answers));
			return;
		}
		const probe = "local create=" + bake + "\n" + readFileSync("/data/reference-save.lua", "utf8");
		const first = await lua(probe);
		assert.deepEqual(first.mods, mods);
		if (bake) {
			await lua('game.server_save("lab-gallery-reference") return true');
			const path = "/work/saves/lab-gallery-reference.zip";
			for (let i = 0; i < 60 && !existsSync(path); i++) await sleep(250);
			copyFileSync(path, "/output/" + basename(archive));
			writeFileSync("/output/prepared.json", JSON.stringify(first));
		} else {
			await sleep(2500);
			writeFileSync("/output/reload.json", JSON.stringify([first, await lua(probe)]));
		}
	} finally {
		await client?.end();
		if (server.exitCode === null) server.kill("SIGINT");
		const kill = setTimeout(() => server.kill("SIGKILL"), 15000);
		assert.equal(await stopped, 0);
		clearTimeout(kill);
	}
}

// An offline server with the base game, Space Age and the gateway mod. It copies the save and writes only to a new folder in ci-artifacts.
async function offline(prefix, gallery) {
	const { packMod } = await import("../../tools/surface-export/pack-gateway-mod.mjs");
	const image = "ghcr.io/clusterio/clusterio-docker-host:" +
		parseEnv(readFileSync(join(root, ".env.example"), "utf8")).CLUSTERIO_IMAGE_TAG;
	const mods = Object.fromEntries(["base", "quality", "space-age", "recycler", "elevated-rails", "surfexp_gateways"]
		.map(name => [name, gallery.mods[name]]));
	const { folder, zip } = packMod(join(root, "docker/seed-data/mods-src/surfexp_gateways"));
	assert.equal(folder, "surfexp_gateways_" + mods.surfexp_gateways);
	mkdirSync(join(root, "ci-artifacts"), { recursive: true });
	const dir = mkdtempSync(join(root, "ci-artifacts", prefix));
	const data = join(dir, "input");
	const output = join(dir, "output");
	mkdirSync(output);
	mkdirSync(join(data, "mods"), { recursive: true });
	writeFileSync(join(data, "mods.json"), JSON.stringify(mods));
	writeFileSync(join(data, "mods", folder + ".zip"), zip);
	writeFileSync(join(data, "mods/mod-list.json"), JSON.stringify({ mods: Object.keys(mods).map(name => ({ name, enabled: true })) }));
	for (const file of ["reference-save.lua", "reference-save.mjs"]) copyFileSync(join(import.meta.dirname, file), join(data, file));
	function start(input, mode, timeout = 120000) {
		copyFileSync(input, join(data, "input.zip"));
		const name = "sx-offline-" + randomBytes(4).toString("hex");
		try {
			execFileSync("docker", ["run", "--rm", "--name", name, "--network", "none", "--pull", "never", "--tmpfs", "/work:rw,exec,mode=1777",
				"--mount", "type=volume,src=sx-rig-factorio-headless,dst=/opt/factorio,readonly",
				"--mount", "type=bind,src=" + data + ",dst=/data,readonly",
				"--mount", "type=bind,src=" + output + ",dst=/output", "--entrypoint", "node", image,
				"/data/reference-save.mjs", "--standalone", mode], { stdio: "inherit", timeout });
		} catch (error) {
			// The timeout stops the Docker client and leaves the server running.
			if (error.code === "ETIMEDOUT") execFileSync("docker", ["rm", "--force", name], { stdio: "inherit" });
			throw error;
		}
	}
	return { dir, data, output, start };
}

// Later questions see what earlier ones changed. The save itself is never written.
export async function ask(questions, { save = join(root, archive), wait = 0 } = {}) {
	const { dir, data, output, start } = await offline("probe-", read(join(import.meta.dirname, "manifest.json")));
	try {
		writeFileSync(join(data, "questions.json"), JSON.stringify({ questions, wait }));
		start(resolve(save), "ask", 120000 + wait * 1000 * questions.length);
		return read(join(output, "answers.json"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function run(bake) {
	const gallery = read(join(import.meta.dirname, "manifest.json"));
	const pinned = bake ? undefined : read(join(import.meta.dirname, "reference-save.json"));
	// The Gallery source can be saved again later. Check the one this reference was made from.
	const { artifact, sha256 } = bake ? gallery.saves.source : pinned.source;
	assert.equal(digest(join(root, artifact)), sha256);
	const original = join(root, bake ? artifact : archive);
	if (!bake) assert.equal(digest(original), pinned.sha256);
	const { output, start } = await offline("reference-", gallery);
	if (bake) start(original, "prepare");
	const candidate = bake ? join(output, basename(archive)) : original;
	start(candidate, "read");
	const [first, last] = read(join(output, "reload.json"));
	const observed = manifest({ artifact, sha256 }, digest(candidate), bake ? read(join(output, "prepared.json")) : first, first, last);
	writeFileSync(join(output, "reference-save.json"), JSON.stringify(observed, null, "\t") + "\n");
	if (!bake) assert.deepEqual({ ...observed, ticks: pinned.ticks }, pinned, "Reference no longer matches its pinned census");
	console.log("Reference", observed.sha256, observed.items.present.length, "items,", observed.entities.count, "entities in", output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	if (process.argv[2] === "--standalone") await standalone(process.argv[3]);
	else {
		assert.ok(["--check", "--bake"].includes(process.argv[2]), "Use --check or --bake");
		await run(process.argv[2] === "--bake");
	}
}
