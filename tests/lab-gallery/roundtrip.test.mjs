import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";
import { recordChecks } from "../../tools/shared/verification-run.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import { faultEvidence, galleryEvidence } from "../../tools/tests/testkit/property-evidence.mjs";
import { transferEvidence } from "../../tools/tests/testkit/transfer-evidence.mjs";
import { allRows, coverageOffline } from "../../tools/tests/testkit/coverage.mjs";
import { renderChecklist } from "../../tools/tests/testkit/coverage-text.mjs";
import { galleryVerdict } from "./verdict.mjs";
import { observeRoundTrip } from "./roundtrip.mjs";
import { arrivedState, expectedState, finishedWork, openWork, storedCharge } from "./state-cases.mjs";
import { galleryRoster } from "./roster.mjs";
import { transferScenarios } from "./item-loss.mjs";
import requirements from "./requirements.json" with { type: "json" };

// Test the observer against deliberately damaged readings. Only Gallery can test Factorio.
function measuredSource(file = null, negative = false, change = () => {}) {
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const { fingerprint: f, platformName } = manifest.fixtures.find(r => r.id === "omnibus-adversarial-inventory");
	const chest = structuredClone(requirements.sourceChest);
	chest[0].grid = {
		"0,0": { name: "battery-mk2-equipment", quality: f.battQuality, energy: f.battEnergy },
		"1,0": { name: "energy-shield-mk2-equipment", quality: f.shieldQuality, shield: f.shieldValue, maxShield: f.shieldMax },
	};
	const reply = { success: true, owner: { index: 3, hidden: false, surfaceHidden: false }, engine: loadIndex().application_version, leftLane: false,
		rightLane: true, chest };
	change(reply);
	const hosts = [];
	const cluster = { lua(host) { hosts.push(host); return structuredClone(reply); } };
	const initial = [1, 2].map(host => ({ host, engine: reply.engine, roster: galleryRoster(manifest).hash, platforms: host === 1 ? 4 : 0 }));
	return { reply, hosts, ...observeRoundTrip(cluster, manifest, platformName, () => {}, { initial, evidence: file, negative }) };
}

test("the original world must already contain the disabled setting and all the expected stacks", () => {
	const start = change => measuredSource(null, false, change);
	assert.equal(start().sourceIndex, 3);
	assert.throws(() => start(r => { delete r.owner; }), /platform identity/);
	assert.throws(() => start(r => { r.owner.index = 0; }), /platform identity/);
	assert.throws(() => start(r => { delete r.owner.hidden; }), /visibility/);
	assert.throws(() => start(r => { delete r.owner.surfaceHidden; }), /visibility/);
	assert.throws(() => start(r => { r.engine = "2.1.10"; }), /API pin/);
	assert.throws(() => start(r => { r.leftLane = true; }), /starting value/);
	assert.throws(() => start(r => { delete r.leftLane; }), /unknown LuaEntity/);
	assert.throws(() => start(r => { r.chest.at(-2).slot = 46; }), /starting chest/);
	assert.throws(() => start(r => { r.chest.at(-1).rounds = 7; }), /starting chest/);
	assert.throws(() => start(r => { r.chest.splice(1, 1); }), /starting chest/);
});

test("equal totals cannot hide swapped magazine rounds or a reset inserter setting", () => {
	const board = measuredSource();
	board.confirmSource();
	board.reply.leftLane = true;
	assert.throws(() => board.confirmSource(), /source changed/);
	const swap = measuredSource();
	swap.reply.chest.at(-2).rounds = 3;
	swap.reply.chest.at(-1).rounds = 7;
	assert.throws(() => swap.check("transfer"), /transfer.chest/);
	const reset = measuredSource();
	reset.check("transfer");
	reset.reply.leftLane = true;
	assert.throws(() => reset.check("refusal"), /refusal.leftLane/);
});

test("a missing reading cannot stand in for false and a return cannot stand in for a refusal", () => {
	const run = measuredSource();
	run.check("transfer");
	assert.throws(() => run.check("return"), /stage/);
	run.check("refusal");
	delete run.reply.leftLane;
	assert.throws(() => run.check("return"), /unknown LuaEntity.pickup_from_left_lane/);
	assert.throws(run.complete, /missing world/);
	assert.deepEqual(run.hosts, [1, 2, 2, 1]);
});

function stateSample(engine) {
	const defaults = { send_to_orbit_automatically: false, use_transitional_requests: true,
		saved_request_from_buffers: "unset", saved_set_requests: "unset" };
	return { engine, index: 8, tick: 800000, ms: 100, defaults, vacant: 1, met: true,
		power: { charge: storedCharge, capacity: 5000000, sun: 0, shared: false }, values: {
		...expectedState, last_user: "player", tick_grown: 400000, character_corpse_tick_of_death: 300000,
		loader_belt_stack_size_override: 0, mining_drill_filter_mode: 0, send_to_orbit_automatically: true,
		use_transitional_requests: false, saved_request_from_buffers: true, saved_set_requests: true,
	} };
}

function beaconSample(gone, live) {
	const memory = ["signal-S normal 1", "signal-S normal 1", "signal-S normal 37, wood rare 296", "", "", "", "belt 8 health 75", "iron-gear-wheel 1 true", "switch true"];
	const row = (index, tick, working = 4, work = openWork) => ({ index, tick, working, heat: 46000, sulfur: 169, memory: [...memory], work, degrees: 9300.0000000001, reactor: 640, bonus: 0.251,
		plates: 169, loose: ["concrete 50.35156250 -2.50000000", "wood 29.65234375 9.69531250"], recycled: ["nuclear-reactor 2", "concrete 124", "steel-plate 125", "advanced-circuit 125", "copper-plate 125"], blocked: true, rolled: "rare", fraction: "0xf.bbbbbbbbbbbb8p-4" });
	const proof = { source: 1, destination: 2, index: 9 };
	return { armed: row(9, 800000, 0), before: row(9, 800040),
		refused: { plates: 169, mismatch: "TEST: forced validation failure (rollback safety test)", after: row(9, 800500),
			ownership: { ...proof, transfer: "beacons-refused", from: { success: true, platform: 9, original: true, locked: false }, to: gone } },
		moved: { plates: 169, hub: { late: 0, during: "stone-wall", locked: 900, planet: 0, gone: true }, after: row(live.platform, 9000, 4, finishedWork), ownership: { ...proof, transfer: "beacons-moved", from: gone, to: live } } };
}

function scenarioSamples(gone, live) {
	return transferScenarios(loadGalleryManifest(new URL("../../", import.meta.url))).map(({ id, lifecycle }, i) => {
		// The real run reads this one around its own outbound transfer.
		const trip = id === "script-state-parity";
		const expect = lifecycle.expect ?? "success", index = trip ? 3 : 20 + i;
		const reads = lifecycle.verify.filter(c => c.check === "physical_read" && (c.end ?? "dest") === (expect === "success" ? "dest" : "source"))
			.map(c => ({ name: c.read, verdict: "pass", detail: "actual=" + c.expected }));
		const report = {};
		for (const c of lifecycle.verify.filter(c => c.check === "report_field")) {
			const keys = c.path.split("."), last = keys.pop();
			keys.reduce((r, key) => r[key] ??= {}, report)[last] = c.expected;
		}
		const proof = { id, index, before: reads, after: structuredClone(reads), report,
			spent: (lifecycle.setup ?? []).filter(op => op.op === "arm_hook").map(op => op.name) };
		if (lifecycle.verify.some(c => c.driftTicks)) proof.drift = 360;
		if (lifecycle.verify.some(c => c.check === "census_pass")) proof.census = { ok: true, mismatch_count: 0, entity_count: 504 };
		if (expect === "census-abort") return { ...proof, contacted: false, report: { ...report, mismatch_count: 1 },
			refusal: { stage: "export", index, present: true, locked: false } };
		return { ...proof, ownership: { transfer: trip ? "a" : "scenario-" + i, index, source: 1, destination: 2, ...(expect === "success" ? { from: gone, to: live }
			: { from: { success: true, platform: index, original: true, locked: false }, to: gone }) } };
	});
}

function control(file) {
	const world = measuredSource(file);
	const gone = { success: true, original: false, platform: -1, live: -1, held: false };
	world.recordItemLoss({
		id: "gate-item-loss", before: { index: 7, count: 100 }, after: { index: 7, count: 100 },
		ownership: { transfer: "loss", index: 7, source: 1, destination: 2, to: gone,
			from: { success: true, platform: 7, original: true, locked: false } },
		result: { validation_success: false, validation_result: {
			measurementAvailable: true, failedStage: "items", injectedItemLoss: { name: "iron-plate", removed: 5 },
			totalItemLoss: 5, itemLossByType: { "iron-plate": { expected: 100, actual: 95, loss: 5 } },
		} },
	});
	const live = { success: true, platform: 4, live: 4, receiptMatches: true, held: false };
	for (const proof of scenarioSamples(gone, live)) world.recordScenario(proof);
	const sample = stateSample(world.reply.engine);
	world.recordState({ writes: { failed: 0, declined: 0 }, armed: sample, before: sample, after: { ...sample, values: arrivedState(sample.values), index: 4, power: { charge: storedCharge + 5500, capacity: 5000000, sun: 1, shared: true } },
		power: { released: sample.tick - 2, tick: sample.tick + 4, charge: storedCharge + 16500 },
		residents: { before: { list: "1 wood 8765", requests: false, signals: false }, after: { list: "1 wood 8765", requests: true, signals: true } },
		destination: { user: "player", tick: 690000 }, transferMs: 1234, beacons: beaconSample(gone, live),
		ownership: { source: 1, destination: 2, transfer: "specimen", index: 8, from: gone, to: live } });
	world.reply.owner = { ...world.reply.owner, index: 4 };
	world.check("transfer", { transfer: "a", index: 3, source: 1, destination: 2, from: gone, to: live });
	world.check("refusal", { transfer: "b", index: 4, source: 2, destination: 1, from: { ...live, original: true, locked: false }, to: gone });
	world.check("return", { transfer: "c", index: 4, source: 2, destination: 1, from: gone, to: live });
	world.complete();
	assert.deepEqual(world.hosts, [1, 2, 2, 1]);
}

const lockedPlaces = () => [{ name: "nauvis", unlocked: true, planet: true }, { name: "solar-system-edge", unlocked: false, planet: false }];

function fault(file) {
	const world = measuredSource(file, true);
	const ownership = { transfer: "refused", index: 3, source: 1, destination: 2,
		from: { success: true, platform: 3, original: true, locked: false },
		to: { success: true, platform: -1, live: -1, held: false } };
	const attempt = (mode, mismatch) => ({
		mode, stage: "entities", available: mode !== "missing", mismatch, count: 1, sourceCount: 0,
		ownership: { ...ownership, transfer: mode }, original: world.reply,
	});
	const sample = stateSample(world.reply.engine);
	const refusal = (field, id, x, before, peer) => ({
		field, original: { ...sample, tick: sample.tick + id }, sourceCount: 0,
		fault: { id, x, before, after: 0, count: 1, peer, peerPlan: peer.length },
		ownership: { ...ownership, index: 8, transfer: field, from: { ...ownership.from, platform: 8 } },
		stage: "entities", available: true,
		mismatch: `planned assembling-machine-3 at (${x}, 7.5) differs in its number of requested items: original ${before.length}, copy 0`,
	});
	const modulesA = [{ name: "speed-module", quality: "normal", count: 1 },
		{ name: "efficiency-module", quality: "uncommon", count: 1 }];
	const modulesB = [{ name: "productivity-module", quality: "rare", count: 2 }];
	const lost = (transfer, later, before, after, mismatch, stage = "entities") => ({ original: { ...sample, tick: sample.tick + later }, stage,
		available: true, fault: { count: 1, before, after, left: 0 }, mismatch,
		ownership: { ...ownership, index: 8, transfer, from: { ...ownership.from, platform: 8 } } });
	world.recordState({ armed: sample, before: sample, destination: { user: "player", tick: 690000 },
		sourceRefusal: { unit: 25, source: 1, index: 8, stage: "export", present: true, locked: false,
			reason: "The name tag of turbo-loader at (9.5, 2.0) was not saved as it is on the original. Send the ship again.", after: { n: 1, unit: 25 } },
		residents: { before: { list: "1 wood 8765", requests: false, signals: false }, after: { list: "1 wood 8765", requests: false, signals: false } },
		placeRefusal: { original: { ...sample, tick: sample.tick + 25 }, count: 1,
			reason: "The place 'solar-system-edge' is not unlocked on the destination server. Choose another place to arrive at.",
			places: { before: lockedPlaces(), after: lockedPlaces() },
			ownership: { ...ownership, index: 8, transfer: "place", from: { ...ownership.from, platform: 8 } } },
		requestRefusal: lost("request", 5, 7, 8, "space-platform-hub at (0.0, 0.0) differs in its section 3 slot 1 minimum: original 7, copy 8"),
		signalRefusal: lost("signal", 5, 42, 43, "constant-combinator at (20.5, 12.5) differs in its section 1 slot 1 minimum: original 42, copy 43"),
		energyRefusal: { original: { ...sample, tick: sample.tick + 6 }, stage: "entities", available: true,
			fault: { count: 1, before: storedCharge, after: storedCharge - 1, left: 0 },
			ownership: { ...ownership, index: 8, transfer: "energy", from: { ...ownership.from, platform: 8 } },
			mismatch: "accumulator at (30.0, 10.0) differs in its stored energy: original 1234567.890625, copy 1234566.890625" },
		nameRefusal: { original: { ...sample, tick: sample.tick + 7 }, stage: "entities", available: true,
			fault: { count: 1, before: "Gallery lab", after: "Someone else", left: 0 },
			ownership: { ...ownership, index: 8, transfer: "name", from: { ...ownership.from, platform: 8 } },
			mismatch: "lab at (33.5, 14.5) differs in its name: original Gallery lab, copy Someone else" },
		platformRefusal: lost("platform", 8, "gallery-preservation", "gallery-preservation #7",
			"space-platform-hub at (0.0, 0.0) differs in its platform name: original gallery-preservation, copy gallery-preservation #7"),
		combinatorRefusal: lost("combinator", 9, -7, -6,
			"arithmetic-combinator at (16.5, 12.0) differs in its circuit setting arithmetic_conditions: original {second_constant=-7}, copy {second_constant=-6}"),
		filterRefusal: lost("filter", 10, "rare", "normal",
			"turbo-loader at (9.5, 2.0) differs in its filters: original {2={quality=rare}}, copy {2={quality=normal}}"),
		armRefusal: lost("arm", 10, "rare", "normal", "bulk-inserter at (12.5, 2.5) differs in its filters: original {3={quality=rare}}, copy {3={quality=normal}}"),
		handRefusal: lost("hand", 10, 7, 10, "bulk-inserter at (12.5, 2.5) differs in its held item (ammo): original 7, copy 10"),
		recipeRefusal: lost("recipe", 10, "electronic-circuit", "iron-gear-wheel",
			"planned assembling-machine-3 at (8.5, -4.5) differs in its recipe: original electronic-circuit, copy iron-gear-wheel"),
		wireRefusal: lost("wire", 10, 1, 0, "decider-combinator at (18.5, 12.0) differs in its wires: original red wire to express-loader at (27.5, 23.0), copy none"),
		damageRefusal: lost("damage", 10, 175, 350, "stone-wall at (24.5, 1.5) differs in its health: original 175, copy 350"),
		fuelRefusal: lost("fuel", 10, 1234567.890625, 1234566.890625,
			"burner-inserter at (16.5, 14.5) differs in its remaining fuel: original 1234567.890625, copy 1234566.890625"),
		upgradeRefusal: lost("upgrade", 10, true, false,
			"burner-inserter at (20.5, 14.5) differs in its upgrade order: original fast-inserter/rare, copy none"),
		removalRefusal: lost("removal", 10, true, false,
			"stone-wall at (25.5, -8.5) differs in its removal order: original yes, copy no"),
		packRefusal: lost("pack", 10, 0.375, 0,
			"lab at (33.5, 14.5) differs in its started science packs: original logistic-science-pack/rare:0.375, copy none"),
		floorRefusal: lost("floor", 10, 1, 0,
			"space-platform-hub at (0.0, 0.0) differs in its floor damage: original 34,-9:12.5, copy none"),
		pavedRefusal: lost("paved", 10, "space-platform-foundation", "empty-space",
			"space-platform-hub at (0.0, 0.0) differs in its floor weight: original 300000, copy 299800"),
		movedRefusal: lost("moved", 10, 28.5, 28.50390625, "iron-plate at (28.5, -8.5) stands at 28.503906, -8.5 on the copy instead of 28.5, -8.5"),
		buriedRefusal: lost("buried", 10, "concrete", "empty-space",
			"Tile mismatches: under space-platform-foundation at 34,24: expected concrete, got empty-space", "tiles"),
		craftRefusal: lost("craft", 10, 1, 0.5, "assembling-machine-3 at (29.5, 17.5) differs in its craft progress: original 1, copy 0.5"),
		bonusRefusal: lost("bonus", 10, 0.25, 0, "assembling-machine-3 at (29.5, 17.5) differs in its productivity bonus: original 0.25, copy 0"),
		heatRefusal: lost("heat", 10, 612.34375, 611.34375, "heat-pipe at (15.5, -8.5) differs in its temperature: original 612.34375, copy 611.34375"),
		stopRefusal: lost("stop", 10, 1, 2, "The flight schedule of the copy differs in its current stop: original 1, copy 2"),
		stopsRefusal: lost("stops", 10, 2, 1, "The flight schedule of the copy differs in its list of stops. The server log shows both."),
		refusals: [refusal("ghost_a_requests", 11, 9.5, modulesA, modulesB),
			refusal("ghost_b_requests", 12, 14.5, modulesB, modulesA)] });
	world.check("refusal", ownership, {
		mode: "left", stage: "entities", available: true,
		attempts: [
			attempt("right", "burner-inserter at (2.5, 0.5) differs in its pickup from the right lane: original yes, copy no"),
			{ ...attempt("swap", "steel-chest at (4.5, 0.5) differs in its magazine in slot 47 (rounds): original 7, copy 3"), rounds: [3, 7] },
			attempt("missing", "The magazines of steel-chest at (4.5, 0.5) could not be read. The server log gives the reason."),
		],
		recovery: { overflow: true, readRefused: true, recoveryRounds: 3 },
		sourceCount: 0, count: 1, mismatch: "burner-inserter at (2.5, 0.5) differs in its pickup from the left lane: original no, copy yes",
	});
	world.complete();
}

test("Gallery requires the complete physical round trip even when the runner returns success", async t => {
	const root = mkdtempSync(join(tmpdir(), "gallery-record-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "sample.json");
	control(file);
	const source = { head: "revision", sourceSha256: "checkout" };
	const run = async (alter, pattern, verdict) => {
		const dir = mkdtempSync(join(root, "verify-"));
		const data = JSON.parse(readFileSync(file));
		const result = recordChecks(dir, ["gallery"], { gallery() {
			if (!alter) return;
			alter(data);
			writeFileSync(join(dir, "properties.json"), JSON.stringify(data));
		} }, source, () => source);
		if (pattern) await assert.rejects(result, pattern);
		else await result;
		const record = JSON.parse(readFileSync(join(dir, "verification.json")));
		assert.equal(record.status, pattern ? "failed" : "passed");
		assert.equal(record.checks[0].evidence.verification, verdict);
	};
	await run(() => {}, null, "passed");
	await run(null, /Missing/, "unknown");
	await run(d => d.observations.pop(), /Incomplete/, "unknown");
	await run(d => { delete d.initial; }, /starting worlds/, "unknown");
	// #258. The ghost can arrive with an empty request list while the chest proxy remains intact.
	await run(d => { d.state.after.values.ghost_a_requests = ["assembling-machine-3", 0, ""]; },
		/ghost_a_requests changed from/, "failed");
	await run(d => { d.state.after.values.ghost_b_requests[2] = "productivity-module/normalx2"; },
		/ghost_b_requests changed from/, "failed");
	await run(d => { delete d.state.after.values.ghost_a_requests[2]; }, /Missing ghost_a_requests/, "unknown");
	await run(d => { d.state.after.values.proxy_requests[0] = false; }, /proxy_requests changed from/, "failed");
	// Hand-set hub requests lost their source and minimum delivery on a transfer that passed.
	await run(d => { d.state.after.values.hub_requests = d.state.after.values.hub_requests.replace("all 50", "default default"); },
		/hub_requests changed from/, "failed");
	// A lab and a radar each arrived with a new random name.
	await run(d => { d.state.after.values.backer_name[1] = "Hellberg"; }, /backer_name changed from/, "failed");
	await run(d => { d.state.after.values.backer_name.pop(); }, /state cases/, "unknown");
	await run(d => { d.state.after.values.platform_name += " #1"; }, /platform_name changed from/, "failed");
	await run(d => { d.state.after.values.combinator_settings[0][5] = 7; }, /combinator_settings changed from/, "failed");
	// An inserter with no fuel arrived with free wood, and a generator without its heat.
	await run(d => { d.state.after.values.burner_fuel[1][0] = "wood normal"; }, /burner_fuel changed from/, "failed");
	await run(d => { d.state.after.values.burner_fuel[2][2] = 0; }, /burner_fuel changed from/, "failed");
	// Written before the modules are in, or while the beacon runs, heat is cut to a lower limit.
	await run(d => { d.state.after.values.burner_fuel[3][2] = 8888.88888888889; }, /burner_fuel changed from/, "failed");
	await run(d => { delete d.state.after.values.burner_fuel; }, /state cases/, "unknown");
	await run(d => { d.state.beacons.refused.after.heat = 8889; }, /burner_fuel changed from 46000 to 8889 on the original after a refusal/, "failed");
	await run(d => { d.state.beacons.moved.after.heat = 8889; }, /burner_fuel changed from 46000 to 8889 on arrival/, "failed");
	// Read one machine per tick, the heat that flowed meanwhile was saved twice.
	await run(d => { d.state.beacons.moved.after.degrees = 9520; }, /temperature changed from 9300 to 9520 on arrival/, "failed");
	await run(d => { d.state.beacons.refused.after.degrees = 9299; }, /temperature changed from 9300 to 9299 on the original after a refusal/, "failed");
	// It started its next craft with nothing collected.
	await run(d => { d.state.beacons.moved.after.bonus = 0.004; }, /bonus_progress changed from 0.25 to 0.004 on arrival/, "failed");
	await run(d => { delete d.state.beacons.moved.after.bonus; }, /state cases/, "unknown");
	await run(d => { d.state.beacons.moved.after.reactor = 900; }, /state cases/, "unknown");
	// The plates of the craft had no room in the full input. A new recycler took one stack of each product.
	await run(d => { d.state.beacons.moved.after.plates = 164; }, /full_furnace changed from 169 to 164 on arrival/, "failed");
	await run(d => { d.state.beacons.moved.after.recycled[1] = "concrete 100"; }, /recycler_output changed from .* on arrival/, "failed");
	await run(d => { delete d.state.beacons.moved.after.plates; }, /state cases/, "unknown");
	// The copy's recycler rolled again.
	await run(d => { d.state.beacons.moved.after.rolled = "normal"; }, /result_quality changed from "rare" to "normal" on arrival/, "failed");
	await run(d => { delete d.state.beacons.moved.after.rolled; }, /state cases/, "unknown");
	// The game's JSON changed the last digit.
	await run(d => { d.state.beacons.moved.after.fraction = "0xf.bbbbbbbbbbba8p-4"; }, /bonus_progress changed from .* on arrival/, "failed");
	await run(d => { delete d.state.beacons.moved.after.fraction; }, /state cases/, "unknown");
	// Two decimals moved an item on the floor by 1/256 of a tile.
	await run(d => { d.state.beacons.moved.after.loose = ["concrete 50.35156250 -2.50000000", "wood 29.64843750 9.69531250"]; }, /ground_items changed from .* on arrival/, "failed");
	await run(d => { delete d.state.beacons.moved.after.loose; }, /state cases/, "unknown");
	await run(d => { d.state.beacons.before.recycled[1] = "concrete 100"; }, /state cases/, "unknown");
	await run(d => { d.state.beacons.moved.after.sulfur = 114; }, /beacon_ingredients changed from 169 to 114 on arrival/, "failed");
	await run(d => { d.state.beacons.moved.after.memory[2] = ""; }, /circuit_memory changed from .* on arrival/, "failed");
	await run(d => { d.state.beacons.refused.after.memory[3] = "signal-S normal 1"; }, /circuit_memory changed from .* on the original after a refusal/, "failed");
	// The hub kept building while the ship was read, and sent cargo down that also left with the ship.
	await run(d => { d.state.beacons.moved.after.work[0] = "no machine"; }, /hub_work changed from .* on arrival/, "failed");
	await run(d => { d.state.beacons.refused.after.work[4] = "tungsten 0"; }, /hub_work changed from .* on the original after a refusal/, "failed");
	await run(d => { d.state.beacons.moved.hub.planet = 100; }, /hub_delivery changed from 0 to 100/, "failed");
	await run(d => { d.state.beacons.moved.hub.locked = 400; }, /state cases/, "unknown");
	await run(d => { delete d.state.beacons.moved.hub; }, /state cases/, "unknown");
	await run(d => { delete d.state.beacons.moved.after.memory; }, /Missing circuit memory/, "unknown");
	await run(d => { delete d.state.beacons; }, /beacon cases/, "unknown");
	await run(d => { d.state.beacons.before.working = 3; }, /state cases/, "unknown");
	await run(d => { delete d.state.beacons.refused.after.heat; d.state.beacons.refused.after.index = 0; }, /beacon transfer/, "unknown");
	await run(d => { d.state.beacons.moved.ownership.transfer = "beacons-refused"; }, /Reused transfer/, "unknown");
	await run(d => { d.state.before.vacant = 0; }, /state cases/, "unknown");
	// A refused transfer must still show damage to the destination's own list.
	for (const [list, reason, verification] of [["1 wood 4321", /shared_list changed from/, "failed"],
		["1 wood 8765", /missing specimen transfer/, "unknown"], [undefined, /Missing destination list/, "unknown"]]) {
		await run(d => {
			d.measurements.length = 1;
			d.observations = d.observations.filter(r => r.stage === "source");
			for (const key of ["after", "ownership", "writes", "power", "transferMs"]) delete d.state[key];
			d.state.residents.after.list = list;
		}, reason, verification);
	}
	await run(d => { delete d.state.residents.after; }, /Missing destination list/, "unknown");
	await run(d => { d.state.residents.after.list = "1 wood 4321"; }, /shared_list changed from/, "failed");
	// The arrival charged while it was held, and could as well have drained.
	for (const gained of [5500, -5500, 1]) {
		await run(d => { d.state.after.power.charge += gained; d.state.power.charge += gained; }, /stored_energy changed from/, "failed");
	}
	for (const damage of [d => { d.state.before.power.sun = 1; }, d => { d.state.before.power.shared = true; },
		d => { delete d.state.power; }, d => { d.state.power.tick = d.state.after.tick; }, d => { delete d.state.power.released; },
		d => { d.state.power.charge = d.state.after.power.charge; }, d => { d.state.power.charge = 5000000; }]) {
		await run(damage, /state cases/, "unknown");
	}
	for (const damage of [d => { delete d.state; }, d => { delete d.state.armed.defaults.saved_set_requests; },
		d => { d.state.before.values.loader_filter_mode.pop(); }, d => { d.state.after.values.book.pop(); },
		d => { d.state.after.values.direction = 0; }, d => { delete d.state.after.values.mining_drill_filter_mode; },
		d => { d.state.after.values.last_user = null; }
	]) await run(damage, /state cases/, "unknown");
	for (const damage of [d => { d.state.after.values.proxy_target_entity[0] = false; },
		d => { d.state.after.values.direction = false; }, d => { d.state.after.values.tick_grown = 99999; },
		d => { d.state.after.values.page_count++; }, d => { d.state.after.values.book_label = "reset"; },
		d => { d.state.after.values.entity_logistics_enabled = true; }
	]) await run(damage, /changed from/, "failed");
	await run(d => {
		d.measurements.length = 1;
		d.observations = d.observations.filter(r => r.stage === "source");
		delete d.itemLoss;
		d.state.after.values.storage_filter[1] = "normal";
	}, /storage_filter changed from/, "failed");
	for (const damage of [d => { delete d.itemLoss; }, d => { d.itemLoss.after.count = 95; },
		d => { d.itemLoss.result.validation_result.injectedItemLoss.removed = 0; },
		d => { d.itemLoss.result.validation_result.failedStage = "entities"; },
		d => { delete d.itemLoss.result.validation_result.measurementAvailable; },
		d => { d.itemLoss.ownership.transfer = "a"; }, d => { d.itemLoss.ownership.to.live = 4; },
		d => { d.itemLoss.ownership.from.locked = true; }]) await run(damage, /gate-item-loss/, "unknown");
	const scenario = (d, id) => d.scenarios.find(p => p.id === id);
	const fish = "omnibus-spoilage-midspoil", fluid = "gate-fluid-loss", census = "census-omission-abort";
	for (const damage of [d => { delete d.scenarios; }, d => { d.scenarios.pop(); }, d => { d.scenarios.push(d.scenarios[0]); },
		d => { scenario(d, fish).error = "no reading"; }, d => { scenario(d, fish).after.pop(); }, d => { delete scenario(d, fish).drift; },
		d => { scenario(d, fish).before[0].verdict = "fail"; }, d => { scenario(d, fluid).spent = []; },
		d => { delete scenario(d, fluid).report.validation_result.failedStage; }, d => { scenario(d, fluid).ownership.from.locked = true; },
		d => { scenario(d, fluid).ownership.transfer = "a"; }, d => { scenario(d, "script-state-parity").ownership.transfer = "own"; },
		d => { const p = scenario(d, "script-state-parity"); p.index = p.ownership.index = 9; }, d => { scenario(d, census).contacted = true; },
		d => { scenario(d, census).refusal.locked = true; }, d => { delete scenario(d, "transfer-workhorse").census; },
	]) await run(damage, /transfer scenarios/, "unknown");
	for (const damage of [d => { scenario(d, fish).after[0].verdict = "fail"; }, d => { scenario(d, fish).drift = 601; },
		d => { scenario(d, fish).drift = -1; }, d => { scenario(d, fluid).report.validation_result.failedStage = "items"; },
	]) await run(damage, /After transfer|Aged|expected "fluids"/, "failed");
	await run(d => { d.initial[1].platforms = 1; }, /starting worlds/, "unknown");
	await run(d => { d.initial[1].engine = "2.1.10"; }, /starting worlds/, "unknown");
	await run(d => { d.observations[2].engine = "old"; }, /incompatible/, "unknown");
	await run(d => { d.observations[2].value = true; }, /Changed/, "failed");
	await run(d => { d.measurements[3].chest.at(-2).rounds = 3; }, /Chest changed/, "failed");
	await run(d => { d.measurements[1].chest[4].durability = 300; }, /Chest changed/, "failed");
	await run(d => { d.measurements[1].chest[2].pages[0].layout[0].name = "inserter"; }, /Chest changed/, "failed");
	await run(d => { for (const row of d.measurements) row.chest.splice(1, 1); }, /Incomplete chest/, "unknown");
	for (const field of ["slot", "quality", "count"]) {
		await run(d => { for (const row of d.measurements) delete row.chest[0][field]; }, /Incomplete chest/, "unknown");
	}
	await run(d => { d.measurements[2].owner.hidden = true; }, /visibility/, "failed");
	await run(d => { d.measurements[2].ownership.from.original = false; }, /ownership/, "unknown");
	await run(d => { delete d.measurements[2].ownership; }, /ownership/, "unknown");
	await run(d => { d.measurements[2].ownership.from.locked = true; }, /ownership/, "unknown");
	await run(d => { d.measurements[3].ownership.to.live = -1; }, /ownership/, "unknown");
});

test("a negative run requires an executed fault, the specific mismatch and intact source ownership", t => {
	const dir = mkdtempSync(join(tmpdir(), "gallery-negative-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "properties.json");
	fault(file);
	const data = JSON.parse(readFileSync(file));
	const pin = loadIndex().application_version;
	assert.equal(galleryVerdict(data, pin, true).verification, "passed");
	assert.equal(galleryVerdict(data, pin).verification, "unknown");
	for (const corrupt of [d => { d.fault.count = 0; }, d => { d.fault.count = 2; },
		d => { delete d.state.sourceRefusal; }, d => { d.state.sourceRefusal.after.unit++; },
		d => { d.state.sourceRefusal.locked = true; }, d => { d.state.sourceRefusal.reason = "unrelated"; },
		d => { delete d.state.residents; }, d => { d.state.residents.after.list = "1 wood 4321"; },
		d => { d.state.residents.after.requests = true; }, d => { d.state.residents.after.signals = true; },
		d => { delete d.state.placeRefusal; }, d => { d.state.placeRefusal.count = 0; },
		d => { d.state.placeRefusal.reason = "Startup recovery is not ready"; }, d => { d.state.placeRefusal.ownership.from.locked = true; },
		d => { d.state.placeRefusal.ownership.to.platform = 5; }, d => { delete d.state.placeRefusal.places.after; },
		d => { d.state.placeRefusal.places.after[1].unlocked = true; },
		d => { for (const list of Object.values(d.state.placeRefusal.places)) list[1].unlocked = true; },
		d => { d.state.placeRefusal.places = { before: [], after: [] }; },
		d => { d.state.requestRefusal.original.values.hub_requests = ""; },
		d => { d.state.requestRefusal.ownership.transfer = d.state.refusals[0].ownership.transfer; },
		d => { delete d.state.energyRefusal; }, d => { d.state.energyRefusal.fault.count = 0; },
		d => { d.state.energyRefusal.fault.before++; }, d => { d.state.energyRefusal.mismatch = "other refusal"; },
		d => { d.state.energyRefusal.original.power.charge--; }, d => { d.state.energyRefusal.ownership.from.locked = true; },
		d => { delete d.state.nameRefusal; }, d => { d.state.nameRefusal.fault.count = 0; },
		d => { d.state.nameRefusal.fault.before = "Hellberg"; }, d => { d.state.nameRefusal.mismatch = "other refusal"; },
		d => { d.state.nameRefusal.original.values.backer_name[0] = "Someone else"; },
		d => { d.state.nameRefusal.ownership.transfer = d.state.energyRefusal.ownership.transfer; },
		...["requestRefusal", "signalRefusal", "platformRefusal", "combinatorRefusal", "filterRefusal", "armRefusal", "handRefusal", "recipeRefusal", "wireRefusal", "damageRefusal", "fuelRefusal",
			"upgradeRefusal", "removalRefusal", "packRefusal", "floorRefusal"].flatMap(field => [
			d => { delete d.state[field]; }, d => { d.state[field].fault.count = 0; }, d => { d.state[field].fault.left = 1; },
			d => { d.state[field].fault.after = d.state[field].fault.before; }, d => { d.state[field].mismatch = "other refusal"; },
			d => { d.state[field].ownership.from.locked = true; },
		]),
		d => { d.state.refusals.pop(); }, d => { d.state.refusals[1].fault.count = 0; },
		d => { d.state.refusals[1].ownership.transfer = d.state.refusals[0].ownership.transfer; },
		d => { d.state.refusals[1].mismatch = "other refusal"; },
		d => { d.state.refusals[1].original = d.state.refusals[0].original; },
		d => { d.state.refusals[0].fault.peer = []; },
		d => { d.state.refusals[0].fault.before[0].count++; },
		d => { d.state.refusals[1].fault.peer[0].quality = "rare"; },
		d => { d.state.refusals[0].original.values.ghost_a_requests[2] = ""; },
		d => { delete d.state.refusals[1].original.values.ghost_b_requests; },
		d => { d.state.refusals[0].ownership.from.locked = true; },
		d => { d.state.refusals[1].ownership.to.platform = 17; },
		d => { d.fault.attempts.pop(); }, d => { d.fault.attempts[0].count = 0; },
		d => { d.fault.attempts[1].rounds.reverse(); }, d => { d.fault.attempts[2].available = true; },
		d => { d.fault.attempts[0].ownership.from.locked = true; }, d => { delete d.fault.attempts[1].original.chest; },
		d => { delete d.fault.recovery; }, d => { d.fault.recovery.recoveryRounds = 10; },
		d => { delete d.fault.sourceCount; }, d => { d.fault.sourceCount = 1; },
		d => { d.fault.mismatch = "forced refusal"; }, d => { d.measurements[1].ownership.to.platform = 7; },
		d => { d.measurements[1].ownership.to.live = 7; }, d => { d.observations[2].value = true; }]) {
		const bad = structuredClone(data);
		corrupt(bad);
		assert.notEqual(galleryVerdict(bad, pin, true).verification, "passed");
	}
});

test("the handoff rechecks both controls and never inherits an older fault pass after a failure", async t => {
	const root = mkdtempSync(join(tmpdir(), "fault-proof-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = mkdtempSync(join(root, "verify-"));
	const source = { head: "revision", sourceSha256: "checkout" };
	const check = () => faultEvidence(root, source, loadIndex().application_version);
	const file = join(dir, "negative", "properties.json");
	await recordChecks(dir, ["gallery", "negative"], {
		gallery: () => control(join(dir, "properties.json")),
		negative() { mkdirSync(join(dir, "negative")); fault(file); },
	}, source, () => source);
	assert.equal(check().verification, "passed");
	const saved = readFileSync(file);
	writeFileSync(file, "{}");
	assert.equal(check().verification, "unknown");
	rmSync(file);
	assert.equal(check().verification, "unknown");
	writeFileSync(file, saved);
	const next = mkdtempSync(join(root, "verify-"));
	await assert.rejects(recordChecks(next, ["gallery", "negative"], {
		gallery: () => control(join(next, "properties.json")), negative() { throw new Error("bad restoration"); },
	}, source, () => source), /bad restoration/);
	const short = mkdtempSync(join(root, "verify-"));
	await recordChecks(short, ["lint"], { lint() {} }, source, () => source);
	assert.equal(check().verification, "unknown");
});

test("a refusal beside a failing control proves nothing", async t => {
	const root = mkdtempSync(join(tmpdir(), "fault-alone-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = mkdtempSync(join(root, "verify-"));
	const source = { head: "revision", sourceSha256: "checkout" };
	const refused = Promise.withResolvers();
	await assert.rejects(recordChecks(dir, ["gallery", "negative"], {
		async gallery() { await refused.promise; throw new Error("lost cargo"); },
		negative() {
			mkdirSync(join(dir, "negative"));
			fault(join(dir, "negative", "properties.json"));
			refused.resolve();
		},
	}, source, () => source, false, [["gallery"], ["negative"]]), /lost cargo/);
	const run = JSON.parse(readFileSync(join(dir, "verification.json")));
	assert.deepEqual([run.status, ...run.checks.map(c => c.status)], ["failed", "failed", "passed"]);
	assert.equal(faultEvidence(root, source, loadIndex().application_version).verification, "unknown");
});

test("the dashboard distinguishes measured ownership and refusal from edits to copies of the readings", async t => {
	const artifacts = mkdtempSync(join(tmpdir(), "transfer-dashboard-"));
	t.after(() => rmSync(artifacts, { recursive: true, force: true }));
	const dir = mkdtempSync(join(artifacts, "verify-"));
	const file = join(dir, "properties.json"), broken = join(dir, "negative", "properties.json");
	const current = { head: "revision", sourceSha256: "checkout" };
	const pin = loadIndex().application_version;
	const read = () => galleryEvidence(pin, { artifacts, current });
	await recordChecks(dir, ["gallery", "negative"], {
		gallery() { control(file); },
		negative() { mkdirSync(join(dir, "negative")); fault(broken); },
	}, current, () => current);
	const saved = read();
	const report = gallery => coverageOffline({ gallery });
	const currentReport = report(saved);
	const ghostProtection = result => result.preservation.find(row => row.property === "LuaEntity.item_requests / refusal");
	assert.equal(ghostProtection(currentReport).verification, "passed");
	const hubRequests = result => allRows(result).find(r => r.class === "LuaLogisticSection" && r.attribute === "filters").verification;
	assert.equal(hubRequests(currentReport), "passed");
	assert.equal(hubRequests(report({ properties: [], control: saved.control })), "unknown", "an arrival alone does not prove a refusal");
	const lostRequest = structuredClone(saved.control.data);
	lostRequest.state.after.values.hub_automatic_requests = "";
	assert.equal(hubRequests(report({ properties: [], control: galleryVerdict(lostRequest, pin), fault: saved.fault })), "failed");
	const energy = result => allRows(result).find(r => r.class === "LuaEntity" && r.attribute === "energy").verification;
	assert.equal(energy(currentReport), "passed");
	assert.equal(energy(report({ properties: [], control: saved.control })), "unknown", "an arrival alone does not prove a refusal");
	const charged = structuredClone(saved.control.data);
	charged.state.after.power.charge += 5500; charged.state.power.charge += 5500;
	assert.equal(energy(report({ properties: [], control: galleryVerdict(charged, pin), fault: saved.fault })), "failed");
	const tag = allRows(currentReport).find(r => r.attribute === "name_tag");
	assert.equal(tag.verification, "unknown", "the control had no occupied destination");
	assert.equal(tag.claims.find(c => c.behavior.includes("empty destination")).verification, "passed");
	assert.equal(tag.claims.find(c => c.behavior.includes("Occupied")).verification, "unknown");
	for (const r of allRows(currentReport).filter(r => r.contract && r !== tag)) {
		assert.equal(r.verification, "passed", r.attribute);
	}
	assert.match(renderChecklist(currentReport), /Gallery \| gate-item-loss .*\| passed \|/);
	assert.equal(renderChecklist(JSON.parse(JSON.stringify(currentReport))), renderChecklist(currentReport));
	assert.match(renderChecklist(currentReport), /loader_belt_stack_size_override .*0 candidate prototypes, transfer unknown/);
	const bookRun = structuredClone(saved.control.data);
	bookRun.state.after.values.book_label = "reset";
	const bookResult = () => report({ properties: [], control: galleryVerdict(bookRun, pin) }).preservation
		.find(row => row.property === "LuaItemStack.export_stack").verification;
	assert.equal(bookResult(), "failed");
	delete bookRun.state.after.values.book_label;
	assert.equal(bookResult(), "unknown");
	const ghosts = structuredClone(saved.control.data);
	const requests = () => report({ properties: [], control: { data: ghosts, ...galleryVerdict(ghosts, pin) } }).preservation
		.find(row => row.property === "LuaEntity.item_requests").verification;
	assert.equal(requests(), "passed");
	ghosts.state.after.values.ghost_b_requests = ["assembling-machine-3", 0, ""];
	assert.equal(requests(), "failed");
	delete ghosts.state.after.values.ghost_b_requests;
	assert.equal(requests(), "unknown");
	const stale = galleryEvidence(pin, { artifacts, current: { sourceSha256: "changed" } });
	assert.match(renderChecklist(report(stale)), /Gallery \| gate-item-loss .*\| unknown \|/);
	assert.equal(transferEvidence(stale, pin).checked, undefined);
	const { round, fault: rejected, swap, missing } = transferEvidence(saved, pin);
	assert.deepEqual(round.points.map(p => p.right), [true, true, true, true]);
	assert.deepEqual(transferEvidence(saved, pin).checked.refusals.rounds, [3, 7]);
	assert.deepEqual(round.points.map(p => [p.stage, p.host, p.platform, p.pickup]), [
		["source", 1, 3, false], ["transfer", 2, 4, false], ["refusal", 2, 4, false], ["return", 1, 4, false],
	]);
	assert.equal(round.matching.length, 9);
	assert.deepEqual(rejected.points.map(p => [p.stage, p.host, p.pickup]), [
		["source", 1, false], ["rejected", 2, true], ["refusal", 1, false],
	]);
	assert.equal(rejected.points[1].rounds, undefined);
	assert.equal(swap.verification, "failed");
	assert.deepEqual(swap.points.map(p => p.rounds), [[7, 3], [3, 7]]);
	assert.deepEqual(swap.matching, [1, 2, 5, 6, 7, 8, 9]);
	assert.equal(missing.verification, "unknown");
	assert.equal(missing.points[1].pickup, null);
	assert.deepEqual(saved, read(), "the examples must leave both the original data and the saved verdicts alone");
	assert.equal(read().control.verification, "passed");
	assert.equal(read().fault.verification, "passed");
	assert.equal(galleryEvidence(pin, { artifacts, current: { sourceSha256: "changed" } }).control.data, undefined);
	writeFileSync(broken, "{}");
	assert.equal(read().fault.verification, "unknown");
	assert.equal(read().control.verification, "passed");
	assert.equal(ghostProtection(report(read())).verification, "unknown");
	writeFileSync(file, "{}");
	const changed = read();
	assert.equal(changed.properties[0].verification, "unknown");
	assert.equal(transferEvidence(changed, pin).round.points, undefined);
	assert.equal(transferEvidence(changed, pin).swap, undefined);
});

test("a failed transfer shows the measured loss at arrival without inventing a return", async t => {
	const dir = mkdtempSync(join(tmpdir(), "arrival-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const current = { head: "revision", sourceSha256: "checkout" };
	const file = join(dir, "properties.json");
	const pin = loadIndex().application_version;
	await assert.rejects(recordChecks(dir, ["gallery"], { gallery() {
		const world = measuredSource(file);
		world.reply.owner = { ...world.reply.owner, index: 4 };
		world.reply.chest.at(-2).rounds = 3;
		world.reply.chest.at(-1).rounds = 7;
		world.check("transfer", { transfer: "a", index: 3, source: 1, destination: 2,
			from: { success: true, platform: -1, original: false },
			to: { success: true, platform: 4, live: 4, held: false, receiptMatches: true } });
	} }, current, () => current), /transfer.chest/);
	const snapshot = galleryEvidence(pin, { runDirectory: dir, current });
	const view = transferEvidence(snapshot, pin);
	assert.equal(snapshot.properties[0].verification, "unknown");
	assert.equal(view.round.verification, "failed");
	assert.match(view.round.reason, /Chest changed at transfer/);
	assert.deepEqual(view.round.points.map(p => p.rounds), [[7, 3], [3, 7]]);
	assert.equal(view.swap, undefined);
	const same = JSON.parse(readFileSync(file));
	same.measurements[1].chest = same.measurements[0].chest;
	assert.equal(galleryVerdict(same, pin).verification, "unknown");
});

test("a failed broken restore keeps its own diagnosis and each kind of run counts by its newest on the same files", async t => {
	const artifacts = mkdtempSync(join(tmpdir(), "dashboard-pairs-"));
	t.after(() => rmSync(artifacts, { recursive: true, force: true }));
	const current = { head: "revision", sourceSha256: "checkout" };
	const pin = loadIndex().application_version;
	const read = () => galleryEvidence(pin, { artifacts, current });
	const run = async (change, paired = true) => {
		const dir = mkdtempSync(join(artifacts, "verify-"));
		return recordChecks(dir, paired ? ["gallery", "negative"] : ["gallery"], {
			gallery() {
				const file = join(dir, "properties.json");
				control(file);
				if (!paired) change(file);
			},
			negative() {
				mkdirSync(join(dir, "negative"));
				const file = join(dir, "negative", "properties.json");
				fault(file);
				change(file);
			},
		}, current, () => current);
	};
	const edit = mutate => file => {
		const data = JSON.parse(readFileSync(file));
		mutate(data);
		writeFileSync(file, JSON.stringify(data));
	};
	await assert.rejects(run(edit(d => { d.observations[2].value = true; })), /Changed from false to true/);
	const failed = read();
	assert.equal(failed.fault.verification, "failed");
	assert.match(failed.fault.reason, /at refusal/);
	assert.equal(failed.properties[0].verification, "unknown");
	assert.equal(transferEvidence(failed, pin).swap, undefined);
	assert.equal(transferEvidence(failed, pin).fault.points.at(-1).pickup, true);
	await run(() => {});
	assert.equal(faultEvidence(artifacts, current, pin).verification, "passed");
	await run(() => {}, false);
	const results = () => [read().control.verification, faultEvidence(artifacts, current, pin).verification];
	assert.deepEqual(results(), ["passed", "passed"]);
	// Only a newer run of the same kind on the same files counts against an older pass.
	const started = new Date(Date.now() + 1000).toISOString();
	for (const [name, status, source, expected] of [["reference", "failed", current, "passed"], ["gallery", "failed", { ...current, sourceSha256: "edited" }, "passed"],
		["gallery", "incomplete", current, "unknown"], ["gallery", "failed", current, "unknown"], ["gallery", "source changed", current, "unknown"]]) {
		const dir = mkdtempSync(join(artifacts, "verify-"));
		writeFileSync(join(dir, "verification.json"), JSON.stringify({ started, source, status, checks: [{ name, status: status === "incomplete" ? "running" : "failed" }] }));
		assert.deepEqual(results(), [expected, "passed"], name + " " + status);
		rmSync(dir, { recursive: true });
	}
	const broken = mkdtempSync(join(artifacts, "verify-"));
	writeFileSync(join(broken, "verification.json"), JSON.stringify({ started, source: current, status: "passed", checks: [] }));
	assert.deepEqual(results(), ["unknown", "unknown"]);
	rmSync(broken, { recursive: true });
	for (const paired of [true, false]) {
		await assert.rejects(run(edit(d => d.observations.unshift(null)), paired), /Unexpected property observation/);
		assert.equal(faultEvidence(artifacts, current, pin).verification, "unknown");
		assert.equal(transferEvidence(read(), pin).swap, undefined);
	}
});
