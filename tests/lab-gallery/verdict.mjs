import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { rejectionCheckpoints } from "./roundtrip.mjs";
import { settled } from "./transfer-ownership.mjs";
import { validateChest } from "./item-roundtrip.mjs";
import { assertItemLoss, assertScenarios, ScenarioMismatch } from "./item-loss.mjs";
import { checkState, checkStateRefusals, StateMismatch, stateTransfers } from "./state-cases.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import { galleryRoster } from "./roster.mjs";
import requirements from "./requirements.json" with { type: "json" };

const unknown = reason => ({ verification: "unknown", reason });
const key = row => JSON.stringify([row?.property, row?.fixture]);

function compare(contract, rows, pin, stages) {
	if (rows.length > stages.length) return unknown("Duplicate observations");
	let changed;
	for (const [i, row] of rows.entries()) {
		const [stage, host] = stages[i];
		if (row.stage !== stage || row.host !== host || row.engine !== pin || typeof row.value !== "boolean") {
			return unknown("Missing or incompatible reading at " + stage);
		}
		if (row.value !== contract.expected) {
			if (i === 0) return unknown("Unexpected starting value in the source save");
			changed ??= { verification: "failed", reason: `Changed from ${contract.expected} to ${row.value} at ${stage}` };
		}
	}
	if (changed) return changed;
	if (rows.length !== stages.length) return unknown("Incomplete round trip");
	return { verification: "passed", reason: `Kept ${contract.expected} at ${stages.map(([stage]) => stage).join(", ")}` };
}

// Keep the relative order within each fixture. Other fixtures may share the same physical reads.
export function compareProperties(pin, observations, contracts = requirements.properties, stages = requirements.checkpoints) {
	const groups = Map.groupBy(Array.isArray(observations) ? observations : [], key);
	return contracts.map(c => ({ ...c, ...compare(c, groups.get(key(c)) ?? [], pin, stages) }));
}

export function assertRejection(fault) {
	assert.deepEqual(fault?.recovery, { overflow: true, readRefused: true, recoveryRounds: 3 });
	assert.deepEqual(fault.attempts.map(a => a.mode), ["right", "swap", "missing"]);
	assert.equal(fault.mode, "left");
	for (const a of [...fault.attempts, fault]) {
		assert.equal(a.sourceCount, 0, "Unexpected or unmeasured source fault");
		assert.equal(a.count, 1, "Expected one executed fault");
		assert.equal(a.stage, "entities");
		assert.equal(a.available, a.mode !== "missing");
	}
	const [right, swap, missing] = fault.attempts;
	assert.match(right.mismatch, /^burner-inserter at \(-?\d+\.\d, -?\d+\.\d\) differs in its pickup from the right lane: original yes, copy no$/);
	assert.deepEqual(swap.rounds, [3, 7]);
	assert.match(swap.mismatch, /^steel-chest at \(-?\d+\.\d, -?\d+\.\d\) differs in its magazine in slot (47 \(rounds\): original 7, copy 3|48 \(rounds\): original 3, copy 7)$/);
	assert.match(missing.mismatch, /^The magazines of steel-chest at \(-?\d+\.\d, -?\d+\.\d\) could not be read\. The server log gives the reason\.$/);
	assert.match(fault.mismatch, /^burner-inserter at \(-?\d+\.\d, -?\d+\.\d\) differs in its pickup from the left lane: original no, copy yes$/);
}

// The verdict consumes only physical readings, receipt observations and fixture expectations.
export function galleryVerdict(data, pin, negative = false) {
	const stages = negative ? rejectionCheckpoints : requirements.checkpoints;
	if (negative) {
		try { assertRejection(data?.fault); }
		catch (error) { return unknown("Missing injection or unexpected refusal reason (" + error.name + ")"); }
	} else if (data?.fault) return unknown("Unexpected fault during control run");
	const rows = data?.measurements;
	if (!Array.isArray(rows) || !rows.length || rows.length > stages.length || stages.length !== (negative ? 2 : 4)) {
		return unknown("Missing Gallery checkpoints");
	}
	// A comparison can stop the real run at arrival. Check the recorded prefix for loss,
	// but only a complete sequence can establish preservation.
	const observed = stages.slice(0, rows.length);
	const contracts = requirements.properties;
	if (!contracts.length || !Array.isArray(data.observations) ||
		data.observations.some(row => !contracts.some(c => key(c) === key(row)))) {
		return unknown("Unexpected property observation");
	}
	const cases = compareProperties(pin, data.observations, contracts, observed);
	const missing = cases.find(c => c.verification === "unknown");
	if (missing) return unknown(missing.property + " — " + missing.reason);
	if (data.observations.length !== rows.length * contracts.length) return unknown("Incomplete round trip");
	const changed = cases.find(c => c.verification === "failed");
	let failure = changed && changed.property + " — " + changed.reason;
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const hash = galleryRoster(manifest).hash;
	if (!Array.isArray(data.initial) || data.initial.length !== 2 || data.initial.some((r, i) =>
		r?.host !== i + 1 || r.engine !== pin || r.roster !== hash || !Number.isSafeInteger(r.platforms)
		|| (i === 0 ? r.platforms <= 0 : r.platforms !== 0))) {
		return unknown("Missing or incompatible starting worlds");
	}
	const chest = manifest.fixtures.find(f => f.id === "omnibus-adversarial-inventory");
	const transfers = new Set();
	for (const [i, [stage, host]] of observed.entries()) {
		const row = rows[i];
		if (row?.stage !== stage || row.host !== host || row.engine !== pin || !Array.isArray(row.chest)) {
			return unknown("Missing world reading at " + stage);
		}
		try { validateChest(row.chest, chest, i === 0); }
		catch (error) {
			if (!(error instanceof assert.AssertionError)) throw error;
			return unknown("Incomplete chest at " + stage);
		}
		const owner = row.owner;
		if (!Number.isSafeInteger(owner?.index) || owner.index <= 0 ||
			typeof owner.hidden !== "boolean" || typeof owner.surfaceHidden !== "boolean") {
			return unknown("Missing platform visibility or identity at " + stage);
		}
		if (i === 0) continue;
		if (owner.hidden !== rows[0].owner.hidden || owner.surfaceHidden !== rows[0].owner.surfaceHidden) {
			failure ??= "Platform visibility changed at " + stage;
		}
		if (!isDeepStrictEqual(row.chest, rows[0].chest)) failure ??= "Chest changed at " + stage;
		const proof = row.ownership;
		const rollback = stage === "refusal";
		if (!proof || proof.source !== rows[i - 1].host || proof.destination !== (negative ? 2 : rollback ? rows[0].host : host) ||
			!settled(proof, rollback) || proof.index !== rows[i - 1].owner.index ||
			owner.index !== (rollback ? proof.from.platform : proof.to.platform) ||
			typeof proof.transfer !== "string" || !proof.transfer || transfers.has(proof.transfer)) {
			return unknown("Missing ownership evidence at " + stage);
		}
		transfers.add(proof.transfer);
	}
	if (failure) return { verification: "failed", reason: failure };
	if (!negative && (data.state || rows.length === stages.length)) {
		try {
			checkState(data.state, pin);
			const ids = stateTransfers(data.state), used = new Set([...transfers, data.itemLoss?.ownership?.transfer]);
			assert.ok(new Set(ids).size === ids.length && ids.every(id => typeof id === "string" && id && !used.has(id)), "Reused transfer");
		} catch (error) {
			if (error instanceof StateMismatch) return { verification: "failed", field: error.field, reason: error.message };
			return unknown("Unconfirmed state cases — " + error.message);
		}
	}
	if (rows.length !== stages.length) return unknown("Incomplete round trip");
	if (negative) {
		try { checkStateRefusals(data.state, pin, transfers); }
		catch (error) { return unknown("Unconfirmed state refusals — " + error.message); }
		for (const { ownership: proof, original } of data.fault.attempts) {
			if (!proof || proof.source !== 1 || proof.destination !== 2 || proof.index !== rows[0].owner.index ||
				!settled(proof, true) || typeof proof.transfer !== "string" || !proof.transfer || transfers.has(proof.transfer) ||
				original?.success !== true || original.engine !== pin || !isDeepStrictEqual(original.owner, rows[0].owner) ||
				!isDeepStrictEqual(original.chest, rows[0].chest) || contracts.some(c => original[c.name] !== c.expected)) {
				return unknown("Unconfirmed source after refusal");
			}
			transfers.add(proof.transfer);
		}
	} else {
		try {
			assertItemLoss(manifest, data.itemLoss);
			assert.ok(!transfers.has(data.itemLoss.ownership.transfer), "Reused transfer");
		} catch (error) { return unknown("Unconfirmed gate-item-loss — " + error.message); }
		try {
			const { transfer, index } = rows[1].ownership;
			assertScenarios(manifest, data.scenarios, { platformName: chest.platformName, transfer, index }, new Set([...transfers, data.itemLoss.ownership.transfer, ...stateTransfers(data.state)]));
		} catch (error) {
			if (error instanceof ScenarioMismatch) return { verification: "failed", reason: error.message };
			return unknown("Unconfirmed transfer scenarios — " + error.message);
		}
	}
	return { verification: "passed", reason: negative ? "Broken restoration refused and source preserved" :
		"Properties, chest and ownership confirmed across all checkpoints" };
}
