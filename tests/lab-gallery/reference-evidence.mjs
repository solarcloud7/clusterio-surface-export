// Reference snapshot validation for same-save Gallery runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fixture from "./reference-save.json" with { type: "json" };
import exclusions from "./reference-exclusions.json" with { type: "json" };
import { readSample } from "./reference-diff.mjs";
import { readTagEvidence } from "./name-tags.mjs";

export const snapshotKeys = ["sourceEarly", "twinEarly", "twin", "original", "reference", "arrival"];

const digest = value => createHash("sha256").update(value).digest("hex");

export function loadExclusions() {
	const map = new Map();
	const drift = new Set(exclusions.residentDrift);
	for (const key of exclusions.ignored) map.set(key, { disposition: "ignore", ...(drift.has(key) ? { residentDrift: true } : {}) });
	for (const key of exclusions.derived) map.set(key, { disposition: "derived", ...(drift.has(key) ? { residentDrift: true } : {}) });
	for (const key of exclusions.residentDrift) {
		if (!map.has(key)) map.set(key, { disposition: "ignore", residentDrift: true });
	}
	return map;
}

function countEntities(rows) {
	const entities = {};
	let entityCount = 0;
	let tileCount = 0;
	for (const [path, [status]] of rows) {
		if (status !== "table") continue;
		if (/^entity\["(?:[^"\\]|\\.)+"\]$/.test(path)) {
			entityCount++;
			const nameRow = rows.get(path + ".name");
			assert.equal(nameRow?.[0], "value", path + ".name missing");
			entities[nameRow[1]] = (entities[nameRow[1]] ?? 0) + 1;
		} else if (/^tile\[[^\]]+\]$/.test(path)) {
			tileCount++;
		}
	}
	assert.equal(rows.get("entity")?.[0], "table", "entity census missing");
	assert.equal(rows.get("entity")[1], entityCount, "entity census mismatch");
	assert.ok(entityCount > 0, "empty entity census");
	assert.equal(rows.get("tile")?.[0], "table", "tile census missing");
	assert.equal(rows.get("tile")[1], tileCount, "tile census mismatch");
	assert.ok(tileCount > 0, "empty tile census");
	return entities;
}

export function inspectSample(dir, key, sample, present = fixture.entities.present) {
	const bytes = readFileSync(join(dir, key + ".jsonl"));
	const rows = readSample(dir, key, sample, bytes);
	const entities = countEntities(rows);
	if (key !== "arrival") assert.deepEqual(entities, present, key + " fixture census changed");
	return rows;
}

export function readReferenceEvidence(dir, pin) {
	const tags = readTagEvidence(dir, pin);
	const root = join(dir, "reference");
	const metadata = readFileSync(join(root, "samples.json"));
	const samples = JSON.parse(metadata);
	assert.equal(pin, fixture.engineVersion);
	for (const key of snapshotKeys) {
		const { tick, surface, index } = samples[key] ?? {};
		assert.ok([tick, surface, index].every(Number.isSafeInteger), key + " sample metadata incomplete");
	}
	const settings = readFileSync(join(root, "unexplained.json"));
	const { arrival, resident, kept } = JSON.parse(settings);
	assert.ok(arrival.length === 0 && resident.length === 0 && kept.length > 0, "Settings changed or none were tried");
	return { ...tags, sha256: digest(tags.sha256 + digest(metadata) + digest(settings)), kept };
}
