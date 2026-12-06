#!/usr/bin/env node
// requires: docker access to a controller container (the development controller unless --controller names another), a running instance holding lab-omnibus-state-v1, and --yes to build
// produces: with --dry-run, what the strip area holds; with --yes, the script-state-parity strip built from the manifest anchors when the area holds no entity (foundation, gun turrets, assembling machines, furnace, mining drill, inserter, their constant combinator and a card panel); with --yes or --check, each anchor's active, disabled_by_script, disabled_by_control_behavior, status and unit number read in a later command, the first four compared with the manifest's declared reads; exit 1 when the build fails or a read differs
// does not: rebuild, repair or remove entities already in the strip area, save the game, replace a baked save, or authorize a run on a shared or production cluster
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { createClusterTransport, sleep } from "../../tools/shared/cluster-transport.mjs";
import { loadGalleryManifest } from "./manifest.mjs";

export const FIXTURE_ID = "script-state-parity";
export const STRIP = { left: 125, top: -24, right: 142, bottom: -15 };
const CARD = { entity: "display-panel", x: 125.5, y: -23.5 };
const CONDITION = "{first_signal={type='virtual',name='signal-A'},comparator='>',constant=0}";
export const ROLES = {
	"turret-enabled": { insert: { name: "firearm-magazine", count: 10 } },
	"turret-script": { script: true },
	"turret-circuit": { circuit: true },
	"assembler-circuit": { circuit: true },
	"furnace-circuit": { circuit: true },
	"drill-circuit": { circuit: true },
	"inserter-circuit": { circuit: true },
	"assembler-script": { script: true },
	"condition-source": { source: true },
};

function luaString(text) {
	if (/[^\x20-\x7e\n]/.test(text)) throw new Error("Card text must be printable ASCII");
	return `"${text.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n")}"`;
}

export function stripFixture(manifest) {
	const fixture = manifest.fixtures.find(candidate => candidate.id === FIXTURE_ID);
	if (!fixture) throw new Error(`Fixture ${FIXTURE_ID} is not in the manifest`);
	if (!/^[A-Za-z0-9_-]+$/.test(fixture.platformName || "")) throw new Error(`Fixture ${FIXTURE_ID} has no usable platform name`);
	const anchors = fixture.anchors || [];
	const names = anchors.map(anchor => anchor.name).sort();
	if (JSON.stringify(names) !== JSON.stringify(Object.keys(ROLES).sort())) {
		throw new Error(`Manifest anchors ${names.join(", ")} do not match the strip roles`);
	}
	for (const anchor of anchors) {
		if (!/^[a-z0-9-]+$/.test(anchor.entity) || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)
			|| anchor.x < STRIP.left + 1 || anchor.x > STRIP.right || anchor.y < STRIP.top + 1 || anchor.y > STRIP.bottom) {
			throw new Error(`Anchor ${anchor.name} is malformed or outside the strip`);
		}
	}
	return fixture;
}

const HERE = { x: 0, y: 0 };

export function stripArea(offset = HERE) {
	return { left: STRIP.left + offset.x, top: STRIP.top + offset.y, right: STRIP.right + offset.x, bottom: STRIP.bottom + offset.y };
}

export function stripEntityNames(fixture) {
	return [...new Set([...fixture.anchors.map(anchor => anchor.entity), CARD.entity])];
}

export function platformLua(platformName, offset = HERE) {
	const area = stripArea(offset);
	return `local s for _,p in pairs(game.forces.player.platforms) do `
		+ `if p.valid and p.name=='${platformName}' then s=p.surface end end `
		+ `if not s then return {success=false,error='platform ${platformName} missing'} end `
		+ `local area={{${area.left},${area.top}},{${area.right + 1},${area.bottom + 1}}} `;
}

export function surveyLua(fixture, offset = HERE) {
	const area = stripArea(offset);
	return `${platformLua(fixture.platformName, offset)}local foreign=0 `
		+ `for x=${area.left},${area.right} do for y=${area.top},${area.bottom} do local t=s.get_tile(x,y).name `
		+ `if t~='empty-space' and t~='space-platform-foundation' then foreign=foreign+1 end end end `
		+ `return {success=true,entities=#s.find_entities_filtered({area=area}),foreignTiles=foreign,tick=game.tick}`;
}

export function buildLua(fixture, offset = HERE) {
	const area = stripArea(offset);
	const card = fixture.testCard;
	const text = `LAW: \n${card.law}\n\nACTION: \n${card.action}\n\nEXPECT: \n${card.expected}\n\nFORBIDDEN: \n${card.forbidden}`;
	const byName = Object.fromEntries(fixture.anchors.map(anchor => [anchor.name, anchor]));
	const source = byName["condition-source"];
	const lines = fixture.anchors.filter(anchor => anchor.name !== "condition-source").map(anchor => {
		const role = ROLES[anchor.name];
		return `do local e=mk('${anchor.entity}',${anchor.x + offset.x},${anchor.y + offset.y}) `
			+ (role.insert ? `if e.insert({name='${role.insert.name}',count=${role.insert.count}})~=${role.insert.count} `
				+ "then error('ammunition not inserted') end " : "")
			+ (role.circuit ? "wire(e) " : "")
			+ (role.script ? "e.disabled_by_script=true " : "")
			+ "end";
	});
	return `${platformLua(fixture.platformName, offset)}
if #s.find_entities_filtered({area=area})>0 then return {success=false,error='REFUSED: the strip area already holds entities'} end
local tiles={}
for x=${area.left},${area.right} do for y=${area.top},${area.bottom} do local t=s.get_tile(x,y).name
if t=='empty-space' then tiles[#tiles+1]={name='space-platform-foundation',position={x,y}}
elseif t~='space-platform-foundation' then return {success=false,error='REFUSED: foreign tile '..t..' in the strip area'} end end end
if #tiles>0 then s.set_tiles(tiles) end
local made={}
local function mk(n,x,y) local e=s.create_entity({name=n,position={x,y},force='player'}) if not e then error('could not create '..n) end made[#made+1]=e return e end
local ok,err=pcall(function()
local source=mk('${source.entity}',${source.x + offset.x},${source.y + offset.y})
local function wire(e) e.get_wire_connector(defines.wire_connector_id.circuit_red,true).connect_to(source.get_wire_connector(defines.wire_connector_id.circuit_red,true),false,defines.wire_origin.player)
local cb=e.get_or_create_control_behavior() cb.circuit_enable_disable=true cb.circuit_condition=${CONDITION} end
${lines.join("\n")}
local card=mk('${CARD.entity}',${CARD.x + offset.x},${CARD.y + offset.y}) card.display_panel_text=${luaString(text)} card.display_panel_always_show=true card.display_panel_show_in_chart=true
end)
if not ok then
for _,e in ipairs(made) do if e.valid then e.destroy() end end
for _,t in ipairs(tiles) do t.name='empty-space' end
if #tiles>0 then s.set_tiles(tiles) end
return {success=false,error='build failed and was removed: '..tostring(err)}
end
return {success=true,tiles=#tiles,entities=#made,tick=game.tick}`.replace(/\n/g, " ");
}

export function readLua(fixture, offset = HERE) {
	const reads = fixture.anchors.map(anchor => {
		const x = anchor.x + offset.x;
		const y = anchor.y + offset.y;
		return `do local e=s.find_entities_filtered({name='${anchor.entity}',`
			+ `area={{${x - 0.6},${y - 0.6}},{${x + 0.6},${y + 0.6}}}})[1] `
			+ `out['${anchor.name}']=e and {active=e.active,disabled_by_script=e.disabled_by_script,`
			+ `disabled_by_control_behavior=e.disabled_by_control_behavior,status=e.status,unit_number=e.unit_number} or false end`;
	});
	return `${platformLua(fixture.platformName, offset)}local out={} ${reads.join(" ")} return {success=true,tick=game.tick,anchors=out}`;
}

export function expectedReads(fixture) {
	const expected = {};
	for (const check of fixture.lifecycle?.verify || []) {
		if (check.check !== "physical_read" || check.read !== "property" || check.op !== "eq") continue;
		(expected[check.locator.anchor] ??= {})[check.path] = check.expected;
	}
	return expected;
}

export function differences(fixture, anchors) {
	const problems = [];
	for (const [name, properties] of Object.entries(expectedReads(fixture))) {
		for (const [path, expected] of Object.entries(properties)) {
			const actual = anchors?.[name] ? anchors[name][path] : undefined;
			if (actual !== expected) problems.push(`${name}.${path}=${actual} expected ${expected}`);
		}
	}
	return problems;
}

async function main() {
	const { values } = parseArgs({ options: {
		instance: { type: "string" }, controller: { type: "string" },
		"dry-run": { type: "boolean", default: false }, yes: { type: "boolean", default: false },
		check: { type: "boolean", default: false },
	} });
	if (!values.instance || [values["dry-run"], values.yes, values.check].filter(Boolean).length !== 1) {
		console.error("usage: build-script-state-strip.mjs --instance <name|id> (--dry-run | --yes | --check) [--controller <container>]");
		process.exitCode = 2;
		return;
	}
	const fixture = stripFixture(loadGalleryManifest(new URL("../../", import.meta.url)));
	const io = createClusterTransport(values.controller ? { controller: values.controller } : {});
	const run = body => {
		const result = /^\d+$/.test(values.instance) ? io.luaById(values.instance, body) : io.lua(values.instance, body);
		if (result?.success !== true) throw new Error(result?.error || "Lua observation unavailable");
		return result;
	};
	const survey = run(surveyLua(fixture));
	console.log(`strip area on ${values.instance}: ${survey.entities} entities, ${survey.foreignTiles} foreign tiles`);
	if (values["dry-run"]) return;
	if (values.yes && survey.entities === 0) {
		const built = run(buildLua(fixture));
		console.log(`built ${built.entities} entities on ${built.tiles} new foundation tiles at tick ${built.tick}`);
		await sleep(2000);
	} else if (values.yes) {
		console.log("the strip area already holds entities; nothing built");
	}
	const read = run(readLua(fixture));
	console.log(JSON.stringify(read.anchors, null, 1));
	const problems = differences(fixture, read.anchors);
	if (problems.length) throw new Error(`strip reads differ from the manifest: ${problems.join("; ")}`);
	console.log(`every declared read matches the manifest at tick ${read.tick}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch(error => { console.error(`FAIL ${error.message}`); process.exitCode = 1; });
}
