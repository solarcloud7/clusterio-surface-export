import assert from "node:assert/strict";
import test from "node:test";
import { decode, differences } from "./reference-diff.mjs";

function compare(left, right) {
	const changes = [];
	const counts = differences(new Map(Object.entries(left)), new Map(Object.entries(right)), row => changes.push(row));
	return { changes, counts };
}

test("An unreadable inventory leaves its slots unknown, while an empty inventory exposes their loss", () => {
	const chest = { inventory: ["table", 1], "inventory[1]": ["value", "iron-plate"] };
	const failure = { inventory: ["unknown", "inventory invalid"] };
	for (const { counts } of [compare(chest, failure), compare(failure, chest)]) {
		assert.deepEqual(counts, { equal: 0, changed: 0, added: 0, missing: 0, unknown: 2 });
	}
	const repeated = compare(failure, failure);
	assert.equal(repeated.counts.unknown, 1);
	assert.equal(repeated.counts.equal, 0);
	const empty = compare(chest, { inventory: ["table", 0] });
	assert.equal(empty.counts.missing, 1);
	assert.equal(empty.changes[1].path, "inventory[1]");
});

test("A newly encountered property needs no entry in a decision list to expose drift", () => {
	const before = { "tags.enabled": ["value", false], "tags.offset": ["value", 0], "tags.empty": ["nil"] };
	const after = { "tags.enabled": ["nil"], "tags.offset": ["value", false], "tags.extra": ["value", 0] };
	const { changes } = compare(before, after);
	assert.deepEqual(changes.map(row => [row.path, row.status]), [
		["tags.enabled", "changed"], ["tags.offset", "changed"], ["tags.empty", "missing"], ["tags.extra", "added"],
	]);
});

test("The observation wire distinguishes adjacent doubles at completion and preserves large integers", () => {
	const hi = 2 ** 27 - 1;
	const lo = 2 ** 26 - 1;
	assert.equal(decode([hi, lo, 53]), Number.MAX_SAFE_INTEGER);
	assert.equal(decode([-hi, lo, 53]), -Number.MAX_SAFE_INTEGER);
	const below = decode([hi, lo, 0]);
	assert.equal(below, 1 - 2 ** -53);
	assert.equal(decode([hi, lo - 1, 0]), 1 - 2 ** -52);
	assert.equal(compare({ progress: ["value", below] }, { progress: ["value", 1] }).counts.changed, 1);
	assert.throws(() => decode(2 ** 53));
	assert.throws(() => decode([hi, lo + 1, 0]));
});
