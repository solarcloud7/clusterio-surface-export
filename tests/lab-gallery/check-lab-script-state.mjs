#!/usr/bin/env node
// requires: docker access to a controller container (the development controller unless --controller names another); a running instance whose lab-omnibus-state-v1 holds the script-state-parity strip reading as the manifest declares; no entity and no tile in the two scratch areas beside the strip (x 145..162 and x 165..182, y -24..-15); a player record at index 1 on the player force; --yes to run
// produces: with --dry-run, the scratch areas, lab state and debug mode as found; with --yes, a foundation area and a second strip built on the scratch areas, the Selection Lab driven through copy of the strip, paste onto the foundation, force paste over the second strip and undo, every anchor of the pasted copy, the force-pasted copy and the strip the undo re-created read in a later command and compared with the manifest's declared reads, then the scratch entities and tiles removed and the lab state of player 1 and debug mode put back; with --cleanup, the same removal for a run that was interrupted and left its marker; a [LABCHECK-JSON] line holding problems and cleanupProblems; exit 0 when both are empty, 1 otherwise, 2 on usage
// does not: build the strip, drive redo, a refused or rolled-back paste or the selection tool of a connected player, turn the circuit condition true, remove an entity that is not a player-force entity of a strip prototype or anything outside the scratch areas, take the workflow lock, or authorize a run on a shared or production cluster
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
const AREA_NAMES = { paste: "paste", second: "second strip" };
const RESTORED = ["lab", "undo", "redo", "export_tick", "debug"];
const ELSEWHERE = ["player_entities", "chunks"];

const flat = text => text.replace(/\s*\n\s*/g, " ").trim();
const corners = area => `${area.left},${area.top},${area.right},${area.bottom}`;
const CENSUS = `local function census(x0,y0,x1,y1) local tiles,owned,names=0,0,{}
	for x=x0,x1 do for y=y0,y1 do if s.get_tile(x,y).name~='empty-space' then tiles=tiles+1 end end end
	local found=s.find_entities_filtered({area={{x0,y0},{x1+1,y1+1}}})
	for i,e in ipairs(found) do if e.force.name=='player' then owned=owned+1 end if i<=5 then names[#names+1]=e.name end end
	return {entities=#found,owned=owned,tiles=tiles,names=table.concat(names,',')} end`;

export function stateLua(fixture) {
	return flat(`${platformLua(fixture.platformName)}
		${CENSUS}
		local p=game.get_player(${LAB_PLAYER})
		local lab=storage.selection_lab and storage.selection_lab[${LAB_PLAYER}]
		local chunks=0 for _ in s.get_chunks() do chunks=chunks+1 end
		return {success=true,tick=game.tick,paused=game.tick_paused==true,surface=s.name,
			debug=(storage.surface_export_config and storage.surface_export_config.debug_mode)==true,
			configured=storage.surface_export_configuration_received==true,
			player=(p and p.valid and p.force.name) or false,
			lab=lab~=nil,undo=(lab and lab.undo and #lab.undo) or 0,redo=(lab and lab.redo and #lab.redo) or 0,
			export_tick=(lab and lab.export and lab.export.tick) or false,
			legacy=(storage.selection_export or storage.selection_lab_undo or storage.selection_lab_redo or storage.selection_lab_audit_prev)~=nil,
			marker=${MARKER}~=nil,player_entities=#s.find_entities_filtered({force='player'}),chunks=chunks,
			${SCRATCH.map(([key, area]) => `${key}=census(${corners(area)})`).join(",")}}`);
}

export function refusals(state) {
	const reasons = [];
	if (state.paused) reasons.push("the game is tick-paused");
	if (state.player !== "player") reasons.push(`no player record at index ${LAB_PLAYER} on the player force, which force paste and undo need`);
	if (state.marker) reasons.push("an earlier run left its marker in storage, so its scratch areas were not cleaned; run --cleanup");
	if (state.legacy) reasons.push("the save holds shared lab state, which a new lab state for the player would adopt");
	if (!state.debug && !state.configured) reasons.push("debug mode is off and the instance has not received its configuration, so turning debug mode on could not be undone");
	if (!/^[A-Za-z0-9_-]+$/.test(String(state.surface))) reasons.push(`the surface name ${state.surface} cannot be passed to the lab`);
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
		s.set_tiles(tiles)
		return {success=true,tick=game.tick,tiles=#tiles}`);
}

export function driveLua(mode, area, surface) {
	const box = area ? `${area.left},${area.top},${area.right + 1},${area.bottom + 1}` : "nil,nil,nil,nil";
	return `local ok,r=pcall(remote.call,'surface_export','selection_lab_drive','${mode}',${LAB_PLAYER},${box},'${surface}') `
		+ "return {success=true,tick=game.tick,raised=not ok,reply=ok and r or tostring(r)}";
}

export function cleanupLua(fixture) {
	const names = stripEntityNames(fixture).map(name => `'${name}'`).join(",");
	return flat(`${platformLua(fixture.platformName)}
		local m=${MARKER}
		if not m then return {success=true,tick=game.tick,marker=false,destroyed=0,tiles=0} end
		local destroyed,tiles=0,{}
		local function sweep(x0,y0,x1,y1)
			for _,e in pairs(s.find_entities_filtered({area={{x0,y0},{x1+1,y1+1}},force='player',name={${names}}})) do
				if e.valid and e.destroy() then destroyed=destroyed+1 end end
			for x=x0,x1 do for y=y0,y1 do if s.get_tile(x,y).name~='empty-space' then tiles[#tiles+1]={name='empty-space',position={x,y}} end end end
		end
		${SCRATCH.map(([, area]) => `sweep(${corners(area)})`).join(" ")}
		if #tiles>0 then s.set_tiles(tiles) end
		local labs=storage.selection_lab
		local fresh=labs and labs[${LAB_PLAYER}]
		if fresh and fresh.copy_box then local box=rendering.get_object_by_id(fresh.copy_box) if box and box.valid then box.destroy() end end
		if m.had_state then storage.selection_lab=labs or {} storage.selection_lab[${LAB_PLAYER}]=m.state
		elseif labs then labs[${LAB_PLAYER}]=nil if not m.had_table and next(labs)==nil then storage.selection_lab=nil end end
		if not m.debug then remote.call('surface_export','configure',{debug_mode=false}) end
		${MARKER}=nil
		return {success=true,tick=game.tick,marker=true,destroyed=destroyed,tiles=#tiles}`);
}

export function leftovers(before, after) {
	const problems = [];
	for (const [key] of SCRATCH) {
		const census = after[key];
		if (census.owned || census.tiles) {
			problems.push(`the ${AREA_NAMES[key]} area still holds ${census.owned} player-force entities (${census.names || "none"}) and ${census.tiles} tiles`);
		}
	}
	if (after.marker) problems.push("the marker is still in storage");
	for (const key of RESTORED) {
		if (after[key] !== before[key]) problems.push(`${key} was ${before[key]} and is ${after[key]}`);
	}
	return problems;
}

export function changedElsewhere(before, after) {
	const problems = [];
	for (const [key] of SCRATCH) {
		const census = after[key];
		if (census.entities > census.owned) {
			problems.push(`after cleanup the ${AREA_NAMES[key]} area holds ${census.entities - census.owned} entities of another force (${census.names || "none"})`);
		}
	}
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
	let before;
	let sourceBefore;
	try {
		before = run("state", stateLua(fixture));
		const reasons = refusals(before);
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
		drive(run, "copy", stripArea(), before.surface, "copied");
		const paste = drive(run, "paste", stripArea(PASTE), before.surface, "pasted");
		const pasted = await settledRead(io, PASTE, paste.tick, "read pasted copy");
		const force = drive(run, "force", stripArea(SECOND), before.surface, "force_pasted");
		const forced = await settledRead(io, SECOND, force.tick, "read force-pasted copy");
		const undo = drive(run, "undo", null, before.surface, "undone");
		const undone = await settledRead(io, SECOND, undo.tick, "read re-created strip");
		const source = run("read strip after", readLua(fixture));
		verdict.problems.push(...judge(fixture, { sourceBefore, second, pasted, forced, undone, source }));
		const reads = Object.values(expectedReads(fixture)).reduce((sum, members) => sum + Object.keys(members).length, 0);
		verdict.detail = `${reads} declared reads compared on the pasted copy, the force-pasted copy and the strip the undo re-created`;
	} catch (error) {
		verdict.problems.push(`not completed: ${error.message}`);
	}
	cleanUp(io, before, verdict);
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
		const reasons = refusals(state);
		console.log(reasons.length ? `would not run: ${reasons.join("; ")}` : "the scratch areas are empty and the lab can be driven");
		return;
	}
	let verdict;
	if (values.cleanup) {
		const state = run("state", stateLua(fixture));
		verdict = { problems: [], cleanupProblems: [], detail: "" };
		if (state.marker) {
			run("cleanup", cleanupLua(fixture));
			const after = run("state after", stateLua(fixture));
			if (after.marker) verdict.cleanupProblems.push("the marker is still in storage");
			for (const [key] of SCRATCH) {
				if (after[key].owned || after[key].tiles) {
					verdict.cleanupProblems.push(`the ${AREA_NAMES[key]} area still holds ${after[key].owned} player-force entities (${after[key].names || "none"}) and ${after[key].tiles} tiles`);
				}
			}
			verdict.detail = `an interrupted run's scratch areas were removed; lab ${after.lab ? "state present" : "state absent"}, debug mode ${after.debug ? "on" : "off"}`;
		} else {
			verdict.detail = "no marker in storage; nothing removed";
		}
	} else {
		verdict = await checkLabScriptState({ fixture, run, sleep });
	}
	for (const problem of verdict.problems) console.error(`FAIL ${problem}`);
	for (const problem of verdict.cleanupProblems) console.error(`CLEANUP FAILED ${problem}`);
	console.log(`${VERDICT_PREFIX}${JSON.stringify(verdict)}`);
	process.exitCode = verdict.problems.length || verdict.cleanupProblems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch(error => { console.error(`FAIL ${error.message}`); process.exitCode = 1; });
}
