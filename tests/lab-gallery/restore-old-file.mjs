// node tests/lab-gallery/restore-old-file.mjs  makes restore-2.0.0.json again.
// It loads the Lua code of a released version, unchanged, into a private offline game, lets that code export the ship
// of restore-ship.lua and keeps the text that the released server handed to the controller. Needs Git with the tag,
// the Gallery engine cache and the host image. No cluster connection.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ask } from "./reference-save.mjs";
import { oldFile, shipLua, shipName } from "./restore.mjs";

const oldVersion = "v0.13.0-beta.3";
const root = resolve(import.meta.dirname, "../..");
const module = "docker/seed-data/external_plugins/surface_export/module/";

// Every file becomes a function and require runs it once, as in a saved game. Clusterio's own module is the only
// one that is missing offline: it passes messages to the server program, which is not there either.
export function bundle(files) {
	const modules = Object.entries(files).map(([name, code]) =>
		`files[${JSON.stringify("modules/surface_export/" + name.replace(/\.lua$/, ""))}]=function() local require=use ${code}\nend\n`);
	return `local files,loaded={},{["modules/clusterio/api"]={send_json=function() end,events={}}}
		local function use(name) if loaded[name]==nil then loaded[name]=assert(files[name],"missing "..name)() or true end return loaded[name] end
		${modules.join("")}`;
}

function released(tag) {
	const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
	const names = git("ls-tree", "-r", "--name-only", tag, module).split("\n")
		.filter(name => name.endsWith(".lua") && name !== module + "control.lua");
	return Object.fromEntries(names.map(name => [name.slice(module.length), git("show", tag + ":" + name)]));
}

const exportShip = `
	local Async=use("modules/surface_export/core/async-processor")
	storage.surface_export_config={debug_mode=false} storage.platform_exports={} storage.source_recovery_ready=true storage.source_recovery_epoch="offline"
	storage.source_recovery_identities,storage.source_recovery_surface_epochs={},{}
	Async.init()
	local ship for _,p in pairs(game.forces.player.platforms) do if p.name=="${shipName}" then ship=p end end
	storage.source_recovery_surface_epochs[ship.surface.index]="offline"
	storage.old_job=assert(Async.queue_export(ship.index,"player","fixture"))
	script.on_nth_tick(1,function() Async.process_tick() end)
	return storage.old_job`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const code = bundle(released(oldVersion));
	// The answer of get_export_json, which the server program of that version asked for.
	const text = `return use("modules/surface_export/interfaces/remote/base").json_wrap(use("modules/surface_export/interfaces/remote/get-export"))(storage.old_job)`;
	const read = shipLua(shipName);
	const answers = await ask([shipLua(shipName, true), read, code + exportShip, code + text, read], { wait: 4 });
	for (const answer of answers) assert.ok(answer.ok, answer.value);
	assert.deepEqual(answers[4].value.values, answers[1].value.values, "The export changed the ship");
	writeFileSync(oldFile, answers[3].value + "\n");
	console.log("Wrote", oldFile, answers[3].value.length, "characters by", oldVersion, "in Factorio", answers[1].value.engine);
	if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(answers, null, "\t"));
}
