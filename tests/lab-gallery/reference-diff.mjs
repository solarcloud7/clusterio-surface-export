import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function decode(value) {
	if (!Array.isArray(value)) return value;
	const [hi, lo, exponent] = value;
	assert.ok(value.length === 3 && value.every(Number.isSafeInteger) && Math.abs(hi) >= 2 ** 26 &&
		Math.abs(hi) < 2 ** 27 && lo >= 0 && lo < 2 ** 26 && exponent >= -1073 && exponent <= 1024);
	const m = hi + Math.sign(hi) * lo / 2 ** 26;
	return m / 2 ** 26 * 2 ** (exponent - 1);
}

export function readSample(dir, key, sample) {
	const map = new Map();
	const stats = { nil: 0, table: 0, value: 0, reference: 0, unknown: 0 };
	for (const batch of readFileSync(join(dir, key + ".jsonl"), "utf8").trimEnd().split("\n")) {
		for (const [path, kind, raw] of JSON.parse(batch)) {
			const value = decode(raw);
			assert.ok(typeof path === "string" && !map.has(path), "Duplicate or invalid reading at " + path);
			assert.ok(Object.hasOwn(stats, kind) && (kind === "nil" ? value === undefined :
				kind === "table" ? Number.isSafeInteger(value) && value >= 0 :
				kind === "value" ? ["string", "boolean", "number"].includes(typeof value) : typeof value === "string"),
			"Invalid reading at " + path);
			map.set(path, [kind, value]);
			stats[kind]++;
		}
	}
	assert.equal(map.size, sample.rows, "Truncated sample " + key);
	assert.deepEqual(map.get("platform.index"), ["value", sample.index]);
	assert.deepEqual(map.get("platform.surface.index"), ["value", sample.surface]);
	for (const root of ["platform", "platform.surface", "entity", "tile"]) {
		const census = map.get(root);
		assert.ok(census?.[0] === "table" && census[1] > 0, "Missing " + root + " in " + key);
	}
	sample.readings = stats;
	return map;
}

// Both maps are direct game observations. Compare the union, including empty,
// failed, omitted, and extra readings. No allowlist and no float tolerance.
export function differences(before, after, emit) {
	const stats = { equal: 0, changed: 0, missing: 0, added: 0, unknown: 0 };
	function check(path, a, b) {
		const status = a?.[0] === "unknown" || b?.[0] === "unknown" ? "unknown"
			: !a ? "added" : !b ? "missing" : a[0] !== b[0] || a[1] !== b[1] ? "changed" : "equal";
		stats[status]++;
		if (status !== "equal" && (status !== "unknown" || a?.[0] !== b?.[0] || a?.[1] !== b?.[1])) {
			emit({ path, status, before: a ?? null, after: b ?? null });
		}
	}
	for (const [path, a] of before) check(path, a, after.get(path));
	for (const [path, b] of after) if (!before.has(path)) check(path, undefined, b);
	return stats;
}
