#!/usr/bin/env node
// requires: docker access to a controller container (the development controller unless --controller names another); a running instance whose game is not tick-paused and whose lab-omnibus-state-v1 holds the script-state-parity strip reading as the manifest declares, with nothing else in the strip area (x 125..142, y -24..-15); no entity and no tile in the two scratch areas beside it (x 145..162 and x 165..182, same y); a player record at index 1 on the player force that is not connected; no marker of an earlier run and no shared lab state of an older save in storage; debug mode on, or off on an instance that has received its configuration; --yes to run, or --cleanup, which also writes
// produces: with --dry-run, the areas, lab state and debug mode as found and whether they would let a run start (the strip's reads are not taken), with no verdict line and exit 0 either way; with --yes, a foundation area and a second strip built on the scratch areas, the Selection Lab driven as player 1 through copy of the strip, paste onto the foundation, force paste over the second strip and undo, the counts in each of the lab's reports and the player-force entities of the strip's prototypes in the three areas, before the copy and after each later step, compared with the strip's entity count, every anchor of the pasted copy, the force-pasted copy and the strip the undo re-created read in a later command and compared with the manifest's declared reads and by unit number, then the player-force entities of the strip's prototypes destroyed and the tiles set back to empty space in the scratch areas and the lab state of player 1 and debug mode put back; with --cleanup, the same removal for a run that was interrupted and left its marker, and nothing without the marker; with --yes or --cleanup a [LABCHECK-JSON] line holding problems and cleanupProblems, which name what still stands in the scratch areas; exit 0 when both are empty, 1 otherwise or when a command fails before a verdict (then no verdict line), 2 on usage
// does not: build the strip, drive redo, a refused or rolled-back paste or the selection tool, turn the circuit condition true, destroy an entity that is not a player-force entity of a strip prototype in a scratch area (its own two tile writes pass remove_colliding_entities false, so anything else standing there stays; the builder's Lua it sends for the second strip refuses when that area holds any entity), count an entity of another kind or force after a lab step, read the strip area or the player's connection again in the command that writes, wait for an asteroid or another passing entity to leave an area (it fails instead), keep a lab state that player 1 makes between a cleanup that failed and --cleanup when the save had none, take the workflow lock or keep a second run or --cleanup from running at the same time, or authorize a run on a shared or production cluster
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { createClusterTransport, sleep } from "../../tools/shared/cluster-transport.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import { buildLua, differences, expectedReads, platformLua, readLua, stripArea, stripEntityNames, stripFixture } from "./build-script-state-strip.mjs";

export const LAB_PLAYER = 1;
export const PASTE = { x: 20, y: 0 };
export const SECOND = { x: 40, y: 0 };
export const SETTLE_TICKS = 120;
export const SETTLE_ATTEMPTS = 10;
export const VERDICT_PREFIX = "[LABCHECK-JSON] ";
const SETTLE_WAIT_MS = 2000;
const MARKER = "storage.lab_script_state_check";
const SCRATCH = [["paste", stripArea(PASTE)], ["second", stripArea(SECOND)]];
const AREAS = [["source", stripArea()], ...SCRATCH];
const AREA_NAMES = { source: "strip", paste: "paste", second: "second strip" };
const CARD_ENTITIES = 1;
const RESTORED = ["lab", "undo", "redo", "export_tick", "debug"];
const ELSEWHERE = ["player_entities", "chunks"];
const REPORTS = {
	copy: count => ({ records: count }),
	paste: count => ({ created: count, create_failed: 0 }),
	force: count => ({ created: count, create_failed: 0, blockers_replaced: count, blockers_guarded: 0, records_refused: 0 }),
	undo: count => ({ removed: count, missed: 0, resurrected: count, restore_failures: 0 }),
};

const flat = text => text.replace(/\s*\n\s*/g, " ").trim();
const corners = area => `${area.left},${area.top},${area.right},${area.bottom}`;
const quoted = fixture => stripEntityNames(fixture).map(name => `'${name}'`).join(",");
const CENSUS = `local function census(x0,y0,x1,y1) local tiles,owned,names=0,0,{}
	for x=x0,x1 do for y=y0,y1 do if s.get_tile(x,y).name~='empty-space' then tiles=tiles+1 end end end
	local found=s.find_entities_filtered({area={{x0,y0},{x1+1,y1+1}}})
	for i,e in ipairs(found) do if e.force.name=='player' then owned=owned+1 end if i<=5 then names[#names+1]=e.name end end
	return {entities=#found,owned=owned,tiles=tiles,names=table.concat(names,',')} end`;

export function stripEntityCount(fixture) {
	return fixture.anchors.length + CARD_ENTITIES;
}

export function stateLua(fixture) {
	return flat(`${platformLua(fixture.platformName)}
		${CENSUS}
		local p=game.get_player(${LAB_PLAYER})
		local lab=storage.selection_lab and storage.selection_lab[${LAB_PLAYER}]
		local chunks=0 for _ in s.get_chunks() do chunks=chunks+1 end
		return {success=true,tick=game.tick,paused=game.tick_paused==true,surface=s.name,
			debug=(storage.surface_export_config and storage.surface_export_config.debug_mode)==true,
			configured=storage.surface_export_configuration_received==true,
			player=(p and p.valid and p.force.name) or false,connected=(p and p.valid and p.connected)==true,
			lab=lab~=nil,undo=(lab and lab.undo and #lab.undo) or 0,redo=(lab and lab.redo and #lab.redo) or 0,
			export_tick=(lab and lab.export and lab.export.tick) or false,
			legacy=(storage.selection_export or storage.selection_lab_undo or storage.selection_lab_redo or storage.selection_lab_audit_prev)~=nil,
			marker=${MARKER}~=nil,player_entities=#s.find_entities_filtered({force='player'}),chunks=chunks,
			${AREAS.map(([key, area]) => `${key}=census(${corners(area)})`).join(",")}}`);
}

export function refusals(fixture, state) {
	const reasons = [];
	const count = stripEntityCount(fixture);
	if (state.paused) reasons.push("the game is tick-paused");
	if (state.player !== "player") reasons.push(`no player record at index ${LAB_PLAYER} on the player force, which force paste and undo need`);
	if (state.connected) reasons.push(`player ${LAB_PLAYER} is connected, and the check replaces that player's lab state while it runs`);
	if (state.marker) reasons.push("an earlier run left its marker in storage, so its scratch areas were not cleaned; run --cleanup");
	if (state.legacy) reasons.push("the save holds shared lab state, which a new lab state for the player would adopt");
	if (!state.debug && !state.configured) reasons.push("debug mode is off and the instance has not received its configuration, so turning debug mode on could not be undone");
	if (!/^[A-Za-z0-9_-]+$/.test(String(state.surface))) reasons.push(`the surface name ${state.surface} cannot be passed to the lab`);
	if (state.source?.entities !== count || state.source?.owned !== count) {
		reasons.push(`the strip area holds ${state.source?.entities} entities, ${state.source?.owned} of the player force (${state.source?.names || "none"}), `
			+ `not exactly the strip's ${count}; the lab copies everything in the area`);
	}
	for (const [key] of SCRATCH) {
		const census = state[key];
		if (census.entities || census.tiles) {
			reasons.push(`the ${AREA_NAMES[key]} area is not empty: ${census.entities} entities (${census.names || "none"}), ${census.tiles} tiles`);
		}
	}
	return reasons;
}

export function setupLua(fixture) {
	const paste = stripArea(PASTE);
	return flat(`${platformLua(fixture.platformName)}
		${CENSUS}
		if ${MARKER} then return {success=false,error='REFUSED: an earlier run left its marker'} end
		for _,c in ipairs({${SCRATCH.map(([, area]) => `census(${corners(area)})`).join(",")}}) do
			if c.entities>0 or c.tiles>0 then return {success=false,error='REFUSED: a scratch area is not empty'} end end
		local labs=storage.selection_lab
		local debug=(storage.surface_export_config and storage.surface_export_config.debug_mode)==true
		${MARKER}={had_table=labs~=nil,had_state=labs~=nil and labs[${LAB_PLAYER}]~=nil,state=labs and labs[${LAB_PLAYER}] or nil,debug=debug}
		if labs then labs[${LAB_PLAYER}]=nil end
		if not debug then remote.call('surface_export','configure',{debug_mode=true}) end
		local tiles={}
		for x=${paste.left},${paste.right} do for y=${paste.top},${paste.bottom} do tiles[#tiles+1]={name='space-platform-foundation',position={x,y}} end end
		s.set_tiles(tiles,true,false)
		return {success=true,tick=game.tick,tiles=#tiles}`);
}

export function countLua(fixture) {
	return flat(`${platformLua(fixture.platformName)}
		local function count(x0,y0,x1,y1) local box={{x0,y0},{x1+1,y1+1}}
			return {strip=#s.find_entities_filtered({area=box,force='player',name={${quoted(fixture)}}}),all=#s.find_entities_filtered({area=box})} end
		return {success=true,tick=game.tick,${AREAS.map(([key, area]) => `${key}=count(${corners(area)})`).join(",")}}`);
}

export function countProblems(when, counts, expected) {
	return Object.entries(expected).filter(([key, want]) => counts[key]?.strip !== want)
		.map(([key, want]) => `${when} the ${AREA_NAMES[key]} area holds ${counts[key]?.strip} player-force entities of the strip's kinds, `
			+ `expected ${want} (${counts[key]?.all} entities of any kind)`);
}

export function reportProblems(mode, report, count) {
	return Object.entries(REPORTS[mode](count)).filter(([key, want]) => report?.[key] !== want)
		.map(([key, want]) => `${mode}: the lab reported ${key}=${report?.[key]}, expected ${want}`);
}

export function driveLua(mode, area, surface) {
	const box = area ? `${area.left},${area.top},${area.right + 1},${area.bottom + 1}` : "nil,nil,nil,nil";
	return `local ok,r=pcall(remote.call,'surface_export','selection_lab_drive','${mode}',${LAB_PLAYER},${box},'${surface}') `
		+ "return {success=true,tick=game.tick,raised=not ok,reply=ok and r or tostring(r)}";
}

export function cleanupLua(fixture) {
	return flat(`${platformLua(fixture.platformName)}
		local m=${MARKER}
		if not m then return {success=true,tick=game.tick,marker=false,destroyed=0,tiles=0} end
		local destroyed,tiles=0,{}
		local function sweep(x0,y0,x1,y1)
			for _,e in pairs(s.find_entities_filtered({area={{x0,y0},{x1+1,y1+1}},force='player',name={${quoted(fixture)}}})) do
				if e.valid and e.destroy() then destroyed=destroyed+1 end end
			for x=x0,x1 do for y=y0,y1 do if s.get_tile(x,y).name~='empty-space' then tiles[#tiles+1]={name='empty-space',position={x,y}} end end end
		end
		${SCRATCH.map(([, area]) => `sweep(${corners(area)})`).join(" ")}
		if #tiles>0 then s.set_tiles(tiles,true,false) end
		local labs=storage.selection_lab
		local fresh=labs and labs[${LAB_PLAYER}]
		if fresh and fresh~=m.state and fresh.copy_box then local box=rendering.get_object_by_id(fresh.copy_box) if box and box.valid then box.destroy() end end
		if m.had_state then storage.selection_lab=labs or {} storage.selection_lab[${LAB_PLAYER}]=m.state
		elseif labs then labs[${LAB_PLAYER}]=nil if not m.had_table and next(labs)==nil then storage.selection_lab=nil end end
		if not m.debug then remote.call('surface_export','configure',{debug_mode=false}) end
		${MARKER}=nil
		return {success=true,tick=game.tick,marker=true,destroyed=destroyed,tiles=#tiles}`);
}

function remains(after) {
	return SCRATCH.filter(([key]) => after[key].owned || after[key].tiles).map(([key]) =>
		`the ${AREA_NAMES[key]} area still holds ${after[key].owned} player-force entities (${after[key].names || "none"}) and ${after[key].tiles} tiles`);
}

function strangers(after) {
	return SCRATCH.filter(([key]) => after[key].entities > after[key].owned).map(([key]) =>
		`after cleanup the ${AREA_NAMES[key]} area holds ${after[key].entities - after[key].owned} entities of another force (${after[key].names || "none"})`);
}

export function leftovers(before, after) {
	const problems = remains(after);
	if (after.marker) problems.push("the marker is still in storage");
	for (const key of RESTORED) {
		if (after[key] !== before[key]) problems.push(`${key} was ${before[key]} and is ${after[key]}`);
	}
	return problems;
}

export function changedElsewhere(before, after) {
	const problems = strangers(after);
	for (const key of ELSEWHERE) {
		if (after[key] !== before[key]) problems.push(`on the platform ${key} was ${before[key]} and is ${after[key]} after cleanup`);
	}
	return problems;
}

export function judge(fixture, reads) {
	const problems = [];
	const declared = expectedReads(fixture);
	const subjects = [["pasted copy", reads.pasted], ["force-pasted copy", reads.forced],
		["strip the undo re-created", reads.undone], ["source strip after the lab ran", reads.source]];
	for (const [subject, read] of subjects) {
		for (const anchor of fixture.anchors) {
			if (!declared[anchor.name] && !read.anchors?.[anchor.name]) problems.push(`${subject}: ${anchor.name} is absent`);
		}
		problems.push(...differences(fixture, read.anchors).map(text => `${subject}: ${text}`));
	}
	const unit = (read, name) => read.anchors?.[name]?.unit_number;
	for (const { name } of fixture.anchors) {
		const built = unit(reads.second, name);
		const forced = unit(reads.forced, name);
		const undone = unit(reads.undone, name);
		const source = unit(reads.source, name);
		if (forced !== undefined && forced === built) {
			problems.push(`force-pasted copy: ${name} is the entity that stood there before the force paste (unit ${built})`);
		}
		if (undone !== undefined && (undone === built || undone === forced)) {
			problems.push(`strip the undo re-created: ${name} was not re-created (unit ${undone})`);
		}
		if (source !== undefined && source !== unit(reads.sourceBefore, name)) {
			problems.push(`source strip after the lab ran: ${name} is not the entity that stood there (unit ${source}, was ${unit(reads.sourceBefore, name)})`);
		}
	}
	return problems;
}

async function settledRead({ fixture, run, sleep: wait }, offset, sinceTick, label) {
	for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
		await wait(SETTLE_WAIT_MS);
		const read = run(label, readLua(fixture, offset));
		if (read.tick - sinceTick >= SETTLE_TICKS) return read;
	}
	throw new Error(`${label}: the game advanced fewer than ${SETTLE_TICKS} ticks in ${SETTLE_ATTEMPTS * SETTLE_WAIT_MS} ms after tick ${sinceTick}`);
}

function drive(run, mode, area, surface, outcome) {
	const result = run(`drive ${mode}`, driveLua(mode, area, surface));
	if (result.raised) throw new Error(`the lab raised on ${mode}: ${result.reply}`);
	if (result.reply?.ok !== true) throw new Error(`the lab refused ${mode}: ${result.reply?.err}`);
	if (result.reply.report?.outcome !== outcome) {
		throw new Error(`${mode} ended ${result.reply.report?.outcome}, not ${outcome}: ${JSON.stringify(result.reply.report).slice(0, 300)}`);
	}
	return result;
}

function cleanUp({ fixture, run }, before, verdict) {
	try {
		const cleaned = run("cleanup", cleanupLua(fixture));
		if (!cleaned.marker) return;
		const after = run("state after", stateLua(fixture));
		verdict.cleanupProblems.push(...leftovers(before, after));
		verdict.problems.push(...changedElsewhere(before, after));
		verdict.detail += `${verdict.detail ? "; " : ""}${cleaned.destroyed} scratch entities and ${cleaned.tiles} tiles removed`;
	} catch (error) {
		verdict.cleanupProblems.push(`cleanup did not complete: ${error.message}`);
	}
}

export async function checkLabScriptState(io) {
	const { fixture, run } = io;
	const verdict = { problems: [], cleanupProblems: [], detail: "" };
	const count = stripEntityCount(fixture);
	const everywhere = { source: count, paste: count, second: count };
	const declared = Object.values(expectedReads(fixture)).reduce((sum, members) => sum + Object.keys(members).length, 0);
	let before;
	let sourceBefore;
	try {
		if (!declared) throw new Error("the manifest declares no reads for the strip, so nothing would be compared");
		before = run("state", stateLua(fixture));
		const reasons = refusals(fixture, before);
		if (!reasons.length) {
			sourceBefore = run("read strip", readLua(fixture));
			const strip = differences(fixture, sourceBefore.anchors);
			if (strip.length) reasons.push(`the strip does not read as declared (${strip.join("; ")}); build it first`);
		}
		if (reasons.length) {
			verdict.problems.push(...reasons.map(reason => `not run: ${reason}`));
			return verdict;
		}
	} catch (error) {
		verdict.problems.push(`not run: ${error.message}`);
		return verdict;
	}
	try {
		run("setup", setupLua(fixture));
		const built = run("build second strip", buildLua(fixture, SECOND));
		const second = await settledRead(io, SECOND, built.tick, "read second strip");
		const unbuilt = differences(fixture, second.anchors);
		if (unbuilt.length) throw new Error(`the second strip does not read as declared before the lab ran: ${unbuilt.join("; ")}`);
		const ready = countProblems("before the copy", run("count before copy", countLua(fixture)), { ...everywhere, paste: 0 });
		if (ready.length) throw new Error(ready.join("; "));
		const copy = drive(run, "copy", stripArea(), before.surface, "copied");
		const copied = reportProblems("copy", copy.reply.report, count);
		if (copied.length) throw new Error(`${copied.join("; ")}; nothing was pasted`);
		const paste = drive(run, "paste", stripArea(PASTE), before.surface, "pasted");
		const pasted = await settledRead(io, PASTE, paste.tick, "read pasted copy");
		const afterPaste = run("count after paste", countLua(fixture));
		const force = drive(run, "force", stripArea(SECOND), before.surface, "force_pasted");
		const forced = await settledRead(io, SECOND, force.tick, "read force-pasted copy");
		const afterForce = run("count after force", countLua(fixture));
		const undo = drive(run, "undo", null, before.surface, "undone");
		const undone = await settledRead(io, SECOND, undo.tick, "read re-created strip");
		const afterUndo = run("count after undo", countLua(fixture));
		const source = run("read strip after", readLua(fixture));
		verdict.problems.push(...judge(fixture, { sourceBefore, second, pasted, forced, undone, source }),
			...reportProblems("paste", paste.reply.report, count), ...countProblems("after the paste", afterPaste, everywhere),
			...reportProblems("force", force.reply.report, count), ...countProblems("after the force paste", afterForce, everywhere),
			...reportProblems("undo", undo.reply.report, count), ...countProblems("after the undo", afterUndo, everywhere));
		verdict.detail = `${declared} declared reads compared on the pasted copy, the force-pasted copy and the strip the undo re-created`;
	} catch (error) {
		verdict.problems.push(`not completed: ${error.message}`);
	}
	cleanUp(io, before, verdict);
	return verdict;
}

export function removeInterruptedRun({ fixture, run }) {
	const verdict = { problems: [], cleanupProblems: [], detail: "no marker in storage; nothing removed" };
	if (!run("state", stateLua(fixture)).marker) return verdict;
	run("cleanup", cleanupLua(fixture));
	const after = run("state after", stateLua(fixture));
	if (after.marker) verdict.cleanupProblems.push("the marker is still in storage");
	verdict.cleanupProblems.push(...remains(after));
	verdict.problems.push(...strangers(after));
	verdict.detail = `an interrupted run's scratch areas were removed; lab ${after.lab ? "state present" : "state absent"}, debug mode ${after.debug ? "on" : "off"}`;
	return verdict;
}

async function main() {
	const { values } = parseArgs({ options: {
		instance: { type: "string" }, controller: { type: "string" },
		"dry-run": { type: "boolean", default: false }, yes: { type: "boolean", default: false },
		cleanup: { type: "boolean", default: false },
	} });
	if (!values.instance || [values["dry-run"], values.yes, values.cleanup].filter(Boolean).length !== 1) {
		console.error("usage: check-lab-script-state.mjs --instance <name|id> (--dry-run | --yes | --cleanup) [--controller <container>]");
		process.exitCode = 2;
		return;
	}
	const fixture = stripFixture(loadGalleryManifest(new URL("../../", import.meta.url)));
	const transport = createClusterTransport(values.controller ? { controller: values.controller } : {});
	const run = (label, body) => {
		const result = /^\d+$/.test(values.instance) ? transport.luaById(values.instance, body) : transport.lua(values.instance, body);
		if (result?.success !== true) throw new Error(`${label}: ${result?.error || "Lua observation unavailable"}`);
		return result;
	};
	if (values["dry-run"]) {
		const state = run("state", stateLua(fixture));
		console.log(JSON.stringify(state, null, 1));
		const reasons = refusals(fixture, state);
		console.log(reasons.length ? `would not run: ${reasons.join("; ")}` : "the scratch areas are empty and the lab can be driven");
		return;
	}
	const verdict = values.cleanup ? removeInterruptedRun({ fixture, run }) : await checkLabScriptState({ fixture, run, sleep });
	for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
	for (const problem of verdict.cleanupProblems) console.error(`CLEANUP FAILED ${problem}`);
	console.log(`${VERDICT_PREFIX}${JSON.stringify(verdict)}`);
	process.exitCode = verdict.problems.length || verdict.cleanupProblems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch(error => { console.error(`FAIL ${error.message}`); process.exitCode = 1; });
}
