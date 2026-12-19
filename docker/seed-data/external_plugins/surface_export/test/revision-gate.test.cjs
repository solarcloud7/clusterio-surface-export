"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const {
	decideSnapshot,
	entriesChangedSince,
	freshRevisionWatermarks,
	isFreshRevision,
} = require(path.join(distNode, "shared", "revision-gate.js"));

test("only a strictly newer revision is applied", () => {
	assert.equal(isFreshRevision(2, 1), true, "newer must apply");
	assert.equal(isFreshRevision(1, 1), false, "a repeat of the applied revision must not re-apply");
	assert.equal(isFreshRevision(1, 2), false, "an older revision must not overwrite a newer one");
});

test("a revision that carries no order is refused, not applied", () => {
	for (const value of [undefined, null, "", "abc", NaN, Infinity, -Infinity, {}]) {
		assert.equal(isFreshRevision(value, 0), false, `${String(value)} carries no order`);
	}
});

test("a reconnected session starts with every channel cleared", () => {
	assert.deepEqual(freshRevisionWatermarks(), {
		lastTreeRevision: 0,
		lastTransferRevision: 0,
		lastLogRevision: 0,
	}, "all three live channels share the session boundary — clearing one is not enough");
});

test("a fetched list may not roll back what a push rewrote while it was in flight", () => {
	const stale = { transferId: "t1", status: "running" };
	const untouched = { transferId: "t2", status: "completed" };
	const before = new Map([["t1", stale], ["t2", untouched]]);

	const pushed = { transferId: "t1", status: "completed" };
	const current = [pushed, untouched];

	assert.deepEqual(entriesChangedSince(before, current), [pushed], "only the rewritten row survives the fetch");
});

test("a row the fetch introduces is not mistaken for one a push rewrote", () => {
	const known = { transferId: "t1", status: "running" };
	const brandNew = { transferId: "t2", status: "running" };
	assert.deepEqual(
		entriesChangedSince(new Map([["t1", known]]), [known, brandNew]),
		[brandNew],
		"an entry absent from the pre-fetch map arrived during the window and must survive too",
	);
	assert.deepEqual(
		entriesChangedSince(new Map([["t1", known]]), [known]),
		[],
		"an untouched entry must not be re-applied over the fetch, or the fetch can never refresh it",
	);
});

test("a snapshot is refused only when a push already delivered something newer", () => {
	assert.deepEqual(decideSnapshot(6, 5), { apply: true, watermark: 6 }, "newer snapshot is shown and sets the mark");
	assert.deepEqual(decideSnapshot(5, 5), { apply: false, watermark: null }, "a push at this revision already won");
	assert.deepEqual(decideSnapshot(4, 5), { apply: false, watermark: null }, "an overtaken snapshot stays refused");
});

test("a snapshot carrying no orderable revision is still shown", () => {
	for (const value of [undefined, null, "", "abc", NaN, Infinity]) {
		assert.deepEqual(
			decideSnapshot(value, 47),
			{ apply: true, watermark: null },
			`${String(value)} must not blank the tree`,
		);
	}
});
