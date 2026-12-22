import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HOSTS } from "./batch-lifecycle.mjs";
import { traceSites } from "./speaker-trace.mjs";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";

export function stageHandTrace(module) {
	const instrument = traceSites(module, "hand");
	instrument("interfaces/remote-interface", [
		["    lifecycle_setup =", "    gallery_hands = handTrace.sample,", true],
	]);
	instrument("utils/surface-lock", [
		['local frozen_states, frozen_count, burner_heat = freeze_entities(surface, lock_opts ~= nil and lock_opts.kind == "transfer")',
			'    handTrace.live("before_freeze", platform)', true],
	]);
	instrument("core/export-pipeline", [
		["local entity_data = EntityScanner.serialize_entity(entity)", "    handTrace.scanned(job, entity, entity_data)"],
		["local json_string = job.completion_json",
			'  handTrace.payload("encoded", json_string, job.job_id, job.platform_name)'],
	]);
	instrument("interfaces/remote/delete-platform-for-transfer", [
		["  local ok, deleted = pcall(function() return GameUtils.delete_platform(platform) end)",
			'  handTrace.live("before_delete", platform, expected_job_id)', true],
	]);
	instrument("core/import-pipeline", [
		['Timing.start(job_id, "compatibility_checks")', '  handTrace.payload("decoded", platform_data, job_id)', true],
	]);
	instrument("validators/inserter-hand", [
		['  if ammo then require_number("ammo", stack.ammo) end',
			'  if entity == handTrace.unreadable then error("injected hand ammunition read failure") end', true],
	]);
	instrument("core/import-completion", [
		["ActiveStateRestoration.restore_held_items_only(entities_to_create, entity_map)", "    handTrace.restored(job)"],
		["local success, result = TransferValidation.validate_import(",
			'    handTrace.live("before_validation", job.target_platform, job.transfer_id)', true],
		['PhaseProfiler.stop(job.job_id, "validation")',
			'    handTrace.live("validated", job.target_platform, job.transfer_id, success)'],
		["result.destinationHeld = true", '    handTrace.live("held", job.target_platform, job.transfer_id)'],
	]);
	instrument("core/destination-hold", [
		['if not platform.hidden then return false, "Destination hold visibility changed" end',
			'  handTrace.live("verified", platform, transfer_id)'],
		['Receipts.put("destination_live", transfer_id, {', '  handTrace.live("released", platform, transfer_id)', true],
	]);
}

// A transfer owes each position its own stack, including the rounds in that magazine.
// Reject an unsafe success even if all platform-wide counts agree.
export async function observeHands(cluster, ids, dir) {
	const trials = [];
	const save = () => writeFileSync(join(dir, "hands.json"), JSON.stringify(trials, null, 2) + "\n");
	for (const mode of ["control", "partial", "lost", "swap", "missing", "tools"]) {
		const full = mode === "control" || mode === "swap";
		const t = { mode };
		trials.push(t);
		function sample(key, host, index = 0, resident) {
			const owner = resident ? 1 : host;
			const row = t[key] = cluster.lua(host,
				`return remote.call("surface_export","gallery_hands","${mode}",${owner},${index},${resident ?? "nil"})`);
			save();
			assert.equal(row.name, `Gallery-hands-${mode}-${owner}`, row.error);
			if (index) assert.equal(row.index, index);
			return row;
		}
		const a = sample("sourceStart", 1), b = sample("residentStart", 2);
		const original = sample("original", 1, a.index);
		const twin = sample("twin", 2, b.index);
		for (const [start, before] of [[a, original], [b, twin]]) {
			assert.ok(before.tick > start.tick);
			assert.deepEqual(before, { ...start, tick: before.tick });
			assert.deepEqual(items(before), mode === "tools" ? [
				{ name: "repair-pack", quality: "normal", count: 1, durability: 150 },
				{ name: "repair-pack", quality: "normal", count: 1, durability: 75 },
			] : [
				{ name: "firearm-magazine", quality: "rare", count: 1, rounds: full ? 10 : 7 },
				{ name: "piercing-rounds-magazine", quality: "normal", count: 1, rounds: full ? 10 : 3 },
			]);
		}
		t.result = await cluster.transfer(1, a.index, ids[2], "hands-" + mode);
		save();
		const rollback = t.result.validation_success === false;
		t.ownership = await waitForOwnership(cluster, {
			source: 1, destination: 2, index: a.index, name: a.name, result: t.result, rollback,
		});
		if (rollback) {
			sample("retained", 1, a.index);
			sample("resident", 2, b.index);
		} else {
			sample("arrival", 2, t.ownership.to.platform, b.index);
			const job = t.result.transfer_id.split(":")[1];
			t.deletion = cluster.lua(1, `
				local receipt=storage.surface_export_transfer_receipts.source_deleted.records["${job}"]
				return {gone=not game.surfaces[${a.surface}],index=receipt.platform_index,
					surface=receipt.surface_index,uid=receipt.platform_uid}
			`.replace(/\s+/g, " "));
		}
		save();
		const rows = [];
		for (const [host, world] of [[1, "source"], [2, "destination"]]) {
			const file = cluster.instancePath(host, "script-output/gallery-hands.jsonl");
			const path = join(dir, "hands-" + world + ".jsonl");
			cluster.docker(["cp", HOSTS[host].container + ":" + file, path]);
			rows.push(...readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)));
		}
		t.comparison = compareHands(t, rows.filter(r => r.name === a.name));
		save();
		console.log("Occupied hands", mode, t.comparison);
		checkHandOutcome(t);
	}
}

function items(row) {
	assert.equal(row.hands.length, 2);
	return row.hands.map((h, i) => {
		assert.deepEqual(h.position, { x: 4.5, y: i ? 1.5 : -1.5 });
		assert.equal(h.disabled, true);
		assert.equal(h.occupied, true);
		assert.ok(Number.isInteger(h.item.count) && h.item.name && h.item.quality);
		if (h.item.name === "repair-pack") assert.ok(Number.isFinite(h.item.durability));
		else assert.ok(Number.isInteger(h.item.rounds));
		return h.item;
	});
}

export function compareHands(t, rows) {
	const select = stage => rows.filter(r => r.stage === stage);
	function one(stage) {
		assert.equal(select(stage).length, 1, stage);
		return select(stage)[0];
	}
	const { mode, original, twin, result, arrival } = t;
	const before = items(original);
	assert.deepEqual(items(twin), before);
	assert.equal(t.ownership.transfer, result.transfer_id);
	assert.equal(t.ownership.index, original.index);
	assert.ok(settled(t.ownership, !result.validation_success));
	const resident = arrival?.resident ?? t.resident;
	assert.ok(resident.tick > twin.tick);
	assert.deepEqual(resident, { ...twin, tick: resident.tick });
	assert.deepEqual(one("before_freeze").hands, original.hands);
	assert.equal(select("scanned").length, 2);
	const encoded = one("encoded"), decoded = one("decoded");
	const serialized = [];
	for (const h of original.hands) {
		const scan = select("scanned").find(row => row.live.unit === h.unit);
		assert.deepEqual(scan.live, h);
		assert.equal(scan.record.entity_id, h.unit);
		assert.equal(scan.id, encoded.id);
		const held = payload => payload.entities.find(e => e.entity_id === h.unit).specific_data.held_item;
		assert.deepEqual(scan.record.specific_data.held_item, held(encoded));
		assert.deepEqual(held(encoded), held(decoded));
		serialized.push(held(decoded));
	}
	const restored = items(one("restored"));
	assert.equal(select("swapped").length, mode === "swap" ? 1 : 0);
	assert.equal(select("lost").length, mode === "lost" ? 1 : 0);
	const atGate = items(one("before_validation"));
	if (mode === "swap") {
		assert.deepEqual(restored, before);
		assert.deepEqual(items(one("swapped")), before.toReversed());
		assert.deepEqual(atGate, before.toReversed());
	} else if (mode === "lost") {
		assert.deepEqual(items(one("lost")), [{ ...before[0], rounds: 10 }, before[1]]);
		assert.deepEqual(atGate, items(one("lost")));
	} else assert.deepEqual(atGate, restored);
	const verdict = one("validated");
	assert.equal(verdict.success, result.validation_success);
	assert.deepEqual(items(verdict), atGate);
	for (const row of [one("restored"), one("before_validation"), verdict]) {
		assert.equal(row.id, result.transfer_id);
		assert.equal(row.index, verdict.index);
		assert.equal(row.surface, verdict.surface);
		assert.notEqual(row.surface, resident.surface);
	}
	const summary = { before, serialized, restored, atGate, validated: verdict.success, residentUnchanged: true };
	if (!verdict.success) {
		assert.deepEqual(t.retained, { ...original, tick: t.retained.tick });
		assert.equal(select("before_delete").length + select("released").length + select("held").length, 0);
		return { ...summary, deleted: false };
	}
	assert.equal(t.deletion.gone, true);
	assert.equal(t.deletion.index, original.index);
	assert.equal(t.deletion.surface, original.surface);
	assert.ok(t.deletion.uid.endsWith(":" + original.hub));
	assert.equal(t.ownership.from.locked, false);
	assert.equal(t.ownership.to.platform, arrival.index);
	assert.equal(one("before_delete").id, encoded.id);
	assert.deepEqual(one("before_delete").hands, original.hands);
	assert.ok(result.transfer_id.endsWith(":" + one("before_delete").id));
	assert.ok(select("verified").length >= 1);
	for (const row of [one("restored"), one("before_validation"), verdict, one("held"), ...select("verified"), one("released")]) {
		assert.equal(row.id, result.transfer_id);
		assert.equal(row.surface, arrival.surface);
		assert.equal(row.index, arrival.index);
		if (row.stage !== "restored") assert.deepEqual(row.hands, arrival.hands);
	}
	assert.equal(arrival.tick, resident.tick);
	assert.ok(arrival.tick > one("released").tick && arrival.surface !== resident.surface);
	const after = items(arrival);
	const v = result.validation_result;
	assert.equal(v.success, true);
	assert.equal(v.measurementAvailable, true);
	assert.equal(v.itemCountMatch, true);
	assert.deepEqual(v.actualItemCounts, v.expectedItemCounts);
	assert.equal(v.totalActualItems, v.totalExpectedItems);
	assert.equal(v.totalItemLoss, 0);
	if (mode === "control") assert.deepEqual(after, before);
	return { ...summary, deleted: true, after, preserved: isDeepStrictEqual(before, after) };
}

export function checkHandOutcome({ mode, comparison, result }) {
	const { before, serialized, restored, validated, deleted, preserved } = comparison;
	const v = result.validation_result;
	assert.equal(v.itemCountMatch, true);
	assert.deepEqual(v.actualItemCounts, v.expectedItemCounts);
	assert.equal(v.totalItemLoss, 0);
	for (const [i, item] of serialized.entries()) {
		if (mode === "tools") assert.equal(item.durability, before[i].durability);
		else assert.equal(item.ammo, before[i].rounds, mode + " omitted held ammunition");
	}
	assert.deepEqual(restored, before, mode + " incorrect initial restoration");
	const faults = {
		lost: /live\.ammo differs/,
		swap: /live\.(name|quality) differs/,
		missing: /unreadable: .*injected hand ammunition read failure/,
	};
	if (Object.hasOwn(faults, mode)) {
		assert.equal(deleted, false, mode + " allowed source deletion");
		assert.equal(validated, false);
		assert.equal(v.failedStage, "entities");
		assert.match(v.mismatchDetails, /LuaEntity\.held_stack/);
		assert.match(v.mismatchDetails, faults[mode]);
		assert.equal(v.measurementAvailable, mode !== "missing");
	} else {
		assert.ok(validated && deleted && preserved, mode + " failed hand preservation or ownership");
	}
}
