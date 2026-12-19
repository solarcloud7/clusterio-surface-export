import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { settled } from "./transfer-ownership.mjs";
import { validateChest } from "./item-roundtrip.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import requirements from "./requirements.json" with { type: "json" };

const unknown = reason => ({ verification: "unknown", reason });
const key = row => JSON.stringify([row?.property, row?.fixture]);

function compare(contract, rows, pin) {
	const stages = requirements.checkpoints;
	if (rows.length > stages.length) return unknown("Duplicate observations");
	for (const [i, row] of rows.entries()) {
		const [stage, host] = stages[i];
		if (row.stage !== stage || row.host !== host || row.engine !== pin || typeof row.value !== "boolean") {
			return unknown("Missing or incompatible reading at " + stage);
		}
		if (row.value !== contract.expected) return i === 0 ? unknown("Source was not armed") :
			{ verification: "failed", reason: `Changed from ${contract.expected} to ${row.value} at ${stage}` };
	}
	if (rows.length !== stages.length) return unknown("Incomplete round trip");
	return { verification: "passed", reason: `Kept ${contract.expected} at ${stages.map(([stage]) => stage).join(", ")}` };
}

// Keep the relative order within each fixture. Other fixtures may share the same physical reads.
export function compareProperties(pin, observations, contracts = requirements.properties) {
	const groups = Map.groupBy(Array.isArray(observations) ? observations : [], key);
	return contracts.map(c => ({ ...c, ...compare(c, groups.get(key(c)) ?? [], pin) }));
}

// The verdict consumes only physical readings, receipt observations and fixture expectations.
export function galleryVerdict(data, pin) {
	const cases = compareProperties(pin, data?.observations);
	const missing = cases.find(c => c.verification !== "passed");
	if (missing) return { verification: missing.verification, reason: missing.property + " — " + missing.reason };
	const rows = data?.measurements;
	if (!cases.length || !Array.isArray(rows) || rows.length !== requirements.checkpoints.length || rows.length !== 4) {
		return unknown("Missing Gallery checkpoints");
	}
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const chest = manifest.fixtures.find(f => f.id === "omnibus-adversarial-inventory");
	const transfers = new Set();
	for (const [i, [stage, host]] of requirements.checkpoints.entries()) {
		const row = rows[i];
		if (row?.stage !== stage || row.host !== host || row.engine !== pin || !Array.isArray(row.chest)) {
			return unknown("Missing world reading at " + stage);
		}
		if (i === 0) {
			try { validateChest(row.chest, chest, true); }
			catch (error) {
				if (!(error instanceof assert.AssertionError)) throw error;
				return unknown("Source chest was not armed");
			}
			continue;
		}
		if (!isDeepStrictEqual(row.chest, rows[0].chest)) return { verification: "failed", reason: "Chest changed at " + stage };
		const proof = row.ownership;
		const rollback = stage === "refusal";
		if (!proof || proof.source !== rows[i - 1].host || proof.destination !== (rollback ? rows[0].host : host) ||
			!settled(proof, rollback) || (i > 1 && proof.index !== rows[1].ownership.to.platform) ||
			typeof proof.transfer !== "string" || !proof.transfer || transfers.has(proof.transfer)) {
			return unknown("Missing ownership evidence at " + stage);
		}
		transfers.add(proof.transfer);
	}
	return { verification: "passed", reason: "Properties, chest and ownership confirmed across all checkpoints" };
}
