import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { rejectionCheckpoints } from "./roundtrip.mjs";
import { settled } from "./transfer-ownership.mjs";
import { validateChest } from "./item-roundtrip.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import { galleryRoster } from "./roster.mjs";
import requirements from "./requirements.json" with { type: "json" };

const unknown = reason => ({ verification: "unknown", reason });
const key = row => JSON.stringify([row?.property, row?.fixture]);

function compare(contract, rows, pin, stages) {
	if (rows.length > stages.length) return unknown("Duplicate observations");
	for (const [i, row] of rows.entries()) {
		const [stage, host] = stages[i];
		if (row.stage !== stage || row.host !== host || row.engine !== pin || typeof row.value !== "boolean") {
			return unknown("Missing or incompatible reading at " + stage);
		}
		if (row.value !== contract.expected) return i === 0 ? unknown("Unexpected starting value in the source save") :
			{ verification: "failed", reason: `Changed from ${contract.expected} to ${row.value} at ${stage}` };
	}
	if (rows.length !== stages.length) return unknown("Incomplete round trip");
	return { verification: "passed", reason: `Kept ${contract.expected} at ${stages.map(([stage]) => stage).join(", ")}` };
}

// Keep the relative order within each fixture. Other fixtures may share the same physical reads.
export function compareProperties(pin, observations, contracts = requirements.properties, stages = requirements.checkpoints) {
	const groups = Map.groupBy(Array.isArray(observations) ? observations : [], key);
	return contracts.map(c => ({ ...c, ...compare(c, groups.get(key(c)) ?? [], pin, stages) }));
}

export function assertRejection(fault) {
	assert.equal(fault?.sourceCount, 0, "Unexpected or unmeasured source fault");
	assert.equal(fault?.count, 1, "Expected one executed fault");
	assert.match(fault.mismatch, /^LuaEntity\.pickup_from_left_lane on burner-inserter #\d+ differs: payload=false live=true$/);
}

// The verdict consumes only physical readings, receipt observations and fixture expectations.
export function galleryVerdict(data, pin, negative = false) {
	const stages = negative ? rejectionCheckpoints : requirements.checkpoints;
	if (negative) {
		try { assertRejection(data?.fault); }
		catch (error) { return unknown("Missing injection or unexpected refusal reason (" + error.name + ")"); }
	} else if (data?.fault) return unknown("Unexpected fault during control run");
	const cases = compareProperties(pin, data?.observations, requirements.properties, stages);
	const missing = cases.find(c => c.verification !== "passed");
	if (missing) return { verification: missing.verification, reason: missing.property + " — " + missing.reason };
	const rows = data?.measurements;
	if (!cases.length || !Array.isArray(rows) || rows.length !== stages.length || rows.length !== (negative ? 2 : 4)) {
		return unknown("Missing Gallery checkpoints");
	}
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const hash = galleryRoster(manifest).hash;
	if (!Array.isArray(data.initial) || data.initial.length !== 2 || data.initial.some((r, i) =>
		r?.host !== i + 1 || r.engine !== pin || r.roster !== hash || !Number.isSafeInteger(r.platforms)
		|| (i === 0 ? r.platforms <= 0 : r.platforms !== 0))) {
		return unknown("Missing or incompatible starting worlds");
	}
	const chest = manifest.fixtures.find(f => f.id === "omnibus-adversarial-inventory");
	const transfers = new Set();
	for (const [i, [stage, host]] of stages.entries()) {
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
			return { verification: "failed", reason: "Platform visibility changed at " + stage };
		}
		if (!isDeepStrictEqual(row.chest, rows[0].chest)) return { verification: "failed", reason: "Chest changed at " + stage };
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
	return { verification: "passed", reason: negative ? "Broken restoration refused and source preserved" :
		"Properties, chest and ownership confirmed across all checkpoints" };
}
