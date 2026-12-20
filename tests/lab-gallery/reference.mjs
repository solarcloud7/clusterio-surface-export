import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTS } from "./batch-lifecycle.mjs";
import { observeEngine } from "./engine-observations.mjs";
import { challenge, checkFixture } from "./reference-controls.mjs";
import { decode, readSample, differences, review } from "./reference-diff.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

function record(dir, name, data) {
	writeFileSync(join(dir, name + ".json"), JSON.stringify(data, null, 2) + "\n");
}

function compare(dir, readings, before, after, earlier) {
	const left = readings[before];
	const right = readings[after];
	const key = before + "-vs-" + after;
	const changes = [];
	const summary = differences(left, right, row => {
		if (earlier) row.seenBeforeTransfer = earlier.has(row.path);
		changes.push(row);
	});
	record(dir, key, changes);
	console.log(key, summary);
	return { ...summary, file: key + ".json", changes };
}

function capture(cluster, dir, host, targets) {
	const indices = Object.values(targets);
	assert.ok(indices.every(Number.isSafeInteger));
	const result = cluster.lua(host, 'return remote.call("surface_export","gallery_reference",{' + indices.join(",") + '})');
	assert.ok(result.samples, result.error);
	assert.deepEqual(result.witnesses.map(decode), [1 - 2 ** -52, 1 - 2 ** -53, Number.MAX_SAFE_INTEGER]);
	assert.deepEqual(result.samples.map(s => s.index), indices);
	const samples = {};
	for (const [i, key] of Object.keys(targets).entries()) {
		const sample = result.samples[i];
		assert.ok(Number.isSafeInteger(sample.tick));
		const file = cluster.instancePath(host, `script-output/gallery-reference-${sample.index}-${sample.tick}.jsonl`);
		cluster.docker(["cp", HOSTS[host].container + ":" + file, join(dir, key + ".jsonl")]);
		samples[key] = sample;
		console.log(key, sample);
	}
	return samples;
}

async function transfer(cluster, ids, dir, a, b) {
	const marker = cluster.dropMarker(2, "reference");
	console.log(cluster.rcon(1, "/transfer-platform " + a.index + " " + ids[2]));
	const { result } = await cluster.waitForImportResult(2, marker);
	record(dir, "import", result);
	const id = result.transfer_id;
	assert.equal(result.validation_success, true, "Import did not validate. See import.json");
	assert.match(id, new RegExp("^" + ids[1] + ":[A-Za-z0-9_.-]+$"));
	const job = id.split(":")[1];
	const deadline = Date.now() + 60000;
	do {
		const source = cluster.lua(1, `
			local bucket=(storage.surface_export_transfer_receipts or {}).source_deleted
			local receipt=bucket and bucket.records["${job}"]
			return {receipt=receipt and {index=receipt.platform_index,surface=receipt.surface_index,force=receipt.force_name,uid=receipt.platform_uid},
				gone=not game.forces.player.platforms[${a.index}] and not game.surfaces[${a.surface}],
				locked=(storage.locked_platforms or {})[${a.index}]~=nil}
		`.replace(/\s+/g, " "));
		const destination = cluster.lua(2, `
			local id="${id}"
			local bucket=(storage.surface_export_transfer_receipts or {}).destination_live
			local r=bucket and bucket.records[id]
			local twin=game.forces.player.platforms[${b.index}]
			local p=r and game.forces.player.platforms[r.platform_index]
			local lineage=p and (storage.surface_export_lineages or {})[p.index]
			return {receipt=r,held=(storage.destination_holds or {})[id]~=nil,
				twin=twin and twin.surface.index,arrival=p and {index=p.index,surface=p.surface.index,name=p.name},
				matches=lineage and lineage.lineage==r.lineage and lineage.generation==r.generation
					and lineage.hub_unit_number==p.hub.unit_number and lineage.surface_index==p.surface.index}
		`.replace(/\s+/g, " "));
		record(dir, "ownership", { id, source, destination });
		assert.ok(!source.error && !destination.error, source.error || destination.error);
		assert.equal(destination.twin, b.surface);
		const { arrival, receipt } = destination;
		if (source.gone && source.locked === false && source.receipt && arrival && destination.held === false) {
			assert.deepEqual(source.receipt, { index: a.index, surface: a.surface, force: "player", uid: a.uid });
			assert.equal(receipt.transfer_id, id);
			assert.equal(receipt.lineage, a.lineage);
			assert.equal(receipt.generation, a.generation + 1);
			assert.equal(receipt.force_name, "player");
			assert.equal(receipt.surface_index, arrival.surface);
			assert.equal(destination.matches, true);
			assert.notEqual(arrival.index, b.index);
			assert.notEqual(arrival.surface, b.surface);
			console.log("Source deleted, destination released, twin present", id, arrival);
			return arrival;
		}
		await cluster.sleep(500);
	} while (Date.now() < deadline);
	throw new Error("Ownership unknown. See ownership.json");
}

function originals(cluster, host, name) {
	const result = cluster.lua(host, `
		local all={}
		local found
		for _,p in pairs(game.forces.player.platforms) do
			assert(not all[p.name], "ambiguous platform name")
			all[p.name]=p.index
			if p.name==${JSON.stringify(name)} then
				assert(not found)
				local l=storage.surface_export_lineages[p.index]
				local r=storage.source_recovery_identities[p.index]
				for _,entry in ipairs({l,r}) do
					assert(entry.surface_index==p.surface.index and entry.hub_unit_number==p.hub.unit_number)
				end
				found={index=p.index,surface=p.surface.index,hub=p.hub.unit_number,
					lineage=l.lineage,generation=l.generation,uid=r.uid}
			end
		end
		return {platforms=all,subject=found,tick=game.tick,mods=script.active_mods}
	`.replace(/\s+/g, " "));
	assert.ok(result.subject, result.error || "Missing reference platform on Game " + host);
	assert.ok(result.subject.uid && result.subject.lineage && Number.isSafeInteger(result.subject.generation));
	return { ...result, epoch: cluster.recoveryEpoch(host) };
}

export async function runReference(cluster, ids, dir) {
	const fixture = JSON.parse(readFileSync(join(dir, "fixture.json")));
	const name = fixture.platformName;
	const a = originals(cluster, 1, name);
	const b = originals(cluster, 2, name);
	record(dir, "startup", { ids, a, b });
	assert.notEqual(ids[1], ids[2]);
	assert.notEqual(a.epoch, b.epoch);
	assert.deepEqual(a.mods, b.mods);
	assert.deepEqual(a.mods, fixture.mods);
	assert.equal(a.mods.base, loadIndex().application_version);
	assert.deepEqual(a.platforms, fixture.platforms);
	assert.deepEqual(a.platforms, b.platforms);
	for (const field of ["hub", "surface", "index"]) assert.equal(a.subject[field], b.subject[field]);
	assert.notEqual(a.subject.uid, b.subject.uid);
	assert.notEqual(a.subject.lineage, b.subject.lineage);
	console.log("Same archive on both instances", fixture.sha256, name, a.subject, "ticks", a.tick, b.tick);
	const report = {};
	const samples = {};
	function save(status) {
		const counts = Object.fromEntries(Object.entries(report).map(([key, { changes, ...stats }]) => [key, stats]));
		record(dir, "comparison", { status, report: counts, samples });
	}
	try {
		Object.assign(samples, {
			...capture(cluster, dir, 1, { sourceEarly: a.subject.index }),
			...capture(cluster, dir, 2, { twinEarly: b.subject.index }),
			...capture(cluster, dir, 2, { twin: b.subject.index }),
			...capture(cluster, dir, 1, { original: a.subject.index }),
		});
		record(dir, "samples", samples);
		assert.ok(samples.original.tick > samples.sourceEarly.tick && samples.twin.tick > samples.twinEarly.tick);
		const readings = {};
		for (const [key, sample] of Object.entries(samples)) {
			assert.equal(sample.surface, a.subject.surface);
			readings[key] = readSample(dir, key, sample);
			checkFixture(readings[key], fixture);
		}
		report.sourceDrift = compare(dir, readings, "sourceEarly", "original");
		report.twinDrift = compare(dir, readings, "twinEarly", "twin");
		report.startingDifferences = compare(dir, readings, "original", "twin");
		const earlier = new Set(Object.values(report).flatMap(r => r.changes.map(c => c.path)));
		delete readings.sourceEarly;
		delete readings.twinEarly;
		save("Awaiting transfer");
		let arrival;
		try {
			arrival = await transfer(cluster, ids, dir, a.subject, b.subject);
		} catch (error) {
			const state = { error: error.message };
			for (const host of [1, 2]) {
				try {
					state[host] = cluster.lua(host, `
						local all={}
						for _,p in pairs(game.forces.player.platforms) do all[p.name]=p.index end
						return {platforms=all, tick=game.tick, locks=table_size(storage.locked_platforms or {}),
							holds=table_size(storage.destination_holds or {})}
					`.replace(/\s+/g, " "));
				} catch (failure) { state[host] = { unknown: failure.message }; }
			}
			record(dir, "interrupted", state);
			throw error;
		}
		assert.ok(!Object.values(b.platforms).includes(arrival.index));
		const after = originals(cluster, 2, name);
		assert.deepEqual(after.subject, b.subject);
		assert.deepEqual(after.platforms, { ...b.platforms, [arrival.name]: arrival.index });
		Object.assign(samples, capture(cluster, dir, 2, { reference: b.subject.index, arrival: arrival.index }));
		assert.equal(samples.reference.tick, samples.arrival.tick);
		assert.equal(samples.reference.surface, b.subject.surface);
		assert.equal(samples.arrival.surface, arrival.surface);
		record(dir, "samples", samples);
		for (const key of ["reference", "arrival"]) readings[key] = readSample(dir, key, samples[key]);
		report.resident = compare(dir, readings, "twin", "reference", earlier);
		report.transfer = compare(dir, readings, "original", "arrival", earlier);
		report.sameTick = compare(dir, readings, "reference", "arrival", earlier);
		save("Comparisons recorded. Checking the fixture and controls.");
		checkFixture(readings.arrival, fixture);
		const planChanges = report.transfer.changes.filter(c => c.path.includes("/assembling-machine-3\"].insert_plan"));
		assert.deepEqual(planChanges, [], "Ghost insertion plan changed. See original-vs-arrival.json");
		delete readings.twin;
		delete readings.original;
		delete readings.reference;
		const controls = challenge(cluster, arrival.index, readings.arrival, () => {
			const { altered } = capture(cluster, dir, 2, { altered: arrival.index });
			assert.equal(altered.surface, arrival.surface);
			assert.ok(altered.tick > samples.arrival.tick);
			samples.altered = altered;
			return readSample(dir, "altered", altered);
		});
		record(dir, "controls", controls);
		const engine = await observeEngine(cluster);
		record(dir, "engine", engine);
		assert.equal(engine.engine, a.mods.base, engine.unknown);
		assert.equal(engine.unknown, undefined, engine.unknown);
		assert.ok(engine.turret?.relative_turret_orientation?.after && engine.numbers?.maxSafe?.native?.decoded,
			"Missing engine readbacks. See engine.json");
		const deadline = Date.now() + 30000;
		let trial;
		do {
			trial = cluster.lua(1, 'return remote.call("surface_export","gallery_crafting")');
			record(dir, "crafting", trial);
			if (trial.done || trial.unknown || trial.error) break;
			await cluster.sleep(1000);
		} while (Date.now() < deadline);
		assert.equal(trial.done, true, trial.unknown || trial.error || "Incomplete crafting observation");
		save("Measurements complete. Differences and unknowns require review.");
		writeFileSync(join(dir, "review.md"), review(report, samples, fixture));
		console.log("Review the measured differences in", join(dir, "review.md"));
	} catch (error) {
		save("Incomplete. " + error.message);
		throw error;
	}
}
