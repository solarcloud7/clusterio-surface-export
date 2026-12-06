import assert from "node:assert/strict";
import test from "node:test";
import { loadGalleryManifest } from "./manifest.mjs";
import { STRIP, buildLua, expectedReads, readLua, stripArea, stripEntityNames, stripFixture } from "./build-script-state-strip.mjs";
import { LAB_PLAYER, PASTE, SECOND, SETTLE_ATTEMPTS, SETTLE_TICKS, changedElsewhere, checkLabScriptState, cleanupLua, countLua, countProblems,
	driveLua, judge, leftovers, refusals, removeInterruptedRun, reportProblems, setupLua, stateLua, stripEntityCount } from "./check-lab-script-state.mjs";

const repoRoot = new URL("../../", import.meta.url);
const strip = stripFixture(loadGalleryManifest(repoRoot));
const COUNT = stripEntityCount(strip);
const CIRCUIT_MACHINES = ["turret-circuit", "assembler-circuit", "furnace-circuit", "drill-circuit"];
const ORDER = ["state", "read strip", "setup", "build second strip", "read second strip", "count before copy", "drive copy", "drive paste",
	"read pasted copy", "count after paste", "drive force", "read force-pasted copy", "count after force", "drive undo",
	"read re-created strip", "count after undo", "read strip after", "cleanup", "state after"];
const EMPTY = { entities: 0, owned: 0, tiles: 0, names: "" };
const BUILT = { entities: COUNT, owned: COUNT, tiles: 180, names: "display-panel,gun-turret,gun-turret,gun-turret,inserter" };
const REPORT = {
	copied: { records: COUNT },
	pasted: { created: COUNT, create_failed: 0 },
	force_pasted: { created: COUNT, create_failed: 0, blockers_replaced: COUNT, blockers_guarded: 0, records_refused: 0 },
	undone: { removed: COUNT, missed: 0, resurrected: COUNT, restore_failures: 0 },
};

function anchorsFrom(firstUnit, change = {}) {
	const declared = expectedReads(strip);
	return Object.fromEntries(strip.anchors.map((anchor, index) => [anchor.name,
		anchor.name in change ? change[anchor.name] : { ...declared[anchor.name], unit_number: firstUnit + index }]));
}
const scriptDisabled = firstUnit => anchorsFrom(firstUnit, Object.fromEntries(CIRCUIT_MACHINES.map(name =>
	[name, { ...expectedReads(strip)[name], disabled_by_script: true, unit_number: firstUnit + 50 + CIRCUIT_MACHINES.indexOf(name) }])));
const found = (extra = {}) => ({ success: true, paused: false, surface: "platform-1", debug: true, configured: true, player: "player",
	connected: false, lab: true, undo: 10, redo: 0, export_tick: 5, legacy: false, marker: false, player_entities: 440, chunks: 40,
	source: BUILT, paste: EMPTY, second: EMPTY, ...extra });
const lab = (outcome, change = {}) => ({ success: true, raised: false, reply: { ok: true, report: { outcome, ...REPORT[outcome], ...change } } });
const counted = (change = {}) => ({ success: true, source: { strip: COUNT, all: COUNT }, paste: { strip: COUNT, all: COUNT },
	second: { strip: COUNT, all: COUNT }, ...change });

function world(overrides = {}, fixture = strip) {
	let tick = 1000;
	const calls = [];
	const replies = {
		"state": () => found(),
		"read strip": () => ({ success: true, anchors: anchorsFrom(100) }),
		"setup": () => ({ success: true, tiles: 180 }),
		"build second strip": () => ({ success: true, tiles: 180, entities: 10 }),
		"read second strip": () => ({ success: true, anchors: anchorsFrom(200) }),
		"count before copy": () => counted({ paste: { strip: 0, all: 0 } }),
		"drive copy": () => lab("copied"),
		"drive paste": () => lab("pasted"),
		"read pasted copy": () => ({ success: true, anchors: anchorsFrom(300) }),
		"count after paste": () => counted(),
		"drive force": () => lab("force_pasted"),
		"read force-pasted copy": () => ({ success: true, anchors: anchorsFrom(400) }),
		"count after force": () => counted(),
		"drive undo": () => lab("undone"),
		"read re-created strip": () => ({ success: true, anchors: anchorsFrom(500) }),
		"count after undo": () => counted(),
		"read strip after": () => ({ success: true, anchors: anchorsFrom(100) }),
		"cleanup": () => ({ success: true, marker: true, destroyed: 20, tiles: 360 }),
		"state after": () => found(),
		...overrides,
	};
	const run = (label, lua) => {
		calls.push({ label, lua });
		tick += SETTLE_TICKS;
		const reply = replies[label]();
		if (reply instanceof Error) throw reply;
		return { tick, ...reply };
	};
	return { io: { fixture, run, sleep: async () => {} }, calls, labels: () => calls.map(call => call.label) };
}

test("a lab that keeps the declared state passes, and the scratch areas are removed last", async () => {
	const { io, calls, labels } = world();
	const verdict = await checkLabScriptState(io);
	assert.deepEqual(verdict.problems, []);
	assert.deepEqual(verdict.cleanupProblems, []);
	assert.equal(verdict.detail, "25 declared reads compared on the pasted copy, the force-pasted copy and the strip the undo re-created; "
		+ "20 scratch entities and 360 tiles removed");
	assert.deepEqual(labels(), ORDER);
	const sent = label => calls.find(call => call.label === label).lua;
	assert.equal(sent("setup"), setupLua(strip));
	assert.equal(sent("build second strip"), buildLua(strip, SECOND));
	assert.equal(sent("drive copy"), driveLua("copy", stripArea(), "platform-1"));
	assert.equal(sent("drive paste"), driveLua("paste", stripArea(PASTE), "platform-1"));
	assert.equal(sent("read pasted copy"), readLua(strip, PASTE));
	assert.equal(sent("drive force"), driveLua("force", stripArea(SECOND), "platform-1"));
	assert.equal(sent("read force-pasted copy"), readLua(strip, SECOND));
	assert.equal(sent("drive undo"), driveLua("undo", null, "platform-1"));
	assert.equal(sent("read re-created strip"), readLua(strip, SECOND));
	assert.equal(sent("read strip after"), readLua(strip));
	assert.equal(sent("cleanup"), cleanupLua(strip));
	for (const label of ["count before copy", "count after paste", "count after force", "count after undo"]) {
		assert.equal(sent(label), countLua(strip));
	}
});

test("circuit-stopped machines that come back disabled by script fail four reads on each subject", async () => {
	const { io, labels } = world({
		"read pasted copy": () => ({ success: true, anchors: scriptDisabled(300) }),
		"read force-pasted copy": () => ({ success: true, anchors: scriptDisabled(400) }),
		"read re-created strip": () => ({ success: true, anchors: scriptDisabled(500) }),
	});
	const verdict = await checkLabScriptState(io);
	const expected = ["pasted copy", "force-pasted copy", "strip the undo re-created"].flatMap(subject =>
		CIRCUIT_MACHINES.map(name => `${subject}: ${name}.disabled_by_script=true expected false`));
	assert.deepEqual([...verdict.problems].sort(), [...expected].sort());
	assert.deepEqual(verdict.cleanupProblems, []);
	assert.deepEqual(labels().slice(-2), ["cleanup", "state after"]);
});

test("nothing is written when the world is not the one the check needs", async () => {
	const occupied = world({ "state": () => found({ paste: { entities: 1, owned: 0, tiles: 0, names: "medium-metallic-asteroid" } }) });
	const refused = await checkLabScriptState(occupied.io);
	assert.deepEqual(refused.problems, ["not run: the paste area is not empty: 1 entities (medium-metallic-asteroid), 0 tiles"]);
	assert.deepEqual(refused.cleanupProblems, []);
	assert.deepEqual(occupied.labels(), ["state"]);

	const intruder = world({ "state": () => found({ source: { ...BUILT, entities: COUNT + 1, owned: COUNT + 1, names: "iron-chest,gun-turret" } }) });
	assert.deepEqual((await checkLabScriptState(intruder.io)).problems, [`not run: the strip area holds ${COUNT + 1} entities, ${COUNT + 1} of the player force `
		+ `(iron-chest,gun-turret), not exactly the strip's ${COUNT}; the lab copies everything in the area`]);
	assert.deepEqual(intruder.labels(), ["state"]);

	const undeclared = world({ "read strip": () => ({ success: true, anchors: anchorsFrom(100, { "turret-script": false }) }) });
	const unbuilt = await checkLabScriptState(undeclared.io);
	assert.equal(unbuilt.problems.length, 1);
	assert.match(unbuilt.problems[0], /^not run: the strip does not read as declared \(turret-script\.disabled_by_script=undefined expected true; .*build it first$/);
	assert.deepEqual(undeclared.labels(), ["state", "read strip"]);

	const unreachable = world({ "state": () => new Error("state: Lua observation unavailable") });
	assert.deepEqual((await checkLabScriptState(unreachable.io)).problems, ["not run: state: Lua observation unavailable"]);
	assert.deepEqual(unreachable.labels(), ["state"]);

	const silent = world({}, { ...strip, lifecycle: { ...strip.lifecycle, verify: [] } });
	assert.deepEqual((await checkLabScriptState(silent.io)).problems,
		["not run: the manifest declares no reads for the strip, so nothing would be compared"]);
	assert.deepEqual(silent.labels(), []);

	assert.deepEqual(refusals(strip, found()), []);
	assert.deepEqual(refusals(strip, found({ debug: false })), []);
	assert.match(refusals(strip, found({ debug: false, configured: false }))[0], /debug mode is off and the instance has not received its configuration/);
	assert.deepEqual(refusals(strip, found({ configured: false })), []);
	assert.match(refusals(strip, found({ player: false }))[0], new RegExp(`no player record at index ${LAB_PLAYER}`));
	assert.match(refusals(strip, found({ player: "enemy" }))[0], /on the player force/);
	assert.match(refusals(strip, found({ connected: true }))[0], new RegExp(`player ${LAB_PLAYER} is connected`));
	assert.match(refusals(strip, found({ marker: true }))[0], /earlier run left its marker/);
	assert.match(refusals(strip, found({ legacy: true }))[0], /shared lab state/);
	assert.match(refusals(strip, found({ paused: true }))[0], /tick-paused/);
	assert.match(refusals(strip, found({ surface: "a'b" }))[0], /cannot be passed to the lab/);
	assert.match(refusals(strip, found({ second: { entities: 0, owned: 0, tiles: 3, names: "" } }))[0], /second strip area is not empty: 0 entities \(none\), 3 tiles/);
	assert.match(refusals(strip, found({ source: { ...BUILT, owned: COUNT - 1 } }))[0], new RegExp(`holds ${COUNT} entities, ${COUNT - 1} of the player force`));
	assert.match(refusals(strip, found({ source: EMPTY }))[0], /the strip area holds 0 entities, 0 of the player force \(none\)/);
	assert.match(refusals(strip, found({ source: undefined }))[0], /the strip area holds undefined entities/);
});

test("a setup that refused wrote nothing, so nothing is compared or reported as left behind", async () => {
	const intruded = world({
		"setup": () => new Error("setup: REFUSED: a scratch area is not empty"),
		"cleanup": () => ({ success: true, marker: false, destroyed: 0, tiles: 0 }),
		"state after": () => found({ paste: { entities: 1, owned: 1, tiles: 0, names: "gun-turret" }, player_entities: 441 }),
	});
	const verdict = await checkLabScriptState(intruded.io);
	assert.deepEqual(verdict.problems, ["not completed: setup: REFUSED: a scratch area is not empty"]);
	assert.deepEqual(verdict.cleanupProblems, []);
	assert.deepEqual(intruded.labels(), ["state", "read strip", "setup", "cleanup"]);
});

test("a path the lab did not run is not a pass, and cleanup still runs", async () => {
	const refused = world({ "drive paste": () => lab("refused") });
	const verdict = await checkLabScriptState(refused.io);
	assert.equal(verdict.problems.length, 1);
	assert.match(verdict.problems[0], /^not completed: paste ended refused, not pasted: /);
	assert.equal(verdict.detail, "20 scratch entities and 360 tiles removed");
	assert.ok(!refused.labels().includes("drive force"));
	assert.deepEqual(refused.labels().slice(-2), ["cleanup", "state after"]);

	const raised = world({ "drive force": () => ({ success: true, raised: true, reply: "attempt to index nil" }) });
	assert.deepEqual((await checkLabScriptState(raised.io)).problems, ["not completed: the lab raised on force: attempt to index nil"]);

	const off = world({ "drive copy": () => ({ success: true, raised: false, reply: { ok: false, err: "debug_mode off" } }) });
	assert.deepEqual((await checkLabScriptState(off.io)).problems, ["not completed: the lab refused copy: debug_mode off"]);

	const halfBuilt = world({ "read second strip": () => ({ success: true, anchors: anchorsFrom(200, { "drill-circuit": false }) }) });
	const gate = await checkLabScriptState(halfBuilt.io);
	assert.match(gate.problems[0], /^not completed: the second strip does not read as declared before the lab ran: drill-circuit\./);
	assert.ok(!halfBuilt.labels().includes("drive copy"));
	assert.ok(halfBuilt.labels().includes("cleanup"));

	const stalled = world({ "read pasted copy": () => ({ success: true, tick: 0, anchors: anchorsFrom(300) }) });
	const still = await checkLabScriptState(stalled.io);
	assert.match(still.problems[0], new RegExp(`^not completed: read pasted copy: the game advanced fewer than ${SETTLE_TICKS} ticks in 20000 ms`));
	assert.equal(stalled.labels().filter(label => label === "read pasted copy").length, SETTLE_ATTEMPTS);
	assert.ok(stalled.labels().includes("cleanup"));
});

test("areas that do not hold the strip's entities stop the run before the copy, and a copy of more than the strip is not pasted", async () => {
	const short = world({ "count before copy": () => counted({ paste: { strip: 0, all: 0 }, second: { strip: COUNT - 1, all: COUNT - 1 } }) });
	const early = await checkLabScriptState(short.io);
	assert.deepEqual(early.problems, [`not completed: before the copy the second strip area holds ${COUNT - 1} player-force entities of the strip's kinds, `
		+ `expected ${COUNT} (${COUNT - 1} entities of any kind)`]);
	assert.ok(!short.labels().includes("drive copy"));
	assert.deepEqual(short.labels().slice(-2), ["cleanup", "state after"]);

	const occupied = world({ "count before copy": () => counted({ paste: { strip: 1, all: 1 } }) });
	assert.deepEqual((await checkLabScriptState(occupied.io)).problems,
		["not completed: before the copy the paste area holds 1 player-force entities of the strip's kinds, expected 0 (1 entities of any kind)"]);
	assert.ok(!occupied.labels().includes("drive copy"));

	const passing = world({ "count before copy": () => counted({ source: { strip: COUNT, all: COUNT + 1 }, paste: { strip: 0, all: 1 } }),
		"count after force": () => counted({ second: { strip: COUNT, all: COUNT + 2 } }) });
	assert.deepEqual((await checkLabScriptState(passing.io)).problems, [], "an entity of another kind or force is not counted");
	assert.deepEqual(passing.labels(), ORDER);

	const wide = world({ "drive copy": () => lab("copied", { records: COUNT + 1 }) });
	const stopped = await checkLabScriptState(wide.io);
	assert.deepEqual(stopped.problems, [`not completed: copy: the lab reported records=${COUNT + 1}, expected ${COUNT}; nothing was pasted`]);
	assert.ok(!wide.labels().includes("drive paste"));
	assert.deepEqual(wide.labels().slice(-2), ["cleanup", "state after"]);
});

test("the lab's own counts and the entities in each area must be the strip's, and a missing count is a problem", async () => {
	const missed = world({ "drive undo": () => lab("undone", { removed: COUNT - 1, missed: 1 }),
		"count after undo": () => counted({ second: { strip: COUNT + 1, all: COUNT + 1 } }) });
	const doubled = await checkLabScriptState(missed.io);
	assert.deepEqual(doubled.problems, [`undo: the lab reported removed=${COUNT - 1}, expected ${COUNT}`, "undo: the lab reported missed=1, expected 0",
		`after the undo the second strip area holds ${COUNT + 1} player-force entities of the strip's kinds, expected ${COUNT} (${COUNT + 1} entities of any kind)`]);
	assert.deepEqual(doubled.cleanupProblems, []);
	assert.deepEqual(missed.labels(), ORDER);

	const partial = world({ "drive paste": () => lab("pasted", { created: COUNT - 1, create_failed: 1 }),
		"count after paste": () => counted({ paste: { strip: COUNT - 1, all: COUNT - 1 } }),
		"drive force": () => lab("force_pasted", { blockers_replaced: COUNT - 1, blockers_guarded: 1, records_refused: 1 }),
		"count after force": () => counted({ source: { strip: COUNT - 2, all: COUNT - 2 } }) });
	assert.deepEqual((await checkLabScriptState(partial.io)).problems, [
		`paste: the lab reported created=${COUNT - 1}, expected ${COUNT}`, "paste: the lab reported create_failed=1, expected 0",
		`after the paste the paste area holds ${COUNT - 1} player-force entities of the strip's kinds, expected ${COUNT} (${COUNT - 1} entities of any kind)`,
		`force: the lab reported blockers_replaced=${COUNT - 1}, expected ${COUNT}`, "force: the lab reported blockers_guarded=1, expected 0",
		"force: the lab reported records_refused=1, expected 0",
		`after the force paste the strip area holds ${COUNT - 2} player-force entities of the strip's kinds, expected ${COUNT} (${COUNT - 2} entities of any kind)`]);

	const unreported = world({ "drive undo": () => ({ success: true, raised: false, reply: { ok: true, report: { outcome: "undone" } } }) });
	assert.deepEqual((await checkLabScriptState(unreported.io)).problems, ["removed", "missed", "resurrected", "restore_failures"].map(key =>
		`undo: the lab reported ${key}=undefined, expected ${key === "missed" || key === "restore_failures" ? 0 : COUNT}`));

	assert.deepEqual(reportProblems("copy", REPORT.copied, COUNT), []);
	assert.deepEqual(reportProblems("force", REPORT.force_pasted, COUNT), []);
	assert.deepEqual(reportProblems("undo", { ...REPORT.undone, restore_failures: 2 }, COUNT), ["undo: the lab reported restore_failures=2, expected 0"]);
	assert.deepEqual(reportProblems("paste", undefined, COUNT),
		[`paste: the lab reported created=undefined, expected ${COUNT}`, "paste: the lab reported create_failed=undefined, expected 0"]);
	assert.deepEqual(countProblems("after the undo", counted(), { source: COUNT, paste: COUNT, second: COUNT }), []);
	assert.deepEqual(countProblems("after the undo", { success: true }, { source: COUNT }),
		[`after the undo the strip area holds undefined player-force entities of the strip's kinds, expected ${COUNT} (undefined entities of any kind)`]);
	assert.equal(COUNT, 10, "nine anchors and the card, the number of records the lab reported for the strip on the engine");
});

test("--cleanup removes an interrupted run's leftovers, reports what still stands there and does nothing without the marker", () => {
	const idle = world();
	assert.deepEqual(removeInterruptedRun(idle.io), { problems: [], cleanupProblems: [], detail: "no marker in storage; nothing removed" });
	assert.deepEqual(idle.labels(), ["state"]);

	const left = world({ "state": () => found({ marker: true, paste: BUILT, second: BUILT }) });
	assert.deepEqual(removeInterruptedRun(left.io), { problems: [], cleanupProblems: [],
		detail: "an interrupted run's scratch areas were removed; lab state present, debug mode on" });
	assert.deepEqual(left.labels(), ["state", "cleanup", "state after"]);
	assert.equal(left.calls[1].lua, cleanupLua(strip));

	const stuck = world({ "state": () => found({ marker: true }), "state after": () => found({ marker: true, lab: false, debug: false,
		paste: { entities: 3, owned: 1, tiles: 2, names: "iron-chest,medium-metallic-asteroid" }, second: { entities: 1, owned: 0, tiles: 0, names: "item-on-ground" } }) });
	assert.deepEqual(removeInterruptedRun(stuck.io), {
		problems: ["after cleanup the paste area holds 2 entities of another force (iron-chest,medium-metallic-asteroid)",
			"after cleanup the second strip area holds 1 entities of another force (item-on-ground)"],
		cleanupProblems: ["the marker is still in storage", "the paste area still holds 1 player-force entities (iron-chest,medium-metallic-asteroid) and 2 tiles"],
		detail: "an interrupted run's scratch areas were removed; lab state absent, debug mode off" });
});

test("the verdict needs new entities after the force paste and the undo, the same source entities, and every anchor present", () => {
	const reads = { sourceBefore: { anchors: anchorsFrom(100) }, second: { anchors: anchorsFrom(200) }, pasted: { anchors: anchorsFrom(300) },
		forced: { anchors: anchorsFrom(400) }, undone: { anchors: anchorsFrom(500) }, source: { anchors: anchorsFrom(100) } };
	assert.deepEqual(judge(strip, reads), []);
	const kept = judge(strip, { ...reads, forced: { anchors: anchorsFrom(200) } });
	assert.equal(kept.length, strip.anchors.length);
	assert.ok(kept.every(text => /^force-pasted copy: .* is the entity that stood there before the force paste/.test(text)));
	const notUndone = judge(strip, { ...reads, undone: { anchors: anchorsFrom(400) } });
	assert.equal(notUndone.length, strip.anchors.length);
	assert.ok(notUndone.every(text => /^strip the undo re-created: .* was not re-created/.test(text)));
	assert.equal(judge(strip, { ...reads, undone: { anchors: anchorsFrom(200) } }).length, strip.anchors.length);
	const replaced = judge(strip, { ...reads, source: { anchors: anchorsFrom(600) } });
	assert.equal(replaced.length, strip.anchors.length);
	assert.equal(replaced[0], "source strip after the lab ran: turret-enabled is not the entity that stood there (unit 600, was 100)");
	assert.deepEqual(judge(strip, { ...reads, forced: { anchors: anchorsFrom(400, { "condition-source": false }) } }),
		["force-pasted copy: condition-source is absent"]);
	const lost = judge(strip, { ...reads, source: { anchors: anchorsFrom(100, { "turret-enabled": false }) } });
	assert.equal(lost.length, Object.keys(expectedReads(strip)["turret-enabled"]).length);
	assert.ok(lost.every(text => text.startsWith("source strip after the lab ran: turret-enabled.")));
});

test("what the check built and changed must be gone: that is reported apart from the check and from the rest of the platform", async () => {
	const dirty = world({ "state after": () => found({ second: { entities: 2, owned: 2, tiles: 180, names: "gun-turret,inserter" },
		undo: 9, debug: false, marker: true }) });
	const verdict = await checkLabScriptState(dirty.io);
	assert.deepEqual(verdict.problems, []);
	assert.deepEqual(verdict.cleanupProblems, ["the second strip area still holds 2 player-force entities (gun-turret,inserter) and 180 tiles",
		"the marker is still in storage", "undo was 10 and is 9", "debug was true and is false"]);
	const failed = world({ "cleanup": () => new Error("cleanup: cannot set tiles") });
	assert.deepEqual((await checkLabScriptState(failed.io)).cleanupProblems, ["cleanup did not complete: cleanup: cannot set tiles"]);
	assert.deepEqual(leftovers(found(), found()), []);
	assert.deepEqual(leftovers(found(), found({ lab: false, export_tick: false, redo: 1, player_entities: 441, chunks: 42 })),
		["lab was true and is false", "redo was 0 and is 1", "export_tick was 5 and is false"]);
	assert.deepEqual(leftovers(found(), found({ paste: { entities: 1, owned: 0, tiles: 0, names: "medium-metallic-asteroid" } })), []);

	const drifted = world({ "state after": () => found({ paste: { entities: 1, owned: 0, tiles: 0, names: "medium-metallic-asteroid" },
		player_entities: 441, chunks: 42 }) });
	const elsewhere = await checkLabScriptState(drifted.io);
	assert.deepEqual(elsewhere.cleanupProblems, []);
	assert.deepEqual(elsewhere.problems, ["after cleanup the paste area holds 1 entities of another force (medium-metallic-asteroid)",
		"on the platform player_entities was 440 and is 441 after cleanup", "on the platform chunks was 40 and is 42 after cleanup"]);
	assert.deepEqual(changedElsewhere(found(), found()), []);
});

test("the chunks write the marker first, touch only the scratch areas and undo what setup did", () => {
	const paste = stripArea(PASTE);
	const second = stripArea(SECOND);
	const names = stripEntityNames(strip).map(name => `'${name}'`).join(",");
	assert.ok(paste.left > STRIP.right + 1 && second.left > paste.right + 1, "an area passed to the lab reaches one tile past its right edge");
	assert.deepEqual([paste.top, paste.bottom, second.top, second.bottom], [STRIP.top, STRIP.bottom, STRIP.top, STRIP.bottom]);
	const setup = setupLua(strip);
	const cleanup = cleanupLua(strip);
	const count = countLua(strip);
	for (const lua of [stateLua(strip), setup, cleanup, count, driveLua("paste", paste, "platform-1")]) {
		assert.ok(!lua.includes("\n"), "each chunk is sent as one command line");
		assert.ok(!lua.includes("--"), "a comment would swallow the rest of the line");
	}
	const order = (lua, ...parts) => {
		const at = parts.map(part => lua.indexOf(part));
		assert.ok(at.every(index => index >= 0), `missing one of: ${parts.join(" | ")}`);
		assert.deepEqual(at, [...at].sort((a, b) => a - b), `out of order: ${parts.join(" | ")}`);
	};
	order(setup, "REFUSED: an earlier run left its marker", "REFUSED: a scratch area is not empty", "storage.lab_script_state_check={",
		`labs[${LAB_PLAYER}]=nil`, "if not debug then remote.call('surface_export','configure',{debug_mode=true}) end", "s.set_tiles(tiles,true,false)");
	assert.ok(setup.includes(`for x=${paste.left},${paste.right} do for y=${paste.top},${paste.bottom} do`));
	const sweeps = `sweep(${paste.left},${paste.top},${paste.right},${paste.bottom}) sweep(${second.left},${second.top},${second.right},${second.bottom})`;
	order(cleanup, "if not m then return", sweeps, "s.set_tiles(tiles,true,false)", "if fresh and fresh~=m.state and fresh.copy_box then",
		`storage.selection_lab[${LAB_PLAYER}]=m.state`, "if not m.debug then remote.call('surface_export','configure',{debug_mode=false}) end",
		"storage.lab_script_state_check=nil");
	assert.equal(cleanup.split("sweep(").length - 1, 3);
	for (const lua of [setup, cleanup]) {
		assert.equal(lua.split("set_tiles(").length - 1, 1);
		assert.ok(!lua.includes("s.set_tiles(tiles)"), "tiles are never set with the engine's default of removing what collides");
	}
	assert.deepEqual([...stripEntityNames(strip)].sort(), ["assembling-machine-2", "constant-combinator", "display-panel", "electric-furnace",
		"electric-mining-drill", "gun-turret", "inserter"]);
	assert.ok(cleanup.includes(`force='player',name={${names}}`), "cleanup removes only player-force entities of the strip's prototypes");
	assert.ok(cleanup.includes("name='empty-space'"));
	assert.equal(driveLua("paste", paste, "platform-1").split(`'paste',${LAB_PLAYER},${paste.left},${paste.top},${paste.right + 1},${paste.bottom + 1},'platform-1'`).length - 1, 1);
	assert.ok(driveLua("undo", null, "platform-1").includes(`'undo',${LAB_PLAYER},nil,nil,nil,nil,'platform-1'`));
	for (const member of ["source=census(", "paste=census(", "second=census(", "marker=", "legacy=", "configured=", "connected=", "chunks=",
		"player_entities=", "export_tick=", "debug=", "owned="]) {
		assert.ok(stateLua(strip).includes(member), member);
	}
	assert.ok(stateLua(strip).includes(`source=census(${STRIP.left},${STRIP.top},${STRIP.right},${STRIP.bottom})`));
	for (const [key, area] of [["source", stripArea()], ["paste", paste], ["second", second]]) {
		assert.ok(count.includes(`${key}=count(${area.left},${area.top},${area.right},${area.bottom})`), key);
	}
	assert.ok(count.includes(`strip=#s.find_entities_filtered({area=box,force='player',name={${names}}})`));
	assert.ok(count.includes("all=#s.find_entities_filtered({area=box})"));
	assert.ok(!/set_tiles|destroy|remote\.call|storage\.[a-z_.]+=(?!=)/.test(count + stateLua(strip)), "the count and the state read write nothing");
	assert.ok(/storage\.[a-z_.]+=(?!=)/.test(setup) && /storage\.[a-z_.]+=(?!=)/.test(cleanup), "the pattern above does find a write");
});
