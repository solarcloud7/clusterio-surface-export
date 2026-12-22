// Run the manifest's transfer scenarios in the existing Gallery pair.
import assert from "node:assert/strict";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";
import ledger from "../../tools/tests/testkit/coverage-triage.json" with { type: "json" };

const id = "gate-item-loss";

// A scenario that changes a destination force waits for the owner's ruling on that value.
export function transferScenarios(manifest, rulings = ledger.entries) {
	const waiting = new Set(rulings.filter(e => e.class === "LuaForce" && e.disposition === "defer").map(e => e.attribute));
	const run = [], deferred = [];
	for (const f of manifest.fixtures.filter(f => f.lifecycle?.act === "transfer" && f.id !== id)) {
		const waits = (f.lifecycle.setup ?? []).some(op => op.op === "mutate_force" && waiting.has(op.prop));
		(waits ? deferred : run).push(f);
	}
	return { run, deferred };
}

const physical = (lifecycle, end) => lifecycle.verify.filter(c => c.check === "physical_read" && (c.end ?? "dest") === end);
const field = (record, path) => path.split(".").reduce((r, key) => r?.[key], record);

// Both readings exist and the transfer changed something the scenario must keep.
export class ScenarioMismatch extends Error {}

// Judge the recorded readings only. The runner and the verdict share this.
export function assertScenario(fixture, proof) {
	const { lifecycle } = fixture;
	const expect = lifecycle.expect ?? "success";
	assert.ok(proof && proof.id === fixture.id, "Missing evidence for " + fixture.id);
	assert.ok(!proof.error, proof.error);
	const end = expect === "success" ? "dest" : "source";
	const wanted = physical(lifecycle, end).length;
	assert.ok(wanted > 0, "No physical check");
	for (const [when, checks] of [["before", proof.before], ["after", proof.after]]) {
		assert.equal(checks?.length, wanted, "Missing readings " + when + " transfer");
		const wrong = checks.filter(c => c.verdict !== "pass").map(c => c.name + " " + c.detail);
		if (wrong.length && when === "after") throw new ScenarioMismatch("After transfer " + wrong.join(", "));
		assert.equal(wrong.length, 0, "Original does not match the scenario " + wrong.join(", "));
	}
	assert.deepEqual(proof.after.map(c => c.name), proof.before.map(c => c.name));
	const hooks = (lifecycle.setup ?? []).filter(op => op.op === "arm_hook").map(op => op.name);
	assert.deepEqual(proof.spent, hooks, "The injected fault did not run");
	const reported = [];
	for (const check of lifecycle.verify.filter(c => c.check === "report_field")) {
		assert.equal(check.op, "eq");
		const value = field(proof.report, check.path);
		assert.notEqual(value, undefined, "Missing " + check.path);
		if (value !== check.expected) reported.push(`${check.path} ${JSON.stringify(value)}, expected ${JSON.stringify(check.expected)}`);
	}
	if (reported.length) throw new ScenarioMismatch(reported.join(", "));
	if (lifecycle.verify.some(c => c.check === "census_pass")) {
		assert.ok(proof.census?.ok === true && proof.census.mismatch_count === 0 && proof.census.entity_count > 0, "Missing source census");
	}
	for (const check of lifecycle.verify.filter(c => c.driftTicks !== undefined)) {
		assert.ok(Number.isSafeInteger(proof.drift), "Missing age");
		if (proof.drift < 0 || proof.drift > check.driftTicks) throw new ScenarioMismatch(`Aged ${proof.drift} ticks, allowed ${check.driftTicks}`);
	}
	if (expect === "census-abort") {
		const { stage, index, present, locked } = proof.refusal;
		assert.deepEqual({ stage, index, present, locked }, { stage: "export", index: proof.index, present: true, locked: false });
		assert.ok(proof.report.mismatch_count >= 1, "The source census found nothing");
		assert.equal(proof.contacted, false, "Destination received a refused export");
		return;
	}
	assert.equal(proof.ownership.source, 1);
	assert.equal(proof.ownership.destination, 2);
	assert.equal(proof.ownership.index, proof.index);
	assert.match(proof.ownership.transfer, /^[A-Za-z0-9_.: -]+$/);
	assert.ok(settled(proof.ownership, expect !== "success"), "Ownership did not settle");
}

// A scenario on the platform that makes the suite's round trip is read around that trip. Every other one needs its own transfer.
export function assertScenarios(manifest, proofs, trip, used) {
	const { run } = transferScenarios(manifest);
	assert.deepEqual(proofs?.map(p => p.id).sort(), run.map(f => f.id).sort(), "Transfer scenarios still pending");
	for (const fixture of run) {
		const proof = proofs.find(p => p.id === fixture.id);
		assertScenario(fixture, proof);
		if (!proof.ownership) continue;
		if (fixture.padKind === "platform" && fixture.platformName === trip.platformName) {
			assert.equal(proof.ownership.transfer, trip.transfer, fixture.id + " was not read around the outbound transfer");
			assert.equal(proof.index, trip.index, fixture.id + " read another platform");
			continue;
		}
		assert.ok(!used.has(proof.ownership.transfer), "Reused transfer for " + fixture.id);
		used.add(proof.ownership.transfer);
	}
}

export function assertItemLoss(manifest, proof) {
	const { lifecycle } = manifest.fixtures.find(f => f.id === id);
	assert.equal(lifecycle.act, "transfer");
	assert.equal(lifecycle.expect, "gate-failure");
	const seed = lifecycle.setup.find(op => op.op === "spawn_item");
	const hook = lifecycle.setup.find(op => op.name === "test_force_item_loss" && op.end === "dest");
	assert.ok(proof && proof.id === id, "Missing gate-item-loss evidence");
	const { before, after, result, ownership } = proof;
	assert.ok(Number.isSafeInteger(before.index) && before.index > 0);
	assert.equal(before.count, seed.count);
	assert.equal(after.index, before.index);
	assert.equal(after.count, before.count);
	assert.equal(ownership.source, 1);
	assert.equal(ownership.destination, 2);
	assert.equal(ownership.index, before.index);
	assert.match(ownership.transfer, /^[A-Za-z0-9_.: -]+$/);
	assert.ok(settled(ownership, true), "Original must be unlocked and destination absent");
	assert.equal(result.validation_success, false);
	const v = result.validation_result;
	assert.equal(v.measurementAvailable, true);
	assert.equal(v.failedStage, "items");
	assert.deepEqual(v.injectedItemLoss, { name: seed.name, removed: hook.value });
	assert.equal(v.totalItemLoss, hook.value);
	assert.deepEqual(v.itemLossByType[seed.name], {
		expected: seed.count, actual: seed.count - hook.value, loss: hook.value,
	});
	for (const check of lifecycle.verify) {
		assert.equal(check.op, "eq");
		if (check.check === "report_field") {
			assert.equal(check.path.split(".").reduce((r, key) => r?.[key], result), check.expected, check.path);
		} else {
			assert.equal(check.check, "physical_read");
			assert.equal(check.end, "source");
			assert.equal(check.locator.anchor, seed.into);
			assert.equal(check.read, "item_count");
			assert.equal(check.item, seed.name);
			assert.equal(after.count, check.expected);
		}
	}
}

export async function exerciseItemLoss(cluster, manifest, destinationId) {
	const fixture = manifest.fixtures.find(f => f.id === id);
	const seed = fixture.lifecycle.setup.find(op => op.op === "spawn_item");
	const { x, y } = fixture.anchors.find(a => a.name === seed.into);
	assert.ok(Number.isFinite(x) && Number.isFinite(y));
	assert.equal(seed.name, "iron-plate");
	const call = (host, method) => {
		const r = cluster.lua(host, `return remote.call("surface_export","lifecycle_${method}","${id}",tostring(game.tick))`);
		assert.equal(r.ok, true, r.error);
		return r;
	};
	const { scratchIndex: index, scratchName: name } = call(1, "setup");
	assert.ok(Number.isSafeInteger(index) && index > 0);
	assert.match(name, /^se-lifecycle-scratch-gate-item-loss-\d+$/);
	function read() {
		const r = cluster.lua(1, `local p=game.forces.player.platforms[${index}]
			assert(p and p.valid and p.name=="${name}", "missing original scratch")
			local chests=p.surface.find_entities_filtered{name="steel-chest",position={${x},${y}},radius=0.6}
			assert(#chests==1,"missing or ambiguous scratch chest")
			return {index=p.index,count=chests[1].get_inventory(defines.inventory.chest).get_item_count("iron-plate")}`.replace(/\s+/g, " "));
		assert.equal(r.count, seed.count, r.error ?? "Missing source plates");
		return r;
	}
	const before = read();
	try {
		assert.deepEqual(call(2, "dest_setup").armedHooks, ["test_force_item_loss"]);
		const result = await cluster.transfer(1, index, destinationId, id);
		const ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index, name, result, rollback: true });
		const { failedStage, measurementAvailable, totalItemLoss, itemLossByType, injectedItemLoss } = result.validation_result;
		const proof = { id, before, after: read(), ownership, result: {
			validation_success: result.validation_success,
			validation_result: { failedStage, measurementAvailable, totalItemLoss, itemLossByType, injectedItemLoss },
		} };
		assertItemLoss(manifest, proof);
		// Only remove the scratch after confirming the original and its contents.
		assert.equal(call(1, "teardown").deletedScratch, true);
		// Surface deletion is deferred until the end of the tick.
		const cleanup = cluster.lua(1, `for _,p in pairs(game.forces.player.platforms) do
			assert(p.index~=${index} and p.name~="${name}","scratch still present")
			end return {success=true}`.replace(/\s+/g, " "));
		assert.equal(cleanup.success, true, cleanup.error);
		return proof;
	} finally {
		call(2, "teardown");
	}
}

const one = text => text.replace(/\s+/g, " ");

// The plugin only reads a platform carrying the scratch prefix. Lend a real ship that name
// for one tick and give its own name back before the command returns.
function readChecks(cluster, host, fixture, { name, scratch, captured = {} }) {
	const { lifecycle } = fixture;
	const success = (lifecycle.expect ?? "success") === "success";
	const payload = JSON.stringify({ scratchName: scratch, captured });
	assert.match(name, /^[A-Za-z0-9_. -]+$/);
	const r = cluster.lua(host, one(`local p for _,v in pairs(game.forces.player.platforms) do
		if v.valid and v.name=="${name}" then assert(not p,"duplicate platform") p=v end end
		assert(p,"missing platform ${name}")
		p.name="${scratch}"
		local ok,r=pcall(remote.call,"surface_export","lifecycle_verify","${fixture.id}","${success ? "dest" : "source-after-act"}",[==[${payload}]==])
		p.name="${name}"
		assert(ok,r)
		return {success=true,tick=game.tick,checks=r.checks}`));
	assert.equal(r.success, true, r.error);
	return Object.values(r.checks ?? {}).filter(c => c.verdict !== "skipped");
}

// Ageing between the two readings, in ticks of the item's own spoil time.
function drift(cluster, fixture, before, after) {
	const check = fixture.lifecycle.verify.find(c => c.driftTicks !== undefined);
	if (!check) return undefined;
	const value = checks => Number(checks.find(c => c.name.includes(check.read))?.detail.match(/^actual=(\S+)/)?.[1]);
	const r = cluster.lua(1, `return {ticks=prototypes.item["${check.item}"].get_spoil_ticks()}`);
	assert.ok(r.ticks > 0, r.error ?? "Missing spoil time");
	return Math.round((value(after) - value(before)) * r.ticks);
}

const banked = (cluster, marker, glob) => {
	const file = cluster.filesNewerThanMarker(1, marker, glob).at(-1);
	return file && cluster.readContainerJson(1, file);
};

// Read a platform before the suite transfers it, then again on arrival.
export function observeScenario(cluster, fixture, { index, name, scratch = "se-lifecycle-scratch-" + fixture.id, captured }) {
	const proof = { id: fixture.id, index };
	const marker = cluster.dropMarker(1, fixture.id + "-census");
	const target = { name, scratch, captured };
	proof.before = readChecks(cluster, 1, fixture, target);
	return { proof, marker, finish(result, ownership) {
		const success = (fixture.lifecycle.expect ?? "success") === "success";
		proof.after = readChecks(cluster, success ? 2 : 1, fixture, target);
		proof.drift = drift(cluster, fixture, proof.before, proof.after);
		proof.ownership = ownership;
		proof.report = {};
		for (const { path } of fixture.lifecycle.verify.filter(c => c.check === "report_field")) {
			const keys = path.split("."), last = keys.pop();
			keys.reduce((r, key) => r[key] ??= {}, proof.report)[last] = field(result, path);
		}
		if (fixture.lifecycle.verify.some(c => c.check === "census_pass")) {
			const { ok, mismatch_count, entity_count, item_total } = banked(cluster, marker, "debug_census_pass_*.json") ?? {};
			proof.census = { ok, mismatch_count, entity_count, item_total };
		}
		proof.spent ??= [];
		// Reading a borrowed name leaves a scenario record behind. Clear it on each server.
		if (name !== scratch) for (const host of [1, 2]) release(cluster, host, fixture.id);
		return proof;
	} };
}

function release(cluster, host, scenario) {
	const r = cluster.lua(host, `return remote.call("surface_export","lifecycle_teardown","${scenario}")`);
	assert.equal(r.ok, true, r.error);
	return r;
}

// Clone one pad to its own platform, transfer it for real and read both ends.
export async function exerciseScenario(cluster, fixture, destinationId) {
	const { id: scenario, lifecycle } = fixture;
	const expect = lifecycle.expect ?? "success";
	const call = (host, method, ...args) => {
		const r = cluster.lua(host, `return remote.call("surface_export","lifecycle_${method}","${scenario}"${args.map(a => "," + a).join("")})`);
		assert.equal(r.ok, true, r.error);
		return r;
	};
	let proof = { id: scenario };
	try {
		const { scratchIndex: index, scratchName: name, captured } = call(1, "setup", "tostring(game.tick)");
		assert.ok(Number.isSafeInteger(index) && index > 0);
		const run = observeScenario(cluster, fixture, { index, name, scratch: name, captured });
		proof = run.proof;
		const hooks = (lifecycle.setup ?? []).filter(op => op.op === "arm_hook");
		if (hooks.some(op => op.end === "dest")) call(2, "dest_setup");
		const armed = op => cluster.lua(op.end === "dest" ? 2 : 1,
			`return {armed=(storage.surface_export_config or {})["${op.name}"]~=nil}`).armed;
		for (const op of hooks) assert.equal(armed(op), true, op.name + " was not armed");
		if (expect === "census-abort") {
			// This refusal is the expected outcome. Do not file it as a failed transfer.
			const quiet = { ...cluster, recordFailure() {} };
			await assert.rejects(quiet.transfer(1, index, destinationId, scenario), error => {
				assert.equal(error.diagnosis?.stage, "export", error.message);
				const { stage, index: refused, present, locked, reason } = error.diagnosis;
				proof.refusal = { stage, index: refused, present, locked, reason };
				return true;
			});
			proof.spent = hooks.filter(op => armed(op) === false).map(op => op.name);
			const bundle = banked(cluster, run.marker, "failure_black_box_census_*.json");
			assert.ok(bundle, "Missing source census report");
			proof.contacted = cluster.lua(2, one(`local found=false for _,p in pairs(game.forces.player.platforms) do
				if p.name=="${name}" then found=true end end return {found=found}`)).found;
			run.finish(bundle);
			proof.report.mismatch_count = bundle.mismatch_count;
		} else {
			const result = await cluster.transfer(1, index, destinationId, scenario);
			proof.spent = hooks.filter(op => armed(op) === false).map(op => op.name);
			run.finish(result, await waitForOwnership(cluster, { source: 1, destination: 2, index, name, result, rollback: expect !== "success" }));
			proof.mismatch = result.validation_result?.mismatchDetails;
		}
	} catch (error) {
		proof.error = error.message;
	}
	// The worlds are disposable and every reading is recorded. Leave neither copy for the next scenario.
	for (const host of [1, 2]) {
		try { release(cluster, host, scenario); }
		catch (error) { proof.error = [proof.error, "Cleanup on Game " + host + ". " + error.message].filter(Boolean).join(" "); }
	}
	return proof;
}
