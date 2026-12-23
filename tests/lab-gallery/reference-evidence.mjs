// Shared by the same-save run and offline evidence consumers. Never modify a saved run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fixture from "./reference-save.json" with { type: "json" };
import { apiHash, digest, reconcile } from "./reference-coverage.mjs";
import { readSample } from "./reference-diff.mjs";
import { readTagEvidence } from "./name-tags.mjs";
import { directUnsetSignals } from "./signal-controls.mjs";

export const snapshotKeys = ["sourceEarly", "twinEarly", "twin", "original", "reference", "arrival"];

export function inspectSample(dir, key, sample, snapshots, present = fixture.entities.present) {
	const bytes = readFileSync(join(dir, key + ".jsonl"));
	const rows = readSample(dir, key, sample, bytes);
	const result = reconcile(rows, fixture.engineVersion, sample);
	const { tick, surface, index } = sample;
	snapshots[key] = { tick, surface, index, sha256: digest(bytes), ...result };
	if (key !== "arrival") assert.deepEqual(result.entities, present, key + " fixture census changed");
	assertIntegrity(key, result);
	return rows;
}

function assertIntegrity(key, result) {
	assert.ok(result && result.attributes.expected > 0 && Array.isArray(result.nested) &&
		Array.isArray(result.confirmedUnset) && Array.isArray(result.unexplored) &&
		Number.isSafeInteger(result.unknown), key + " incomplete coverage");
	assert.equal(result.missing.length, 0, key + " missing observation " + result.missing[0]?.path);
	assert.equal(result.attributes.missing, 0, key + " incomplete direct attributes");
	assert.equal(result.items.unresolved, 0, key + " has unresolved item capability checks");
}

export function coverageRecord(source, snapshots) {
	assert.ok(source.head && source.sourceSha256);
	for (const key of snapshotKeys) assertIntegrity(key, snapshots[key]);
	return {
		source, engine: fixture.engineVersion, archive: fixture.sha256, apiHash,
		integrity: "passed", completeness: "unresolved", fidelity: "unresolved", snapshots,
	};
}

export function coverageSummary(report) {
	const { attributes, nested, confirmedUnset, unexplored, unknown } = report.snapshots.original;
	return "Measurement integrity passed. Coverage and fidelity remain unresolved. Original platform — " +
		attributes.expected + " direct attribute paths, " + unknown + " unknown readings, " +
		confirmedUnset.length + " signals confirmed unset, " + nested.length + " unresolved missing members and " +
		unexplored.length + " query candidates without a result path.";
}

export function coverageReview(report) {
	const lines = ["", "## Independent observation coverage", "", coverageSummary(report), "",
		"Counts refer to observation paths. An unknown stays unknown even when a capability flag is false.",
		"Method candidates are a discovery list. Some may be redundant or inapplicable.", "",
		"| Snapshot | Direct attributes | Missing | Unknown readings | Negative item flags with failed reads | Confirmed unset | Unresolved missing members |",
		"|---|---:|---:|---:|---:|---:|---:|"];
	for (const key of snapshotKeys) {
		const r = report.snapshots[key];
		lines.push("| " + [key, r.attributes.expected, r.missing.length, r.unknown,
			r.items.rejectedWithNegativeFlag, r.confirmedUnset.length, r.nested.length].join(" | ") + " |");
	}
	for (const [category, explanation] of [
		["confirmedUnset", "Confirmed unset. Direct access returned nil and enumeration omitted the key on the same entity."],
		["nested", "These required API members remain unresolved. Absence in an original cannot establish transfer damage."],
	]) {
		const groups = new Map();
		for (const key of snapshotKeys) {
			for (const { path, concept } of report.snapshots[key][category]) {
				if (!groups.has(path)) groups.set(path, { concept, keys: [] });
				groups.get(path).keys.push(key);
			}
		}
		if (groups.size) lines.push("", explanation, "");
		for (const [path, { concept, keys }] of groups) {
			lines.push("- " + concept + " — `" + path + "` (" + keys.join(", ") + ")");
		}
	}
	lines.push("", "[Coverage by snapshot](coverage.json)", "");
	return lines.join("\n");
}

export function readReferenceEvidence(dir, pin, source, expectedHash) {
	const tags = readTagEvidence(dir, pin);
	const root = join(dir, "reference");
	const bytes = readFileSync(join(root, "coverage.json"));
	const report = JSON.parse(bytes);
	const metadata = readFileSync(join(root, "samples.json"));
	const samples = JSON.parse(metadata);
	assert.equal(pin, fixture.engineVersion);
	assert.deepEqual(report.source, source, "Coverage belongs to another revision");
	assert.deepEqual(report, coverageRecord(source, report.snapshots), "Incompatible coverage record");
	for (const key of snapshotKeys) {
		const snapshot = report.snapshots[key];
		const { tick, surface, index } = samples[key];
		assert.ok([tick, surface, index].every(Number.isSafeInteger));
		assert.deepEqual([snapshot.tick, snapshot.surface, snapshot.index], [tick, surface, index]);
		const proof = directUnsetSignals(samples[key]);
		for (const { path, unit } of snapshot.confirmedUnset) {
			assert.ok(proof.has(path) && proof.get(path).unit === unit, key + " lacks a direct nil read for " + path);
			proof.delete(path);
		}
		assert.equal(snapshot.sha256, digest(readFileSync(join(root, key + ".jsonl"))), key + " readings changed");
	}
	const settings = readFileSync(join(root, "unexplained.json"));
	const { arrival, resident, kept } = JSON.parse(settings);
	assert.ok(arrival.length === 0 && resident.length === 0 && kept.length > 0, "Settings changed or none were tried");
	const sha256 = digest(tags.sha256 + digest(bytes) + digest(metadata) + digest(settings));
	if (expectedHash !== undefined) assert.equal(sha256, expectedHash, "Reference evidence changed after verification");
	return { ...tags, sha256, kept, coverage: coverageSummary(report) };
}
