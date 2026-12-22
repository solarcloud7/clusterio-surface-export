import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HOSTS } from "./batch-lifecycle.mjs";
import { traceSites } from "./speaker-trace.mjs";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";

export function stageFilterTrace(module) {
	const instrument = traceSites(module, "filter");
	instrument("interfaces/remote-interface", [
		["    lifecycle_setup =", "    gallery_filters = filterTrace.probe,", true],
	]);
	instrument("utils/surface-lock", [
		['local frozen_states, frozen_count, burner_heat = freeze_entities(surface, lock_opts ~= nil and lock_opts.kind == "transfer")',
			'    filterTrace.live("before_freeze", platform)', true],
	]);
	instrument("export_scanners/connection-scanner", [
		["        return entity.get_filter(i)",
			'        if i == 5 and entity == filterTrace.sourceFault then error("injected source read failure") end', true],
	]);
	instrument("export_scanners/entity-scanner", [
		["entity_data.filter_read_error = filter_error", "  filterTrace.scan(entity, entity_filters, filter_error)"],
	]);
	instrument("core/export-pipeline", [
		["local json_string = job.completion_json",
			'  filterTrace.payload("encoded", json_string, job.job_id, job.platform_name)'],
	]);
	instrument("interfaces/remote/delete-platform-for-transfer", [
		["  local ok, deleted = pcall(function() return GameUtils.delete_platform(platform) end)",
			'  filterTrace.live("before_delete", platform, expected_job_id)', true],
	]);
	instrument("core/import-pipeline", [
		['Timing.start(job_id, "compatibility_checks")', '  filterTrace.payload("decoded", platform_data, job_id)', true],
	]);
	instrument("validators/inserter-filters", [
		["      return entity.get_filter(i)",
			'      if i == 1 and entity == filterTrace.unreadable then error("injected filter read failure") end', true],
	]);
	instrument("core/import-completion", [
		["local success, result = TransferValidation.validate_import(",
			'    filterTrace.restored(job)\n    filterTrace.live("before_validation", job.target_platform, job.transfer_id)', true],
		['PhaseProfiler.stop(job.job_id, "validation")',
			'    filterTrace.live("validated", job.target_platform, job.transfer_id, success)'],
		["result.destinationHeld = true", '    filterTrace.live("held", job.target_platform, job.transfer_id)'],
	]);
	instrument("core/destination-hold", [
		['if not platform.hidden then return false, "Destination hold visibility changed" end',
			'  filterTrace.live("verified", platform, transfer_id)'],
		['Receipts.put("destination_live", transfer_id, {', '  filterTrace.live("released", platform, transfer_id)', true],
	]);
}

const grades = ["normal", "uncommon", "rare", "epic", "legendary"];
const keys = ["any", "normal", "rare"];
const windowTicks = 720;
const counts = (allowed, n) => Object.fromEntries([...grades, "copper"].map(q => [q, allowed.includes(q) ? n : 0]));

// Deliver one of each quality and one unrelated item, then account for every
// plate in the paired chests. A stopped or unpowered arm is inconclusive.
function delivered(arm, batches) {
	assert.equal(arm.active, true);
	assert.ok(arm.energy > 0);
	assert.equal(arm.holding, false);
	const accepted = [];
	for (const q of [...grades, "copper"]) {
		assert.ok(Number.isInteger(arm.input[q]) && Number.isInteger(arm.output[q]));
		assert.equal(arm.input[q] + arm.output[q], batches);
		if (arm.output[q]) accepted.push(q);
	}
	return accepted;
}

function configured(arm) {
	const { enabled, mode, count, slots } = arm.settings;
	assert.equal(enabled, true);
	assert.equal(mode, "whitelist");
	assert.equal(count, 5);
	assert.equal(slots.length, count);
	assert.equal(slots[0].name.value, "iron-plate");
	for (const slot of slots.slice(1)) assert.equal(slot.kind, "nil");
	for (const field of [slots[0].quality, slots[0].comparator]) {
		if (field.kind !== "nil") assert.equal(typeof field.value, "string");
	}
	return slots[0];
}

function baseline(row) {
	for (const key of keys) {
		const arm = row.arms[key];
		assert.deepEqual(delivered(arm, 1), key === "any" ? grades : [key], key);
		const slot = configured(arm);
		assert.deepEqual(slot.quality, key === "any" ? { kind: "nil" } : { kind: "string", value: key });
		assert.deepEqual(slot.comparator, key === "any" ? { kind: "nil" } : { kind: "string", value: "=" });
	}
}

export async function observeFilters(cluster, ids, dir) {
	for (const mode of ["control", "changed", "unreadable", "source"]) await trial(cluster, ids, dir, mode);
}

async function trial(cluster, ids, dir, mode) {
	const report = { mode, windowTicks };
	const prefix = "Gallery-filters-" + mode + "-";
	const file = mode === "control" ? "filters" : "filters-" + mode;
	const save = () => writeFileSync(join(dir, file + ".json"), JSON.stringify(report, null, 2) + "\n");
	function read(host, stage, index = 0, action = "read", resident) {
		const name = prefix + (resident ? 1 : host);
		const row = cluster.lua(host,
			`return remote.call("surface_export","gallery_filters","${stage}",${index},"${name}","${action}",${resident ?? "nil"})`);
		assert.ok(Number.isSafeInteger(row.tick) && row.index > 0, row.error);
		if (index) assert.equal(row.index, index);
		return row;
	}
	function collect() {
		const rows = [];
		for (const [host, world] of [[1, "source"], [2, "destination"]]) {
			const raw = cluster.instancePath(host, "script-output/gallery-filters-" + mode + ".jsonl");
			const path = join(dir, file + "-" + world + ".jsonl");
			cluster.docker(["cp", HOSTS[host].container + ":" + raw, path]);
			rows.push(...readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)));
		}
		return rows;
	}
	async function wait(host, from) {
		const deadline = Date.now() + 45000;
		while (Date.now() < deadline) {
			const row = cluster.lua(host, "return {tick=game.tick}");
			assert.ok(Number.isSafeInteger(row.tick), row.error);
			if (row.tick >= from.tick + windowTicks) return;
			await cluster.sleep(1500);
		}
		assert.fail("Filter trial did not advance");
	}
	const a = read(1, "sourceStart", 0, "start");
	const b = read(2, "residentStart", 0, "start");
	await wait(1, a);
	await wait(2, b);
	read(1, "original", a.index);
	read(2, "twin", b.index);
	const before = collect();
	for (const stage of ["original", "twin"]) baseline(before.find(r => r.stage === stage));
	try {
		report.result = await cluster.transfer(1, a.index, ids[2], "inserter-filters-" + mode);
	} catch (error) {
		if (mode !== "source" || error.diagnosis?.stage !== "export") throw error;
		report.refusal = error.diagnosis;
		report.destination = cluster.lua(2, `
			for _,p in pairs(game.forces.player.platforms) do assert(p.name~="${prefix}1") end
			return {absent=true}`.replace(/\s+/g, " "));
	}
	save();
	const { result, refusal } = report;
	const rollback = Boolean(refusal) || result.validation_success === false;
	if (!refusal) {
		report.ownership = await waitForOwnership(cluster, {
			source: 1, destination: 2, index: a.index, name: prefix + 1, result, rollback,
		});
		save();
	}
	const job = refusal?.job ?? result.transfer_id.split(":")[1];
	if (rollback) {
		read(1, "retained", a.index);
		read(2, "resident", b.index);
		report.deletion = cluster.lua(1, `
			local records=storage.surface_export_transfer_receipts.source_deleted.records
			return {absent=records["${job}"]==nil}`.replace(/\s+/g, " "));
		save();
	} else {
		report.deletion = cluster.lua(1, `
			local r=storage.surface_export_transfer_receipts.source_deleted.records["${job}"]
			return {index=r.platform_index,surface=r.surface_index,uid=r.platform_uid,gone=not game.surfaces[r.surface_index]}
		`.replace(/\s+/g, " "));
		save();
		const index = report.ownership.to.platform;
		read(2, "arrival", index, "read", b.index);
		const feed = read(2, "feed", index, "feed", b.index);
		await wait(2, feed);
		read(2, "after", index, "read", b.index);
	}
	const rows = collect();
	report.comparison = compareFilters(report, rows);
	save();
	console.log("Configured inserter filters", mode, report.comparison);
	checkFilterOutcome(report, rows);
}

// The earlier investigation has no pre-fault reading. Keep it replayable
// with compareFilters and require all new evidence for live trials.
export function checkFilterOutcome({ mode, comparison, result, deletion, refusal, destination }, rows) {
	const one = stage => {
		const matches = rows.filter(r => r.stage === stage);
		assert.equal(matches.length, 1, stage);
		return matches[0];
	};
	const original = one("original");
	if (mode === "source") {
		assert.equal(refusal.stage, "export");
		assert.equal(refusal.index, original.index);
		assert.equal(refusal.source, 1);
		assert.equal(refusal.present, true);
		assert.equal(refusal.locked, false);
		assert.equal(destination.absent, true);
		assert.equal(deletion.absent, true);
		const failed = rows.filter(r => r.stage === "scan" && r.failure);
		assert.equal(failed.length, 1);
		assert.deepEqual(failed[0].live, original.arms.any.settings);
		assert.match(failed[0].failure, /get_filter\(5\) unreadable: .*injected source read failure/);
		assert.ok(refusal.reason.includes("injected source read failure"), refusal.reason);
		assert.ok(!rows.some(r => ["encoded", "decoded", "restored", "validated"].includes(r.stage)));
		return;
	}
	const restored = one("restored");
	const v = result.validation_result;
	assert.equal(v.itemCountMatch, true);
	assert.deepEqual(v.expectedItemCounts, v.actualItemCounts);
	assert.equal(v.totalItemLoss, 0);
	assert.ok(result.transfer_id.endsWith(":" + one("encoded").id));
	for (const key of keys) {
		const { settings, input, output, holding } = original.arms[key];
		assert.deepEqual(restored.arms[key], { ...settings, unit: restored.arms[key].unit });
		for (const stage of ["encoded", "decoded"]) {
			const payload = one(stage);
			assert.equal(payload.schema, "2.13.0");
			const witness = payload.verification.entity_flags["entity_" + settings.unit].filters;
			assert.deepEqual(witness, { enabled: true, mode: "whitelist", count: 5, slots: [
				{ name: "iron-plate", quality: key === "any" ? false : key, comparator: key === "any" ? false : "=" },
				false, false, false, false,
			] });
		}
		const expected = structuredClone(restored.arms[key]);
		if (mode === "changed" && key === "any") expected.slots = restored.arms.normal.slots;
		for (const row of [restored, one("before_validation"), one("validated"),
			...rows.filter(r => ["held", "verified", "released"].includes(r.stage))]) {
			assert.equal(row.id, result.transfer_id);
			assert.equal(row.surface, restored.surface);
			assert.deepEqual(row.arms[key], row === restored ? restored.arms[key] : expected);
			assert.deepEqual(row.chests[key], { input, output, holding }, row.stage + " " + key);
		}
	}
	if (mode === "control") {
		assert.equal(comparison.deleted, true);
		for (const key of keys) assert.equal(comparison.comparison[key].preserved, true, key);
		return;
	}
	assert.equal(comparison.deleted, false, mode + " allowed source deletion");
	assert.equal(deletion.absent, true);
	assert.equal(v.success, false);
	assert.equal(v.failedStage, "entities");
	assert.equal(v.measurementAvailable, mode !== "unreadable");
	assert.match(v.mismatchDetails, /Inserter filters on inserter/);
	assert.match(v.mismatchDetails, mode === "changed" ? /slot 1 live quality differs/ :
		/get_filter\(1\) failed: .*injected filter read failure/);
}

export function compareFilters({ result, ownership, deletion, refusal }, rows) {
	const select = stage => rows.filter(r => r.stage === stage);
	function one(stage) {
		assert.equal(select(stage).length, 1, stage);
		return select(stage)[0];
	}
	const original = one("original"), twin = one("twin");
	for (const [start, end] of [[one("sourceStart"), original], [one("residentStart"), twin]]) {
		baseline(end);
		assert.ok(end.tick - start.tick >= windowTicks);
		for (const key of keys) {
			assert.deepEqual(start.arms[key].settings, end.arms[key].settings);
			assert.deepEqual(start.arms[key].input, counts([...grades, "copper"], 1));
			assert.deepEqual(start.arms[key].output, counts([], 0));
		}
	}
	const verdict = refusal ? undefined : one("validated");
	if (verdict) {
		assert.equal(typeof verdict.success, "boolean");
		assert.equal(verdict.success, result.validation_success);
		assert.ok(settled(ownership, !verdict.success));
		assert.equal(ownership.index, original.index);
		assert.equal(ownership.transfer, result.transfer_id);
		assert.equal(verdict.id, result.transfer_id);
	}
	const sameOwner = (a, b) => {
		for (const field of ["index", "name", "surface", "hub"]) assert.equal(a[field], b[field]);
	};
	const unchanged = (a, b) => {
		sameOwner(a, b);
		for (const key of keys) {
			for (const field of ["input", "output", "settings", "holding", "active"]) {
				assert.deepEqual(a.arms[key][field], b.arms[key][field]);
			}
		}
	};
	if (refusal || !verdict.success) {
		unchanged(one("retained"), original);
		unchanged(one("resident"), twin);
		for (const stage of ["before_delete", "held", "verified", "released"]) assert.equal(select(stage).length, 0);
		return { deleted: false, reason: refusal?.reason ?? result.validation_result.mismatchDetails };
	}
	const arrival = one("arrival"), after = one("after"), feed = one("feed");
	assert.equal(deletion.gone, true);
	assert.equal(deletion.index, original.index);
	assert.equal(deletion.surface, original.surface);
	assert.equal(deletion.uid, one("before_delete").id.split("_").at(-1) + ":" + original.hub);
	assert.equal(ownership.from.locked, false);
	assert.equal(ownership.to.platform, arrival.index);
	assert.notEqual(arrival.surface, twin.surface);
	assert.ok(result.transfer_id.endsWith(":" + one("before_delete").id));
	assert.equal(one("before_delete").id, one("encoded").id);
	assert.ok(select("verified").length > 0);
	assert.ok(after.tick - feed.tick >= windowTicks && arrival.tick > one("released").tick);
	const v = result.validation_result;
	assert.ok(v.success && v.measurementAvailable && v.itemCountMatch && v.destinationHeld);
	assert.deepEqual(v.expectedItemCounts, v.actualItemCounts);
	unchanged(arrival.resident, twin);
	const comparison = {};
	for (const key of keys) {
		const src = original.arms[key].settings, dst = arrival.arms[key].settings;
		configured(arrival.arms[key]);
		assert.deepEqual(twin.arms[key].settings, { ...src, unit: twin.arms[key].settings.unit });
		assert.deepEqual(dst.position, src.position);
		for (const stage of ["before_freeze", "before_delete"]) {
			assert.equal(one(stage).surface, original.surface);
			assert.deepEqual(one(stage).arms[key], src);
		}
		const scan = select("scan").filter(r => r.live.unit === src.unit);
		assert.equal(scan.length, 1);
		assert.deepEqual(scan[0].live, src);
		for (const stage of ["encoded", "decoded"]) {
			const record = one(stage).entities.find(e => e.entity_id === src.unit);
			assert.deepEqual(record.entity_filters, scan[0].filters);
		}
		for (const r of [one("before_validation"), verdict, one("held"), ...select("verified"), one("released")]) {
			assert.equal(r.id, result.transfer_id);
			assert.equal(r.surface, arrival.surface);
			assert.deepEqual(r.arms[key], dst);
		}
		function challenge(first, start, added, end) {
			sameOwner(start, added);
			sameOwner(start, end);
			const a = first.arms[key], b = start.arms[key], c = added.arms[key], d = end.arms[key];
			// A changed filter can move a previously rejected plate as soon
			// as the hold lifts. Account for that before scoring the fresh feed.
			delivered(b, 1);
			assert.deepEqual(c.settings, b.settings);
			assert.deepEqual(d.settings, b.settings);
			assert.deepEqual(c.output, b.output);
			delivered(d, 2);
			const early = [], moved = [];
			for (const q of [...grades, "copper"]) {
				assert.ok(b.output[q] >= a.output[q]);
				if (b.output[q] > a.output[q]) early.push(q);
				assert.equal(c.input[q], b.input[q] + 1);
				const delta = d.output[q] - b.output[q];
				assert.ok(delta === 0 || delta === 1);
				if (delta) moved.push(q);
			}
			return { early, moved };
		}
		const before = delivered(original.arms[key], 1);
		const incoming = challenge(original, arrival, feed, after);
		const resident = challenge(twin, arrival.resident, feed.resident, after.resident);
		assert.deepEqual(resident, { early: [], moved: before });
		if (key === "normal") assert.deepEqual(incoming, resident);
		const preserved = isDeepStrictEqual(src.slots, dst.slots) && isDeepStrictEqual(incoming, resident);
		comparison[key] = { original: src.slots[0], payload: scan[0].filters, arrival: dst.slots[0],
			before, incoming, resident, preserved };
	}
	return { deleted: true, comparison };
}
