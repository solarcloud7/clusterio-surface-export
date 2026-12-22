import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { traceSites } from "./speaker-trace.mjs";
import { HOSTS } from "./batch-lifecycle.mjs";
import { readSample } from "./reference-diff.mjs";
import { digest } from "./reference-coverage.mjs";

export function stageBurnerTrace(module) {
	const instrument = traceSites(module, "burner");
	instrument("utils/surface-lock", [
		["local frozen_states, frozen_count, burner_heat = freeze_entities(surface, lock_opts ~= nil and lock_opts.kind == \"transfer\")",
			'    if lock_opts and lock_opts.kind == "transfer" then burnerTrace.surface("before_freeze", surface) end', true],
		["storage.locked_platforms[platform.index] = {",
			'    if lock_opts and lock_opts.kind == "transfer" then burnerTrace.surface("frozen", surface) end', true],
	]);
	instrument("core/export-pipeline", [
		["local entity_data = EntityScanner.serialize_entity(entity)",
			'    burnerTrace.entity("scanned", entity, entity_data, job.job_id)'],
		['job.completion_stage = "serialize"',
			'  burnerTrace.payload("before_encoding", job.export_data, job.job_id)'],
		["local json_string = job.completion_json",
			'  burnerTrace.payload("encoded", json_string, job.job_id)'],
	]);
	instrument("core/import-pipeline", [
		['Timing.start(job_id, "compatibility_checks")',
			'  burnerTrace.payload("decoded", platform_data, job_id)', true],
	]);
	instrument("import_phases/entity_creation", [
		["            EntityCreation.check_belt_orientation(job, entity, entity_data)",
			'            burnerTrace.entity("created", entity, entity_data, job.transfer_id)'],
		["Deserializer.restore_entity_state(entity, entity_data)",
			'            burnerTrace.entity("after_restore", entity, entity_data, job.transfer_id)'],
	]);
	instrument("core/deserializer", [
		["  if data.burner and entity.burner then", '    burnerTrace.entity("before_burner", entity)', false],
		["    if burner_data.remaining_burning_fuel then", '    burnerTrace.entity("after_fuel_item", entity)', true],
		["  if data.energy ~= nil then", '  burnerTrace.entity("after_remaining", entity)', true],
		["  if data.temperature ~= nil then", '  burnerTrace.entity("after_energy", entity)', true],
	]);
	instrument("core/import-completion", [
		["local success, result = TransferValidation.validate_import(",
			'    burnerTrace.surface("before_validation", job.target_surface, job.transfer_id)', true],
		['PhaseProfiler.stop(job.job_id, "validation")',
			'    burnerTrace.surface("validated", job.target_surface, job.transfer_id, success)'],
		["ActiveStateRestoration.restore(job.entities_to_create or {}, job.entity_map or {}, job.frozen_states or {}, source_transfer)",
			'        burnerTrace.surface("activated", job.target_surface, job.transfer_id)'],
		["result.destinationHeld = true",
			'        burnerTrace.surface("held", job.target_surface, job.transfer_id)'],
	]);
	instrument("core/destination-hold", [
		['if not platform.hidden then return false, "Destination hold visibility changed" end',
			'  burnerTrace.surface("verified", platform.surface, transfer_id)'],
		['local restored, kept_inactive = restore_active_states(surface, hold.active_states)',
			'  burnerTrace.surface("before_release", surface, transfer_id)', true],
		['Receipts.put("destination_live", transfer_id, {',
			'  burnerTrace.surface("released", surface, transfer_id)', true],
	]);
	instrument("interfaces/remote/delete-platform-for-transfer", [
		["  local ok, deleted = pcall(function() return GameUtils.delete_platform(platform) end)",
			'  burnerTrace.surface("before_delete", platform.surface, expected_job_id)', true],
	]);
	instrument("control", [['[e.on_tick] = function()', '    burnerTrace.tick()']]);
	instrument("interfaces/remote-interface", [["    lifecycle_setup =", "    gallery_burner = burnerTrace.controls,", true]]);
}

export async function collectBurnerTrace(cluster, dir, residentIndex) {
	assert.ok(Number.isSafeInteger(residentIndex));
	const deadline = Date.now() + 30000;
	let result;
	do {
		result = cluster.lua(2, `return remote.call("surface_export","gallery_burner",${residentIndex})`);
		if (result.done || result.unknown || result.error) break;
		await cluster.sleep(1000);
	} while (Date.now() < deadline);
	for (const [host, world] of [[1, "source"], [2, "destination"]]) {
		const file = cluster.instancePath(host, "script-output/gallery-burner.jsonl");
		const path = join(dir, "burner-" + world + ".jsonl");
		cluster.docker(["cp", HOSTS[host].container + ":" + file, path]);
	}
	assert.equal(result.done, true, result.unknown || result.error || "Incomplete burner controls");
	const summary = reviewBurnerTrace(dir);
	writeFileSync(join(dir, "burner-comparison.json"), JSON.stringify(summary, null, 2) + "\n");
	console.log("Burner source minus arrival (J)", summary.difference, "first change after release", summary.changes[0]);
}

// Check identities and observation continuity. Report differences without
// making the observed fuel deficit a required outcome of future transfers.
export function reviewBurnerTrace(dir) {
	const json = name => JSON.parse(readFileSync(join(dir, name + ".json")));
	const samples = json("samples"), coverage = json("coverage"), ownership = json("ownership");
	const result = json("import");
	const rows = ["source", "destination"].flatMap(world =>
		readFileSync(join(dir, "burner-" + world + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)));
	for (const row of rows) {
		assert.equal(row.unknown, undefined, row.unknown);
		if (row.live) state(row.live);
	}
	const stage = name => {
		const matches = rows.filter(row => row.stage === name);
		assert.equal(matches.length, 1, name);
		return matches[0];
	};
	const observed = {};
	for (const key of ["sourceEarly", "original", "twinEarly", "twin", "reference", "arrival"]) {
		const bytes = readFileSync(join(dir, key + ".jsonl"));
		assert.equal(digest(bytes), coverage.snapshots[key].sha256);
		const sample = samples[key], map = readSample(dir, key, sample, bytes);
		const read = field => {
			const value = map.get('entity["inserter/burner-inserter@118.5,54.5"].' + field);
			assert.equal(value?.[0], "value", key + " " + field);
			return value[1];
		};
		observed[key] = { tick: sample.tick, surface: sample.surface, unit: read("unit_number"),
			remaining: read("burner.remaining_burning_fuel"), heat: read("burner.heat"), energy: read("energy"),
			hand: { x: read("held_stack_position.x") - read("position.x"), y: read("held_stack_position.y") - read("position.y") } };
	}
	const { original, twin, arrival, reference } = observed;
	assert.equal(original.unit, observed.sourceEarly.unit);
	assert.equal(twin.unit, observed.twinEarly.unit);
	assert.equal(twin.unit, reference.unit);
	assert.equal(reference.tick, arrival.tick);
	assert.equal(result.transfer_id, ownership.id);
	assert.ok(result.validation_success && ownership.source.gone && ownership.destination.matches);
	const release = stage("released");
	assert.equal(release.tick, ownership.destination.receipt.tick);
	assert.equal(stage("decoded").id, ownership.destination.receipt.job_id);
	assert.ok(stage("validated").success);
	const sourceJob = stage("scanned").id;
	assert.ok(ownership.id.endsWith(":" + sourceJob));
	for (const key of ["before_encoding", "encoded", "before_delete"]) assert.equal(stage(key).id, sourceJob);
	for (const key of ["before_burner", "after_fuel_item", "after_remaining", "after_energy"]) stage(key);
	for (const key of ["created", "after_restore", "before_validation", "validated", "activated", "held", "before_release", "released"]) {
		assert.equal(stage(key).id, ownership.id);
	}
	const verify = rows.filter(r => r.stage === "verified");
	assert.ok(verify.length && verify.every(r => r.id === ownership.id));
	const record = {};
	for (const key of ["scanned", "before_encoding", "encoded", "decoded", "created"]) {
		const row = stage(key);
		assert.equal(row.sourceUnit, original.unit);
		record[key] = { remaining: row.burner.remaining_burning_fuel, energy: row.energy, fuel: row.burner.currently_burning };
		assert.ok(Number.isFinite(record[key].remaining) && Number.isFinite(record[key].energy));
	}
	const ownedBy = (live, owner) => {
		assert.equal(live.unit, owner.unit);
		assert.equal(live.surface, owner.surface);
	};
	for (const key of ["before_freeze", "frozen", "scanned", "before_delete"]) ownedBy(stage(key).live, original);
	ownedBy(stage("resident").live, reference);
	const liveStages = rows.filter(r => r.live && r.stage !== "tick" && r.stage !== "settled_before_recharge");
	for (const row of liveStages.slice(liveStages.indexOf(stage("created")))) {
		if (row.stage !== "resident") ownedBy(row.live, arrival);
	}
	const ticks = rows.filter(r => r.stage === "tick");
	assert.ok(ticks[0].tick <= stage("created").tick + 1);
	for (const [i, row] of ticks.entries()) {
		assert.equal(row.tick, ticks[0].tick + i);
		ownedBy(row.live, arrival);
	}
	assert.equal(ticks.at(-1).tick, release.tick + 120);
	const controls = rows.filter(r => r.stage === "control");
	assert.equal(controls.length, 201);
	for (const [i, row] of controls.entries()) {
		assert.equal(row.elapsed, i);
		assert.equal(row.tick, controls[0].tick + i);
		ownedBy(row.arrival, arrival);
		for (const key of ["fresh", "delayed", "disabled"]) {
			ownedBy(row[key], controls[0][key]);
			state(row[key]);
		}
	}
	function state(s) {
		for (const field of [s.remaining, s.heat, s.energy, s.hand.x, s.hand.y]) assert.ok(Number.isFinite(field));
		for (const field of [s.active, s.holding, s.fuelEmpty]) assert.equal(typeof field, "boolean");
		assert.ok(s.fuel.kind === "unset" || (s.fuel.kind === "item" && s.fuel.name && s.fuel.quality));
		return { remaining: s.remaining, heat: s.heat, energy: s.energy, hand: s.hand, active: s.active,
			holding: s.holding, fuelEmpty: s.fuelEmpty, fuel: s.fuel };
	}
	const after = [release, ...ticks.filter(r => r.tick > release.tick)];
	const changes = after.slice(1).flatMap((r, i) => {
		const before = state(after[i].live), now = state(r.live);
		return isDeepStrictEqual(before, now) ? [] : [{ tick: r.tick, elapsed: i + 1,
			fuelDecrease: before.remaining - now.remaining, ...now }];
	});
	const matches = (key, offset) => after.slice(0, 100).every((r,i) =>
		isDeepStrictEqual(state(r.live), state(controls[i + offset][key])));
	const constant = (key, start, end) => controls.slice(start, end).every(r =>
		isDeepStrictEqual(state(r[key]), state(controls[start][key])));
	return { transfer: ownership.id, prototype: stage("created").prototype, observed, record,
		stages: liveStages.map(r => ({ stage: r.stage, tick: r.tick, ...state(r.live) })),
		firstTick: ticks[0].tick, lastTick: ticks.at(-1).tick, changes,
		difference: original.remaining - arrival.remaining,
		controls: { freshMatches: matches("fresh", 0), delayedMatches: matches("delayed", 100),
			waitingStable: constant("delayed", 0, 100), disabledStable: constant("disabled", 0, 201),
			settledBefore: state(stage("settled_before_recharge").live), recharged: state(controls[100].fresh),
			rechargedStable: constant("fresh", 100, 201), arrivalStable: constant("arrival", 0, 201) } };
}
