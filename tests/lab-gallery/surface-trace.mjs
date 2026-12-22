import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HOSTS } from "./batch-lifecycle.mjs";
import { traceSites } from "./speaker-trace.mjs";
import { waitForOwnership } from "./transfer-ownership.mjs";

export function stageStarterControls(module) {
	traceSites(module, "surface")("interfaces/remote-interface", [
		["    lifecycle_setup =", "    gallery_starter = surfaceTrace.starter,", true],
	]);
}

// Only the disposable control run has gallery_starter. Leave the two banked
// ships untouched and use the standard transfer and receipt checks throughout.
export function surfaceControls(cluster, dir) {
	const report = { worlds: {}, trials: [] };
	const save = () => writeFileSync(join(dir, "surface-controls.json"), JSON.stringify(report, null, 2) + "\n");
	function census(stage) {
		const worlds = report.worlds[stage] = {};
		for (const host of [1, 2]) {
			const observed = cluster.lua(host, `
				local platforms={}
				for _,p in pairs(game.forces.player.platforms) do
					local s=assert(p.surface)
					assert(not platforms[p.name])
					platforms[p.name]={index=p.index,surface=s.index,hub=p.hub.unit_number,
						pressure=s.get_property("pressure"),ignore=s.ignore_surface_conditions,
						burners=s.count_entities_filtered{name="burner-inserter"}}
				end
				return {tick=game.tick,mods=script.active_mods,platforms=platforms}
			`.replace(/\s+/g, " "));
			assert.ok(observed.platforms, observed.error);
			for (const platform of Object.values(observed.platforms)) {
				assert.equal(typeof platform.ignore, "boolean");
				assert.ok(Number.isFinite(platform.pressure) && Number.isSafeInteger(platform.burners));
			}
			worlds[host] = observed;
		}
		save();
	}
	async function trial(destination, scripted) {
		const label = scripted ? "existing" : "starter";
		const t = { label, scripted };
		report.trials.push(t);
		function read(key, host, action, owner) {
			const name = owner?.name ?? `Gallery-${label}-${host}`;
			const row = cluster.lua(host, `return remote.call("surface_export","gallery_starter","${action}",${owner?.index ?? 0},"${name}",${scripted})`);
			t[key] = row;
			save();
			assert.equal(row.name, name, row.error);
			assert.equal(typeof row.ignore, "boolean");
			assert.ok(Number.isFinite(row.pressure));
			if (scripted) {
				for (const field of ["unit", "input", "output", "remaining", "heat", "wood"]) {
					assert.ok(Number.isFinite(row.arm[field]), key + " missing " + field);
				}
			}
			if (owner) {
				assert.equal(row.index, owner.index);
				if (owner.surface !== undefined) assert.equal(row.surface, owner.surface);
				if (owner.hub !== undefined) assert.equal(row.hub, owner.hub);
			}
			return row;
		}
		async function settled(key, host, owner, count) {
			const deadline = Date.now() + 20000;
			do {
				const row = read(key, host, "read", owner);
				if (!scripted || (row.arm.output === count && !row.arm.holding &&
					row.arm.hand.x === row.arm.pickup.x && row.arm.hand.y === row.arm.pickup.y)) return row;
				await sleep(500);
			} while (Date.now() < deadline);
			assert.fail(key + " did not settle at pickup after delivering " + count + " plate(s)");
		}
		const a = read("sourceStart", 1, "start");
		const b = read("residentStart", 2, "start");
		for (const row of [a, b]) {
			assert.equal(row.starterEntities, 1);
			assert.equal(row.starterBurners, 0);
		}
		const original = await settled("original", 1, a, 1);
		const twin = await settled("twin", 2, b, 1);
		t.result = await cluster.transfer(1, a.index, destination, "surface-" + label);
		save();
		t.ownership = await waitForOwnership(cluster, {
			source: 1, destination: 2, index: a.index, name: a.name, result: t.result,
		});
		const arrival = read("arrival", 2, "build", { name: a.name, index: t.ownership.to.platform });
		const resident = read("resident", 2, "build", b);
		assert.notEqual(arrival.surface, resident.surface);
		for (const row of [a, b, arrival, resident]) {
			assert.deepEqual(row.builds.inserter, { name: "inserter", position: { x: 4.5, y: -3.5 }, returned: 1, observed: 1 });
			assert.ok([0, 1].includes(row.builds["burner-inserter"].observed));
		}
		for (const row of [a, b, original, twin, arrival, resident]) {
			assert.equal(row.tiles, 100);
			assert.equal(row.pressure, 0);
		}
		if (scripted) {
			assert.equal(original.arm.unit, a.arm.unit);
			assert.equal(twin.arm.unit, b.arm.unit);
			for (const row of [original, twin, arrival, resident]) {
				assert.equal(row.burners, 1);
				assert.equal(row.arm.input, 0);
				assert.equal(row.arm.output, 1);
				assert.equal(row.arm.holding, false);
			}
			assert.deepEqual(resident.arm, twin.arm);
			// Compare both stores, without requiring this run's deficit on future builds.
			const energy = arm => arm.remaining + arm.heat;
			t.energyDifference = energy(original.arm) - energy(arrival.arm);
			for (const field of ["name", "quality", "position", "direction", "left", "right", "pickup", "drop", "active", "wood", "fuel"]) {
				assert.deepEqual(arrival.arm[field], original.arm[field], field);
			}
			for (const [key, owner] of [["arrivalFeed", arrival], ["residentFeed", resident]]) {
				const feed = read(key, 2, "feed", owner);
				assert.deepEqual(feed.arm, { ...owner.arm, input: 1 });
			}
			for (const [key, owner] of [["arrivalDone", arrival], ["residentDone", resident]]) {
				const done = await settled(key, 2, owner, 2);
				assert.equal(done.arm.unit, owner.arm.unit);
				assert.equal(done.arm.output, 2);
				assert.equal(done.arm.input, 0);
				assert.equal(done.arm.holding, false);
			}
			t.energyDifferenceAfterDelivery = energy(t.residentDone.arm) - energy(t.arrivalDone.arm);
			console.log("Burner energy difference (J) on arrival and after delivery", t.energyDifference, t.energyDifferenceAfterDelivery);
		}
		t.complete = true;
		save();
		console.log("Surface control", label, "source and arrival ignore", original.ignore, arrival.ignore);
	}
	return { census, trial };
}

export function stageSurfaceTrace(module) {
	const instrument = traceSites(module, "surface");
	instrument("interfaces/remote-interface", [["    lifecycle_setup =", "    gallery_surface = surfaceTrace.probe,", true]]);
	instrument("utils/surface-lock", [
		['local frozen_states, frozen_count, burner_heat = freeze_entities(surface, lock_opts ~= nil and lock_opts.kind == "transfer")',
			'    if lock_opts and lock_opts.kind == "transfer" then surfaceTrace.observe(platform, "before_freeze") end', true],
	]);
	instrument("interfaces/remote/delete-platform-for-transfer", [
		["  local ok, deleted = pcall(function() return GameUtils.delete_platform(platform) end)",
			'  surfaceTrace.observe(platform, "before_delete", expected_job_id)', true],
	]);
	instrument("core/import-pipeline", [
		["local created_platform_index = new_platform.index",
			'  surfaceTrace.observe(new_platform, "created", transfer_id)'],
		["new_platform.apply_starter_pack()",
			'  surfaceTrace.observe(new_platform, "starter", transfer_id)'],
	]);
	instrument("core/import-completion", [
		["local success, result = TransferValidation.validate_import(",
			'    surfaceTrace.observe(job.target_platform, "before_validation", job.transfer_id)', true],
		['PhaseProfiler.stop(job.job_id, "validation")',
			'    surfaceTrace.observe(job.target_platform, "validated", job.transfer_id, success)'],
		["result.destinationHeld = true",
			'    surfaceTrace.observe(job.target_platform, "held", job.transfer_id)'],
	]);
	instrument("core/destination-hold", [
		['if not platform.hidden then return false, "Destination hold visibility changed" end',
			'  surfaceTrace.observe(platform, "verified", transfer_id)'],
		['Receipts.put("destination_live", transfer_id, {',
			'  surfaceTrace.observe(platform, "released", transfer_id)', true],
	]);
}

export function surfaceTrace(cluster, dir) {
	function probe(host, index, stage, reverse = false, expected) {
		assert.ok(Number.isSafeInteger(index));
		const reference = expected ? `helpers.json_to_table([[${JSON.stringify(expected)}]])` : "nil";
		const result = cluster.lua(host,
			`return remote.call("surface_export","gallery_surface",${index},"${stage}",${reverse},${reference})`);
		assert.equal(result.done, true, result.unknown || result.error);
		return result.placement;
	}
	function collect() {
		const rows = [];
		for (const [host, world] of [[1, "source"], [2, "destination"]]) {
			const file = cluster.instancePath(host, "script-output/gallery-surface.jsonl");
			const path = join(dir, "surface-" + world + ".jsonl");
			cluster.docker(["cp", HOSTS[host].container + ":" + file, path]);
			rows.push(...readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)));
		}
		const result = reviewSurfaceTrace(rows, dir);
		writeFileSync(join(dir, "surface-comparison.json"), JSON.stringify(result, null, 2) + "\n");
		console.log("Surface conditions", result.comparison);
	}
	return { probe, collect };
}

export function reviewSurfaceTrace(rows, dir) {
	const json = key => JSON.parse(readFileSync(join(dir, key + ".json")));
	const ownership = json("ownership"), samples = json("samples"), result = json("import");
	const one = key => {
		const matches = rows.filter(r => r.stage === key);
		assert.equal(matches.length, 1, key);
		return matches[0];
	};
	assert.ok(result.validation_success && ownership.source.gone && ownership.destination.matches);
	assert.equal(result.transfer_id, ownership.id);
	assert.equal(ownership.destination.receipt.transfer_id, ownership.id);
	assert.equal(one("released").tick, ownership.destination.receipt.tick);
	assert.equal(one("validated").success, true);
	assert.ok(one("original").tick <= samples.sourceEarly.tick && one("twin").tick <= samples.twinEarly.tick);
	assert.ok(samples.original.tick <= one("before_freeze").tick && one("before_freeze").tick <= one("before_delete").tick);
	assert.ok(ownership.id.endsWith(":" + one("before_delete").id));
	const verified = rows.filter(r => r.stage === "verified");
	assert.ok(verified.length >= 2 && verified.every(r => r.id === ownership.id && r.hidden));
	assert.ok(one("held").hidden && verified[0].tick >= one("held").tick && verified.at(-1).tick <= one("released").tick);
	for (const key of ["created", "starter", "before_validation", "validated", "held", "released"]) {
		assert.equal(one(key).id, ownership.id);
	}
	for (const r of rows) {
		assert.equal(r.unknown, undefined, r.unknown);
		const owner = ["original", "before_freeze", "before_delete"].includes(r.stage) ? samples.original
			: r.stage.startsWith("resident") || r.stage === "twin" ? samples.twin : samples.arrival;
		assert.equal(r.index, owner.index);
		if (r.stage === "created") {
			assert.equal(typeof r.hasSurface, "boolean");
			continue;
		}
		assert.equal(r.surface, owner.surface);
		assert.equal(typeof r.ignore, "boolean");
		assert.ok(Number.isFinite(r.pressure));
		if (r.stage === "starter") continue;
		assert.equal(r.tile, "space-platform-foundation");
		assert.deepEqual(r.position, { x: 19.5, y: 4.5 });
		assert.equal(r.occupants, 0);
		for (const name of ["burner-inserter", "inserter"]) {
			for (const mode of ["manual", "manual_ghost", "blueprint_ghost", "ghost_revive", "script"]) {
				assert.equal(typeof r.checks[name][mode], "boolean");
			}
		}
	}
	const placement = r => ({ ignore: r.ignore, pressure: r.pressure,
		burner: r.checks["burner-inserter"].blueprint_ghost, electric: r.checks.inserter.blueprint_ghost });
	const original = placement(one("original"));
	for (const stage of ["before_freeze", "before_delete"]) assert.deepEqual(placement(one(stage)), original);
	for (const r of [one("before_validation"), one("held"), ...verified]) {
		assert.deepEqual(r.comparison.source, original);
		const changed = {};
		for (const [key, destination] of Object.entries(placement(r))) {
			if (original[key] !== destination) changed[key] = { source: original[key], destination };
		}
		assert.deepEqual(r.comparison.changed, changed);
	}
	const comparison = {};
	for (const key of ["original", "twin", "resident", "arrival", "resident_flipped", "resident_restored", "arrival_flipped", "arrival_restored"]) {
		const row = one(key);
		assert.deepEqual(row.conditions, one("original").conditions);
		assert.equal(row.conditions.inserter.count, 0);
		assert.equal(row.conditions["burner-inserter"].count, 1);
		const condition = row.conditions["burner-inserter"].entries[0];
		assert.equal(condition.property, "pressure");
		assert.equal(condition.actual, row.pressure);
		assert.ok(row.pressure < condition.min);
		for (const name of ["burner-inserter", "inserter"]) {
			const build = row.builds[name];
			assert.ok([0, 1].includes(build.observed) && build.returned === build.observed);
			if (build.observed) {
				assert.equal(build.name, name);
				assert.deepEqual(build.position, row.position);
			}
		}
		assert.equal(row.builds.inserter.observed, 1, "unrestricted control " + key);
		comparison[key] = { ignore: row.ignore, burner: row.builds["burner-inserter"].observed,
			electric: row.builds.inserter.observed };
	}
	for (const key of ["arrival", "resident"]) {
		const a = one(key), b = one(key + "_flipped"), c = one(key + "_restored");
		assert.ok(a.tick === b.tick && b.tick === c.tick && a.tick > one("released").tick);
		assert.equal(b.ignore, !a.ignore);
		assert.equal(c.ignore, a.ignore);
		assert.deepEqual(a.checks, c.checks);
		assert.deepEqual(a.builds, c.builds);
	}
	return { transfer: ownership.id, comparison, preDeletion: verified[0].comparison, rows };
}
