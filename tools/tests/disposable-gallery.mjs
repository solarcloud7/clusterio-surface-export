// requires: isolated node and web output from verify, Docker Compose 2.24+ and pwsh
// produces: a private two-host project for one run, a Gallery log and teardown on success or failure
// does not: publish ports, copy other plugins, mount development data, or remove the shared headless cache
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO_ROOT, seededInstances } from "../shared/seeded-instances.mjs";
import { createClusterTransport } from "../shared/cluster-transport.mjs";
import { runLogged } from "../shared/verification-run.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { packMod } from "../surface-export/pack-gateway-mod.mjs";
import { loadIndex } from "./testkit/api-oracle.mjs";

export function copySeedFiles(root, seed) {
	const files = execFileSync("git", ["ls-files", "--cached", "-z", "--", "controller", "hosts"], { cwd: root, encoding: "utf8" });
	const sources = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z",
		"--", "external_plugins/surface_export"], { cwd: root, encoding: "utf8" });
	const deleted = new Set(execFileSync("git", ["ls-files", "--deleted", "-z"], { cwd: root, encoding: "utf8" }).split("\0"));
	for (const file of (files + sources).split("\0").filter(Boolean)) {
		if (deleted.has(file)) continue;
		cpSync(join(root, file), join(seed, file), { preserveTimestamps: true });
	}
}

// Evidence is matched by file contents. A file these servers never received must not become part of it.
export function requireTrackedSeed(root) {
	const files = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", "controller", "hosts"], { cwd: root, encoding: "utf8" });
	const names = files.split("\0").filter(Boolean);
	assert.ok(!names.length, "Gallery copies only tracked server files. Add or ignore " + names.join(", "));
}

function stage(seed, dist) {
	const root = join(REPO_ROOT, "docker/seed-data");
	requireTrackedSeed(root);
	copySeedFiles(root, seed);
	cpSync(dist, join(seed, "external_plugins/surface_export/dist"),
		{ recursive: true, preserveTimestamps: true });
	const modsDir = join(seed, "mods");
	mkdirSync(modsDir);
	// CI seeds the checked-in gateway mod. Local optional mods change the physical fixture census.
	const { folder, zip } = packMod(join(root, "mods-src/surfexp_gateways"));
	writeFileSync(join(modsDir, folder + ".zip"), zip);
}

export function runningIds(rows, names) {
	const ids = names.map(name => {
		const matches = rows.filter(row => row.name === name && row.status === "running");
		return matches.length === 1 ? matches[0].id : null;
	});
	if (rows.length !== 2 || ids.length !== 2 || !ids.every(Number.isSafeInteger) || ids[0] === ids[1]) return null;
	return ids;
}

const serverLog = (project, service, lines) => spawnSync("docker", ["logs", "--tail", lines, project + "-" + service],
	{ encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });

// A plugin that cannot load fails every start the same way. Say why instead of waiting.
export const loadError = text => text.includes("caused a non-recoverable error")
	? text.match(/"message":"([^"]*\.lua:\d+: [^"]*)"/)?.[1] : undefined;

async function link(project, signal) {
	const cluster = createClusterTransport({ controller: project + "-controller" });
	const names = seededInstances().map(r => r.instance);
	const deadline = Date.now() + 300_000;
	let last;
	do {
		signal.throwIfAborted();
		let ids;
		try {
			const rows = JSON.parse(cluster.ctl("instance", "list", "--output", "json"));
			ids = runningIds(rows, names);
			last = rows.map(row => row.name + " " + row.status).join(", ");
		} catch (error) { last = error.message; }
		if (ids) {
			cluster.ctl("surface-export", "set-gateway-links", "link", ...ids.map(String));
			console.log("Linked Gallery instances", ids);
			return;
		}
		for (const host of ["host-1", "host-2"]) {
			const { stdout, stderr } = serverLog(project, host, "2000");
			const why = loadError(stdout + stderr);
			if (why) throw new Error("Gallery servers did not start: " + why);
		}
		await sleep(2500, undefined, { signal });
	} while (Date.now() < deadline);
	throw new Error("Gallery servers did not start: " + last);
}

export async function runProject(compose, test, saveLogs, events = process) {
	const stop = new AbortController();
	const cancel = () => stop.abort(new Error("Gallery interrupted"));
	events.on("SIGINT", cancel);
	events.on("SIGTERM", cancel);
	try {
		await compose("up", "-d", "--wait", "--wait-timeout", "300");
		stop.signal.throwIfAborted();
		await test(stop.signal);
	} catch (error) {
		saveLogs();
		throw error;
	} finally {
		const down = () => compose("down", "--volumes", "--timeout", "15");
		// One Ctrl-C also reaches a teardown that is already running.
		try { await down().catch(error => { if (!stop.signal.aborted) throw error; return down(); }); }
		finally {
			events.off("SIGINT", cancel);
			events.off("SIGTERM", cancel);
		}
	}
	stop.signal.throwIfAborted();
}

function runSuite(env, dir, signal) {
	return runLogged(join(dir, "gallery.log"), process.execPath,
		["tests/integration/gallery-suite/run-tests.mjs"],
		{ env: { ...env, SX_GALLERY_EVIDENCE: join(dir, "properties.json") }, signal });
}

// The servers are deleted after every run, so a failure keeps what they said.
function saveServerLogs(project, dir) {
	const text = ["controller", "host-1", "host-2"].map(service => {
		const log = serverLog(project, service, "5000");
		return "=== " + service + "\n" + (log.error ? "unavailable: " + log.error.message : log.stdout + log.stderr);
	}).join("\n");
	writeFileSync(join(dir, "servers.log"), redactDiagnostic(text));
}

// Mutate only the temporary module staged by gallery(). Record actual executions in the destination world.
export function breakRestoration(lua) {
	const target = /^  apply_simple_restore_rules\(entity, data\)$/gm;
	if (lua.match(target)?.length !== 1 || lua.includes("sx_gallery_fault_count")) {
		throw new Error("Expected exactly one unmodified restoration site");
	}
	return lua.replace(target, call => call + `
  local fault = storage.sx_gallery_target
  if fault and entity.name == "burner-inserter" and data.pickup_from_left_lane == false
      and math.abs(entity.position.x - fault.x) <= 0.6 and math.abs(entity.position.y - fault.y) <= 0.6 then
    local field = "pickup_from_"..fault.mode.."_lane"
    assert(entity[field] == data[field])
    entity[field] = not data[field]
    assert(entity[field] ~= data[field])
    storage.sx_gallery_fault_count = storage.sx_gallery_fault_count + 1
  end`);
}

// The faults of the normal run. Each waits until a scenario arms it.
function stageFaults(module) {
	cpSync(join(REPO_ROOT, "tests/lab-gallery/suite-faults.lua"), join(module, "gallery-faults.lua"));
	const remote = join(module, "interfaces/remote-interface.lua");
	writeFileSync(remote, 'require("modules/surface_export/gallery-faults")\n' + readFileSync(remote, "utf8"));
}

function stageTwins(seed, reference) {
	const module = join(seed, "external_plugins/surface_export/module");
	if (!reference.distinctResidentTags) {
		// Damage just the restored entity, after normal restoration. Leave the
		// payload, independent source reading and production decision intact.
		const completion = join(module, "core/import-completion.lua");
		const code = readFileSync(completion, "utf8");
		const check = "local detail, unknown = EntityFlags.check_destination(";
		assert.equal(code.split(check).length, 2);
		writeFileSync(completion, code.replace(check, `if storage.sx_speaker_fault then
				local field = storage.sx_speaker_fault
				storage.sx_speaker_fault = nil
				local found = job.target_surface.find_entities_filtered{name="programmable-speaker"}
				assert(#found == 1)
				local speaker = found[1]
				local before = speaker.parameters
				local changed = speaker.parameters
				if field == "volume_signal_id" then changed.volume_signal_id = nil
				else assert(field == "volume_controlled_by_signal") changed.volume_controlled_by_signal = false end
				speaker.parameters = changed
				local after = speaker.parameters
				storage.sx_speaker_observed = {id=job.transfer_id, field=field, tick=game.tick,
					unit=speaker.unit_number, surface=speaker.surface.index, before=before, after=after,
					unset=after.volume_signal_id == nil}
			end
			` + check));
		// Omit one order from the staged restore only. Preserve the source reading and real verdict.
		const path = join(module, "core/construction-requests.lua");
		const src = readFileSync(path, "utf8");
		const marker = "  local orders = {}";
		assert.equal(src.split(marker).length, 2);
		writeFileSync(path, src.replace(marker, marker + `
  if storage.sx_omit_zero then
    local keep = {}
    for _, id in ipairs(zeros) do
      if id.name ~= storage.sx_omit_zero then keep[#keep + 1] = id end
    end
    assert(#keep == #zeros - 1)
    zeros = keep
    storage.sx_omit_zero = nil
  end`));
	}
	const api = ["return {"];
	for (const [name, members] of Object.entries(loadIndex().classes)) {
		const fields = Object.keys(members).filter(k => members[k].kind === "attribute" && members[k].read);
		// The API calls LuaGenericOnOffControlBehavior abstract and gives it no name. The game does, on pumps and switches.
		api.push(`  ["${name}"]={${[...new Set([...fields, "object_name", "valid"])].sort().map(k => JSON.stringify(k)).join(",")}},`);
	}
	writeFileSync(join(module, "reference-api.lua"), api.join("\n") + "\n}\n");
	for (const file of ["reference-reader.lua", "reference-capture.lua", "reference-settings.lua"]) {
		cpSync(join(REPO_ROOT, "tests/lab-gallery", file), join(module, file));
	}
	const remote = join(module, "interfaces/remote-interface.lua");
	const src = readFileSync(remote, "utf8");
	const marker = "    lifecycle_setup =";
	assert.equal(src.split(marker).length, 2);
	// Factorio refuses require once a save has loaded, so both files load before the interface is registered.
	writeFileSync(remote, 'local capture = require("modules/surface_export/reference-capture")\n'
		+ 'local settings = require("modules/surface_export/reference-settings")\n'
		+ src.replace(marker, "    gallery_reference = capture,\n    gallery_settings = settings,\n" + marker));
	const bytes = readFileSync(join(REPO_ROOT, reference.artifact));
	const hosts = seededInstances();
	assert.deepEqual(hosts.map(h => h.hostNumber), [1, 2]);
	for (const { host, instance, seededSaves } of hosts) {
		assert.equal(seededSaves.length, 1);
		const path = join(seed, "hosts", host, instance, seededSaves[0]);
		writeFileSync(path, bytes);
		assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase(), reference.sha256);
	}
}

export async function gallery(buildDir, negative = false, dist = join(buildDir, "surface_export/dist"), reference) {
	assert.ok(!reference || !negative);
	const dir = negative ? join(buildDir, "negative") : buildDir;
	if (negative) mkdirSync(dir);
	const project = "sx-gallery-" + randomBytes(8).toString("hex");
	const seed = mkdtempSync(join(dir, "seed-"));
	const overlay = join(dir, "gallery.yml");
	const config = parseEnv(readFileSync(join(REPO_ROOT, ".env.example"), "utf8"));
	const env = { ...process.env, SX_GALLERY_PROJECT: project, SX_GALLERY_SCENARIO: negative ? "broken-restore" : "control",
		SX_MEASURE_IMAGE_TAG: config.CLUSTERIO_IMAGE_TAG, SX_MEASURE_MOD_PACK: config.DEFAULT_MOD_PACK,
		SX_MEASURE_SEED_DATA: seed.replaceAll("\\", "/"),
		SX_MEASURE_PLUGINS: join(seed, "external_plugins").replaceAll("\\", "/"),
		SX_MEASURE_CONTROLLER_PORT: "8080" };
	const compose = async (...args) => {
		const [code, signal] = await once(spawn("docker", ["compose", "--env-file", ".env.example", "-p", project,
			"-f", "tools/tests/measure-rig.compose.yml", "-f", overlay, ...args],
			{ cwd: REPO_ROOT, env, stdio: "inherit", timeout: 480_000 }), "close");
		if (code !== 0) throw new Error("docker compose " + args[0] + " failed with " + (signal ?? "exit " + code));
	};
	console.log("Disposable project", project, "evidence in", dir);
	writeFileSync(overlay, "services:\n" + ["controller", "host-1", "host-2"].map(service =>
		"  " + service + ":\n    container_name: " + project + "-" + service + "\n    ports: !reset []\n").join(""));
	try {
		stage(seed, dist);
		if (reference) {
			stageTwins(seed, reference);
			env.SX_GALLERY_SCENARIO = "reference";
			writeFileSync(join(dir, "fixture.json"), JSON.stringify(reference, null, 2) + "\n");
		} else if (!negative) stageFaults(join(seed, "external_plugins/surface_export/module"));
		if (negative) {
			const validator = join(seed, "external_plugins/surface_export/module/validators/entity-flags.lua");
			const code = readFileSync(validator, "utf8");
			const marker = "  local slots = {}";
			assert.equal(code.split(marker).length, 2);
			writeFileSync(validator, code.replace(marker, marker + `
  local f = storage.sx_gallery_target
  if f and (f.mode == "swap" or f.mode == "missing") and math.abs(entity.position.x - f.x) <= 0.6
      and math.abs(entity.position.y - f.y) <= 0.6 then
    assert(inv[47].ammo == 7 and inv[48].ammo == 3)
    storage.sx_gallery_fault_count = storage.sx_gallery_fault_count + 1
    if f.mode == "missing" then error("injected magazine read failure") end
    inv[47].ammo, inv[48].ammo = inv[48].ammo, inv[47].ammo
    storage.sx_gallery_swap = {inv[47].ammo, inv[48].ammo}
  end`));
			const path = join(seed, "external_plugins/surface_export/module/core/deserializer.lua");
			writeFileSync(path, breakRestoration(readFileSync(path, "utf8")));
			const moduleDir = join(seed, "external_plugins/surface_export/module");
			// Exercise an export that ends before a destination report exists.
			const scanner = join(moduleDir, "export_scanners/entity-scanner.lua");
			const scan = readFileSync(scanner, "utf8");
			const tag = '  local name_tag = GameUtils.safe_get(entity, "name_tag")';
			assert.equal(scan.split(tag).length, 2);
			writeFileSync(scanner, scan.replace(tag, tag + `
  if storage.sx_omit_loader_tag == 0 and name_tag == "fixture-loader" then
    name_tag = nil
    storage.sx_omit_loader_tag = 1
  end`));
			const completion = join(moduleDir, "core/import-completion.lua");
			const original = readFileSync(completion, "utf8");
			const check = "local detail, unknown = EntityFlags.check_destination(";
			assert.equal(original.split(check).length, 2, "Expected one pre-commit check");
			const fault = readFileSync(join(REPO_ROOT, "tests/lab-gallery/ghost-fault.lua"), "utf8");
			// The floors are compared with the cargo, before the machines. This one has to be gone by then.
			const cargo = "local success, result = TransferValidation.validate_import(";
			assert.equal(original.split(cargo).length, 2, "Expected one check of cargo and floors");
			writeFileSync(completion, original.replace(check, () => fault + "\n" + check).replace(cargo, () => `local buried = storage.sx_gallery_buried
		if buried then
			local surface = job.target_surface
			buried.count, buried.before = buried.count + 1, surface.get_hidden_tile({34,24})
			surface.set_hidden_tile({34,24}, "empty-space")
			buried.after = surface.get_hidden_tile({34,24})
		end
		` + cargo));
			// Each place is compared as soon as something stands there, so this item has to be moved before that.
			const creation = join(moduleDir, "import_phases/entity_creation.lua");
			const places = readFileSync(creation, "utf8");
			const place = "EntityCreation.check_place(job, created, entity_data)";
			assert.equal(places.split(place).length, 2, "Expected one check of an item's place");
			writeFileSync(creation, places.replace(place, () => `local moved = storage.sx_gallery_moved
            if moved and entity_data.position.x == 28.5 and entity_data.position.y == -8.5 then
              moved.count, moved.before = moved.count + 1, created.position.x
              created.teleport({28.5 + 1 / 256, -8.5})
              moved.after = created.position.x
            end
            ` + place));
			cpSync(join(REPO_ROOT, "tests/lab-gallery/recovery.lua"), join(moduleDir, "gallery-recovery.lua"));
			const remote = join(moduleDir, "interfaces/remote-interface.lua");
			writeFileSync(remote, 'local gallery_recovery = require("modules/surface_export/gallery-recovery")\n'
				+ readFileSync(remote, "utf8").replace("    lifecycle_setup =",
					'    gallery_recovery = gallery_recovery,\n    lifecycle_setup ='));
		}
		// Blocking keeps two lanes from filling the shared engine cache at once.
		execFileSync("pwsh", ["-NoProfile", "-File", "tools/tests/measure-rig.ps1", "-Action", "cache"],
			{ cwd: REPO_ROOT, stdio: "inherit", env });
		await runProject(compose, async signal => {
			await link(project, signal);
			await runSuite(env, dir, signal);
		}, () => saveServerLogs(project, dir));
	} finally {
		rmSync(seed, { recursive: true, force: true, maxRetries: 3 });
	}
}
