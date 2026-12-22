import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTS } from "./batch-lifecycle.mjs";
import { observeEngine } from "./engine-observations.mjs";
import { residentNames } from "./name-tags.mjs";
import { verifyHubDelivery } from "./hub-delivery.mjs";
import { speakerCircuit } from "./speaker-circuit.mjs";
import { collectBurnerTrace } from "./burner-trace.mjs";
import { surfaceTrace } from "./surface-trace.mjs";
import { observeHands } from "./hand-trace.mjs";
import { observeFilters } from "./filter-trace.mjs";
import { compareHistory } from "./reference-history.mjs";
import { challenge, checkFixture, earlierReading } from "./reference-controls.mjs";
import {
	challengeSignals, checkSignalOriginals, checkSignalTransfer, compareSignals, observeSignals, seedSignals,
	checkPlayback, readPlayback,
} from "./signal-controls.mjs";
import { apiMember, decode, readSample, differences, review } from "./reference-diff.mjs";
import { inspectSample, coverageRecord, coverageReview } from "./reference-evidence.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";
import { loadTriage } from "../../tools/tests/testkit/coverage.mjs";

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
		row.member = apiMember(row.path, left, right);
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

async function requestTransfer(cluster, ids, dir, a) {
	const result = await cluster.transfer(1, a.index, ids[2], "reference");
	record(dir, "import", result);
	assert.match(result.transfer_id, new RegExp("^" + ids[1] + ":[A-Za-z0-9_.-]+$"));
	return result;
}

async function transfer(cluster, ids, dir, a, b) {
	const result = await requestTransfer(cluster, ids, dir, a);
	const id = result.transfer_id;
	assert.equal(result.validation_success, true, "Import did not validate. See import.json");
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
		local surfaces={}
		for _,s in pairs(game.surfaces) do surfaces[s.name]=s.index end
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
		local receipts=storage.surface_export_transfer_receipts or {}
		return {platforms=all,surfaces=surfaces,subject=found,tick=game.tick,mods=script.active_mods,
			deleted=table_size((receipts.source_deleted or {}).records or {}),
			released=table_size((receipts.destination_live or {}).records or {})}
	`.replace(/\s+/g, " "));
	assert.ok(result.subject, result.error || "Missing reference platform on Game " + host);
	assert.ok(result.subject.uid && result.subject.lineage && Number.isSafeInteger(result.subject.generation));
	return { ...result, epoch: cluster.recoveryEpoch(host) };
}

function tagOwners(cluster, host, index, expected) {
	const owners = cluster.lua(host, `
		local surface=game.forces.player.platforms[${index}].surface
		local function read(name,x,y)
			local found=surface.find_entities_filtered{name=name,position={x,y},radius=0.1}
			assert(#found==1, name)
			local e=found[1]
			return {unit=e.unit_number,tag=e.name_tag,owns=e.name_tag~=nil and game.get_entity_by_tag(e.name_tag)==e}
		end
		return {wall=read("stone-wall",6.5,138.5),loader=read("express-loader",146.5,69)}
	`.replace(/\s+/g, " "));
	for (const key of ["wall", "loader"]) {
		assert.ok(Number.isSafeInteger(owners[key]?.unit), owners.error || "Missing " + key);
		assert.equal(owners[key].tag, expected[key]);
		assert.equal(owners[key].owns, true);
	}
	return owners;
}

async function verifyTagRefusal(cluster, ids, dir, fixture, a, b) {
	const readPair = () => ({
		source: tagOwners(cluster, 1, a.subject.index, fixture.readings),
		resident: tagOwners(cluster, 2, b.subject.index, fixture.readings),
	});
	const before = readPair();
	const result = await requestTransfer(cluster, ids, dir, a.subject);
	assert.equal(result.validation_success, false, "Expected refusal on identical tags");
	const verdict = result.validation_result;
	assert.equal(verdict.failedStage, "entities");
	assert.equal(verdict.measurementAvailable, true);
	assert.ok(!verdict.cleanup_failed && !verdict.destinationPreserved);
	assert.match(verdict.mismatchDetails, /^LuaEntity\.name_tag on (stone-wall #\d+ collision: reference-wall|express-loader #\d+ collision: reference-loader) belongs to another entity$/);
	const rollback = await verifyRollback(cluster, fixture, a, b);
	const after = readPair();
	record(dir, "comparison", { id: result.transfer_id, reason: verdict.mismatchDetails, before, after, rollback });
	assert.deepEqual(after, before);
	console.log("Tag collision refused. Both original tag owners preserved on each platform. Copy discarded.");
}

async function verifySpeakerRefusals(cluster, ids, dir, fixture, a, b) {
	const setup = seedSignals(cluster, a.subject.index, b.subject.index);
	function read(host, subject, name) {
		const result = cluster.lua(host, `
			local surface=game.forces.player.platforms[${subject.index}].surface
			local found=surface.find_entities_filtered{name="programmable-speaker"}
			assert(#found==1)
			local e=found[1]
			return {unit=e.unit_number,surface=surface.index,parameters=e.parameters,alert=e.alert_parameters}
		`.replace(/\s+/g, " "));
		assert.equal(result.surface, subject.surface, result.error);
		assert.ok(Number.isSafeInteger(result.unit));
		assert.equal(result.parameters.volume_signal_id.name, name);
		assert.equal(result.parameters.volume_controlled_by_signal, true);
		return result;
	}
	const pair = () => ({ source: read(1, a.subject, "signal-C"), resident: read(2, b.subject, "signal-F") });
	for (const field of ["volume_signal_id", "volume_controlled_by_signal"]) {
		const fault = join(dir, field);
		mkdirSync(fault);
		const before = pair();
		record(fault, "baseline", { setup, before });
		const armed = cluster.lua(2, `storage.sx_speaker_observed=nil storage.sx_speaker_fault="${field}" return {armed=storage.sx_speaker_fault}`);
		assert.equal(armed.armed, field);
		const result = await requestTransfer(cluster, ids, fault, a.subject);
		const observed = cluster.lua(2, "return storage.sx_speaker_observed or {}");
		record(fault, "injection", observed);
		assert.equal(result.validation_success, false);
		const verdict = result.validation_result;
		const rollback = await verifyRollback(cluster, fixture, a, b);
		const after = pair();
		record(fault, "comparison", { id: result.transfer_id, reason: verdict.mismatchDetails, before, observed, after, rollback });
		assert.equal(observed.id, result.transfer_id);
		assert.equal(observed.field, field);
		assert.notEqual(observed.surface, before.resident.surface);
		assert.deepEqual(observed.before, before.source.parameters);
		const damaged = { ...observed.before };
		if (field === "volume_signal_id") delete damaged.volume_signal_id;
		else damaged.volume_controlled_by_signal = false;
		assert.equal(observed.unset, field === "volume_signal_id");
		assert.deepEqual(observed.after, damaged);
		assert.equal(verdict.failedStage, "entities");
		assert.equal(verdict.measurementAvailable, true);
		assert.ok(!verdict.cleanup_failed && !verdict.destinationPreserved);
		assert.ok(verdict.mismatchDetails.startsWith(
			`LuaEntity.parameters.${field} on programmable-speaker #${before.source.unit} differs: source=`), verdict.mismatchDetails);
		assert.deepEqual(after, before);
		console.log("Refused loss of", field, "source intact and unlocked, resident unchanged, copy discarded");
	}
}

async function verifyRollback(cluster, fixture, a, b) {
	const deadline = Date.now() + 60000;
	const rollback = {};
	for (const [host, initial] of [[1, a], [2, b]]) {
		let state = cluster.preflightState(host);
		while ((state.jobs || state.locks || state.holds) && Date.now() < deadline) {
			await cluster.sleep(500);
			state = cluster.preflightState(host);
		}
		cluster.assertLeaseClean(host, state, "after refused transfer");
		assert.equal(state.tombstones, 0);
		const current = originals(cluster, host, fixture.platformName);
		assert.equal(current.deleted, 0);
		assert.equal(current.released, 0);
		for (const field of ["subject", "platforms", "surfaces", "epoch"]) assert.deepEqual(current[field], initial[field]);
		rollback[host] = { state, current };
	}
	return rollback;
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
	if (!fixture.distinctResidentTags) await verifyTagRefusal(cluster, ids, dir, fixture, a, b);
	// Give the resident distinct labels before any transfer intended to pass the tag check.
	const resident = { ...fixture, readings: { ...fixture.readings, ...residentNames } };
	const sourceTags = tagOwners(cluster, 1, a.subject.index, fixture.readings);
	const originalTags = tagOwners(cluster, 2, b.subject.index, fixture.readings);
	const setup = cluster.lua(2, `
		for _,key in ipairs({"wall","loader"}) do
			local e=game.get_entity_by_tag("reference-"..key)
			assert(e and e.surface.index==${b.subject.surface} and not game.get_entity_by_tag("resident-"..key))
			e.name_tag="resident-"..key
		end
		return {ok=true}
	`.replace(/\s+/g, " "));
	assert.equal(setup.ok, true, setup.error);
	const residentTags = tagOwners(cluster, 2, b.subject.index, resident.readings);
	for (const key of ["wall", "loader"]) assert.equal(residentTags[key].unit, originalTags[key].unit);
	if (!fixture.distinctResidentTags) {
		// Reuse the collision worlds. Keep pad setup and extra cargo out of the pristine comparison.
		await verifySpeakerRefusals(cluster, ids, dir, fixture, a, b);
		const delivery = join(dir, "delivery");
		mkdirSync(delivery);
		const circuit = speakerCircuit(cluster, a.subject, b.subject, data => record(delivery, "speaker-circuit", data));
		const arrival = await verifyHubDelivery(cluster, a.subject.index, {
			save: (name, data) => record(delivery, name, data),
			reject: async name => {
				const fault = join(delivery, name);
				mkdirSync(fault);
				const result = await requestTransfer(cluster, ids, fault, a.subject);
				assert.equal(result.validation_success, false);
				record(fault, "rollback", await verifyRollback(cluster, fixture, a, b));
				return result.validation_result;
			},
			deliver: async () => {
				await circuit.beforeTransfer();
				return transfer(cluster, ids, delivery, a.subject, b.subject);
			},
		});
		return circuit.afterDelivery(arrival);
	}
	const report = {};
	const hands = process.env.SX_GALLERY_HAND_TRACE === "1";
	const filters = process.env.SX_GALLERY_FILTER_TRACE === "1";
	async function inserterTrials() {
		if (hands) await observeHands(cluster, ids, dir);
		if (filters) await observeFilters(cluster, ids, dir);
	}
	const surface = process.env.SX_GALLERY_SURFACE_TRACE === "1" && surfaceTrace(cluster, dir);
	const samples = {};
	const snapshots = {};
	const source = JSON.parse(readFileSync(join(dir, "../verification.json"))).source;
	function save(status, complete = false) {
		const counts = Object.fromEntries(Object.entries(report).map(([key, { changes, ...stats }]) => [key, stats]));
		record(dir, "comparison", { status, complete, report: counts, samples });
	}
	try {
		const setupSignals = seedSignals(cluster, a.subject.index, b.subject.index);
		record(dir, "signal-setup", setupSignals);
		if (surface) {
			const placement = surface.probe(1, a.subject.index, "original");
			surface.probe(2, b.subject.index, "twin", false, placement);
		}
		Object.assign(samples, {
			...capture(cluster, dir, 1, { sourceEarly: a.subject.index }),
			...capture(cluster, dir, 2, { twinEarly: b.subject.index }),
			...capture(cluster, dir, 2, { twin: b.subject.index }),
			...capture(cluster, dir, 1, { original: a.subject.index }),
		});
		record(dir, "samples", samples);
		assert.ok(samples.original.tick > samples.sourceEarly.tick && samples.twin.tick > samples.twinEarly.tick);
		const readings = {};
		const signals = {};
		const playback = {};
		for (const [key, sample] of Object.entries(samples)) {
			assert.equal(sample.surface, a.subject.surface);
			readings[key] = inspectSample(dir, key, sample, snapshots);
			signals[key] = observeSignals(sample, readings[key]);
			playback[key] = readPlayback(readings[key]);
			try {
				checkFixture(readings[key], key.startsWith("twin") ? resident : fixture, earlierReading(key, samples, readings));
			} catch (error) {
				// No transfer has started. The fresh inserter platforms are independent
				// of this fixture, even if a perishable has already spoiled.
				if (hands || filters) {
					console.error(error.message);
					await inserterTrials();
				}
				throw error;
			}
		}
		report.sourceDrift = compare(dir, readings, "sourceEarly", "original");
		report.twinDrift = compare(dir, readings, "twinEarly", "twin");
		report.startingDifferences = compare(dir, readings, "original", "twin");
		checkSignalOriginals(signals, setupSignals);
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
		// Preserve the surface trace before an unrelated fixture assertion
		// can stop the run. Both independent snapshots are already on disk.
		if (surface) {
			surface.probe(2, b.subject.index, "resident", true);
			surface.probe(2, arrival.index, "arrival", true);
			surface.collect();
		}
		for (const key of ["reference", "arrival"]) {
			readings[key] = inspectSample(dir, key, samples[key], snapshots);
			signals[key] = observeSignals(samples[key], readings[key]);
			playback[key] = readPlayback(readings[key]);
		}
		const coverage = coverageRecord(source, snapshots);
		record(dir, "coverage", coverage);
		report.resident = compare(dir, readings, "twin", "reference", earlier);
		report.transfer = compare(dir, readings, "original", "arrival", earlier);
		report.sameTick = compare(dir, readings, "reference", "arrival", earlier);
		const comparisons = compareSignals(signals);
		record(dir, "signal-transfer", { setup: setupSignals, baseline: signals, comparisons, playback });
		for (const row of comparisons) console.log(row.after, row.field, row.first, row.last, row.status);
		// Preserve intermediate readings before the deliberate fidelity assertion
		// can stop this disposable run. Keep each world's clock separate.
		if (process.env.SX_GALLERY_SPEAKER_TRACE === "1") {
			for (const [host, world] of [[1, "source"], [2, "destination"]]) {
				const file = cluster.instancePath(host, "script-output/gallery-speaker.jsonl");
				cluster.docker(["cp", HOSTS[host].container + ":" + file, join(dir, "speaker-" + world + ".jsonl")]);
			}
		}
		checkSignalTransfer(signals, setupSignals);
		checkPlayback(playback);
		save("Comparisons recorded. Checking the fixture and controls.");
		// Preserve the independent inserter trials even if a perishable in the
		// captured fixture has already changed. Still check both frozen maps.
		await inserterTrials();
		// Check the frozen maps now. Preserve failures while collecting the
		// independent signal controls on the already released copy.
		function signalControls() {
			challengeSignals(cluster, arrival.index, dir, signals,
				key => capture(cluster, dir, 2, { [key]: arrival.index })[key],
				data => record(dir, "signals", data));
		}
		try {
			checkFixture(readings.arrival, fixture, earlierReading("arrival", samples, readings));
			checkFixture(readings.reference, resident, earlierReading("reference", samples, readings));
		} catch (error) {
			try { signalControls(); }
			catch (controlError) { console.error("Signal controls also failed", controlError); }
			throw error;
		}
		const residentAfter = tagOwners(cluster, 2, b.subject.index, resident.readings);
		const arrivedTags = tagOwners(cluster, 2, arrival.index, fixture.readings);
		record(dir, "tags", { sourceTags, residentTags, residentAfter, arrivedTags });
		assert.deepEqual(residentAfter, residentTags);
		const planChanges = report.transfer.changes.filter(c => c.path.includes("/assembling-machine-3\"].insert_plan"));
		assert.deepEqual(planChanges, [], "Ghost insertion plan changed. See original-vs-arrival.json");
		const history = compareHistory(dir, fixture, readings, report);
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
		signalControls();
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
		const burner = process.env.SX_GALLERY_BURNER_TRACE === "1";
		if (burner) await collectBurnerTrace(cluster, dir, b.subject.index);
		save("Measurements complete. Differences and unknowns require review.", true);
		writeFileSync(join(dir, "review.md"), review(report, samples, fixture, history,
			new Map(loadTriage().map(e => [e.class + "." + e.attribute, e]))) + coverageReview(coverage) +
			(hands ? "\n[Occupied hands](hands.json) records preservation separately from validation and source deletion.\n" : "") +
			(filters ? "\n[Inserter filters](filters.json) compares filter slots, actual deliveries and ownership. " +
				"Check refusals for a [changed slot](filters-changed.json), [failed arrival read](filters-unreadable.json) " +
				"and [failed source read](filters-source.json).\n" : "") +
			(surface ? "\n[Surface conditions](surface-comparison.json) compares placement before transfer, during hold and after release.\n" : "") +
			(burner ? "\n[Burner trace](burner-comparison.json) compares both originals, restoration, release and arm movement with separate controls.\n" : "") +
			"\n[Wired speaker](collision/delivery/speaker-circuit.json) records the two original circuits, " +
			"their inputs and trigger response after delivery, and the destination save and reload. " +
			"Audio requires the separate full client check.\n" +
			"\n[Signal transfer](signal-transfer.json) compares the arrival with the source and the resident with its original. " +
			"Both speaker switches were enabled. The decider output, alert icon and volume signals were " +
			"A, B, C on the incoming platform and D, E, F on the resident before and after transfer.\n\n" +
			"[Signal controls](signals.json) compare direct indexing, pairs and Gallery on the same tick. " +
			"Unset fields read nil and were absent from enumeration. All three configured virtual signals were observed " +
			"with the speaker switches both off and on in separate post-release controls.\n");
		console.log("Review the measured differences in", join(dir, "review.md"));
	} catch (error) {
		record(dir, "coverage-incomplete", { source, snapshots, error: error.message });
		save("Incomplete. " + error.message);
		throw error;
	}
}
