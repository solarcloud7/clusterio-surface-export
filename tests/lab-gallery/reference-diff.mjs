import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function decode(value) {
	if (typeof value === "number") assert.ok(Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31);
	if (!Array.isArray(value)) return value;
	const [hi, lo, exponent] = value;
	assert.ok(value.length === 3 && value.every(Number.isSafeInteger) && Math.abs(hi) >= 2 ** 26 &&
		Math.abs(hi) < 2 ** 27 && lo >= 0 && lo < 2 ** 26 && exponent >= -1073 && exponent <= 1024);
	const m = hi + Math.sign(hi) * lo / 2 ** 26;
	return m / 2 ** 26 * 2 ** (exponent - 1);
}

// Describe what Factorio said. A type error still means the value is unknown.
function reason(message) {
	if (/^(Entity is not |Item is not |Target is not |Commandable is not |Expected turret,|Callable only on )/.test(message)) {
		return "typeOrCapability";
	}
	if (message.startsWith("no pinned class ")) return "missingClass";
	if (message.endsWith(" was invalid.")) return "invalidObject";
	return "other";
}

export function readSample(dir, key, sample, bytes = readFileSync(join(dir, key + ".jsonl"))) {
	const map = new Map();
	const stats = { nil: 0, table: 0, value: 0, reference: 0, unknown: 0 };
	const reasons = new Map();
	for (const batch of bytes.toString("utf8").trimEnd().split("\n")) {
		for (const row of JSON.parse(batch)) {
			const [path, kind, raw] = row;
			assert.ok(Array.isArray(row) && row.length === (kind === "nil" ? 2 : 3), "Malformed reading in " + key);
			const value = decode(raw);
			assert.ok(typeof path === "string" && path && !map.has(path), "Duplicate or invalid reading at " + path);
			assert.ok(Object.hasOwn(stats, kind) && (kind === "nil" ? value === undefined :
				kind === "table" ? Number.isSafeInteger(value) && value >= 0 :
				kind === "value" ? ["string", "boolean", "number"].includes(typeof value) : typeof value === "string"),
			"Invalid reading at " + path);
			map.set(path, kind === "nil" ? [kind] : [kind, value]);
			if (kind === "unknown") {
				if (!reasons.has(value)) reasons.set(value, { reason: reason(value), message: value, example: path, count: 0 });
				reasons.get(value).count++;
			}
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
	sample.failures = [...reasons.values()].sort((a, b) => b.count - a.count);
	return map;
}

// If reading a container failed, its descendants have no observation either.
// Preserve the distinction from a known empty container.
function inheritedFailure(map, path) {
	for (let i = path.length - 1; i > 0; i--) {
		if (path[i] !== "." && path[i] !== "[") continue;
		const parent = map.get(path.slice(0, i));
		if (parent) return parent[0] === "unknown" ? parent : undefined;
	}
}

// Both maps are direct game observations. Compare the union, including empty,
// failed, omitted, and extra readings. No allowlist and no float tolerance.
export function differences(before, after, emit, includeRepeatedErrors = false) {
	const stats = { equal: 0, changed: 0, missing: 0, added: 0, unknown: 0 };
	function check(path, a, b) {
		const status = a?.[0] === "unknown" || b?.[0] === "unknown" ? "unknown"
			: !a ? "added" : !b ? "missing" : a[0] !== b[0] || a[1] !== b[1] ? "changed" : "equal";
		stats[status]++;
		if (status !== "equal" && (includeRepeatedErrors || status !== "unknown" || a?.[0] !== b?.[0] || a?.[1] !== b?.[1])) {
			emit({ path, status, before: a ?? null, after: b ?? null });
		}
	}
	for (const [path, a] of before) check(path, a, after.get(path) ?? inheritedFailure(after, path));
	for (const [path, b] of after) if (!before.has(path)) check(path, inheritedFailure(before, path), b);
	return stats;
}

// The reader records every object's API class. Name the member a reading belongs to, so a
// difference and an owner ruling share one key.
export function apiMember(path, ...maps) {
	for (let i = path.lastIndexOf("."); i > 0; i = path.lastIndexOf(".", i - 1)) {
		const type = maps.map(m => m.get(path.slice(0, i) + ".object_name")?.[1]).find(Boolean);
		if (type) return type + "." + path.slice(i + 1).match(/^\w*/)[0];
	}
}

// Readings inside something that exists in only one world belong to that one difference. So do those of
// a slot whose item spoiled into another, except how many there are and their quality.
// A ruling labels a difference. It never removes one.
export function differingMembers(changes, rulings = new Map()) {
	const lone = new Set(changes.filter(r => r.status === "added" || r.status === "missing").map(r => r.path));
	const renamed = new Set(changes.filter(r => r.member === "LuaItemStack.name" && r.status === "changed" && r.before[0] === r.after[0])
		.map(r => r.path.slice(0, -".name".length)));
	const inside = (path, set) => {
		for (let i = path.length - 1; i > 0; i--) {
			if ((path[i] === "." || path[i] === "[") && set.has(path.slice(0, i))) return true;
		}
		return false;
	};
	const own = changes.filter(r => !inside(r.path, lone) &&
		(/^LuaItemStack\.(name|count|quality)$/.test(r.member) || !inside(r.path, renamed)));
	const groups = Map.groupBy(own, r => r.member ?? r.path.replace(/\[.*/, ""));
	return [...groups].map(([member, rows]) => ({ member, rows, ruling: rulings.get(member)?.disposition ?? null }))
		.sort((a, b) => b.rows.length - a.rows.length);
}

export function review(report, samples, fixture, history = [], rulings = new Map()) {
	const lines = [
		"# Gallery transfer observations", "",
		"Factorio " + fixture.engineVersion + " · " + fixture.platformName + " · [Saved world](fixture.json) · [Ownership](ownership.json)",
		"", "The [unchanged pair](collision/comparison.json) refused a name tag collision. Both platforms kept their original wall and loader.",
		"After resolving the collision, compare Nauvis deliveries [before](collision/delivery/before-end.json) and [after](collision/delivery/after-end.json) transfer.",
		"Inspect rollback when the hub lost the [refined concrete](collision/delivery/refined-concrete/rollback.json) or [assembling machine](collision/delivery/assembling-machine-2/rollback.json) request.",
		"On a fresh pair, the test gave the resident distinct tags before sampling. [Tag owners before and after transfer](tags.json).",
		"", ...history,
		"", "## Existing platform in Game 2", "",
		"These paths changed during the transfer interval and had no observed difference in the three earlier comparisons. Timing alone cannot establish a cause.", "",
	];
	const fresh = report.resident.changes.filter(r => !r.seenBeforeTransfer);
	for (const row of fresh.slice(0, 20)) {
		lines.push("- `" + row.path + "` · `" + JSON.stringify(row.before) + "` → `" + JSON.stringify(row.after) + "`");
	}
	if (!fresh.length) lines.push("No new differences observed on the resident.");
	if (fresh.length > 20) lines.push("First 20 of " + fresh.length + " shown.");
	lines.push("", "## Measurements", "",
		"Rows count API paths. Several paths can describe one thing. A failed read stays unknown even when it fails twice.",
		"", "| Comparison | Equal | Changed | Missing | Added | Unknown |", "|---|---:|---:|---:|---:|---:|");
	const names = {
		sourceDrift: "Game 1 before transfer", twinDrift: "Game 2 before transfer", startingDifferences: "Original vs resident before transfer",
		resident: "Resident before vs after", transfer: "Original vs arrival", sameTick: "Resident vs arrival at tick " + samples.arrival.tick,
	};
	for (const [key, name] of Object.entries(names)) {
		const r = report[key];
		lines.push(`| [${name}](${r.file}) | ${r.equal} | ${r.changed} | ${r.missing} | ${r.added} | ${r.unknown} |`);
	}
	const members = differingMembers(report.transfer.changes, rulings);
	lines.push("", "## Original vs arrival", "",
		members.filter(m => !m.ruling).length + " of " + members.length + " differing API members have no owner ruling in the " +
			"[ledger](../../../tools/tests/testkit/coverage-triage.json). A ruling labels a difference and never hides it.", "",
		"The linked comparisons retain the full paths, including identifiers, timestamps and fields that also moved before transfer.", "",
		"| API member | Readings | Ruling | Example before → after |", "|---|---:|---|---|");
	for (const { member, rows, ruling } of members) {
		const { before, after } = rows[0];
		lines.push(`| \`${member}\` | ${rows.length} | ${ruling ?? "**none**"} | \`${JSON.stringify(before)} → ${JSON.stringify(after)}\` |`);
	}
	lines.push("", "## Failed reads", "",
		"These groups describe error messages. Each reading remains unknown. [Full reasons and sample paths](comparison.json).", "");
	for (const key of ["original", "reference", "arrival"]) {
		const sample = samples[key];
		const counts = {};
		for (const { reason, count } of sample.failures) counts[reason] = (counts[reason] ?? 0) + count;
		lines.push("- " + key + " at tick " + sample.tick + " · " + Object.entries(counts).map(([k, v]) => k + " " + v).join(" · "));
	}
	lines.push("", "The comparison runs after source deletion. [Deliberate changes](controls.json) test detection on the released copy. Production refusal requires separate evidence.", "");
	return lines.join("\n");
}
