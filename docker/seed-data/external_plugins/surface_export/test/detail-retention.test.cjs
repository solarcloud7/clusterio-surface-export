"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { selectRetainedDetail, RESERVED_SUCCESS_SLOTS } = require(path.join(distNode, "lib", "history", "detail-retention.js"));

const neverPinned = () => false;

function entry(id, { status = "completed", savedAt = id, exportId = null } = {}) {
	return {
		transferId: `t${id}`,
		savedAt,
		events: [],
		transferInfo: { status, exportId, platformName: `pad-${id}`, startedAt: savedAt },
	};
}

function entries(n, opts = {}) {
	return Array.from({ length: n }, (_unused, i) => entry(i + 1, { ...opts, savedAt: i + 1 }));
}

test("under the cap nothing is dropped", () => {
	const all = entries(10);
	assert.deepEqual(selectRetainedDetail(all, { cap: 100, isPinned: neverPinned }), all);
});

test("a downloadable export never loses its detail, however old", () => {
	const all = entries(20);
	const oldestId = all[0].transferId;
	const kept = selectRetainedDetail(all, {
		cap: 5,
		isPinned: e => e.transferId === oldestId,
		reservedSuccessSlots: 0,
	});
	assert.ok(kept.some(e => e.transferId === oldestId), "the pinned entry must survive eviction");
	assert.equal(kept.length, 5);
});

test("failures outrank successes for the remaining slots", () => {
	const all = [
		...entries(8),
		entry(90, { status: "failed", savedAt: 0.5 }),
		entry(91, { status: "cleanup_failed", savedAt: 0.6 }),
	];
	const kept = selectRetainedDetail(all, { cap: 4, isPinned: neverPinned, reservedSuccessSlots: 1 });
	const ids = kept.map(e => e.transferId);
	assert.ok(ids.includes("t90"), "an old failure beats a newer success");
	assert.ok(ids.includes("t91"), "cleanup_failed counts as a failure too");
});

test("a burst of failures cannot erase every healthy example", () => {
	const successes = entries(50);
	const failures = Array.from({ length: 200 }, (_u, i) => entry(1000 + i, { status: "failed", savedAt: 1000 + i }));
	const kept = selectRetainedDetail([...successes, ...failures], { cap: 100, isPinned: neverPinned });

	const keptSuccesses = kept.filter(e => e.transferInfo.status === "completed");
	assert.equal(kept.length, 100);
	assert.equal(keptSuccesses.length, RESERVED_SUCCESS_SLOTS,
		`successes must keep their reserved ${RESERVED_SUCCESS_SLOTS} slots against a failure flood`);
});

test("the reserved floor never exceeds what is actually available", () => {
	const all = [
		...entries(2),
		...Array.from({ length: 60 }, (_u, i) => entry(1000 + i, { status: "failed", savedAt: 1000 + i })),
	];
	const kept = selectRetainedDetail(all, { cap: 30, isPinned: neverPinned });
	assert.equal(kept.length, 30, "the window must be filled, not left short by an over-eager reservation");
	assert.equal(kept.filter(e => e.transferInfo.status === "completed").length, 2);
});

test("pinned entries alone cannot overflow the cap", () => {
	const all = entries(50);
	const kept = selectRetainedDetail(all, { cap: 10, isPinned: () => true });
	assert.equal(kept.length, 10);
});

test("downloadable entries cannot starve the other classes", () => {
	const successes = Array.from({ length: 200 }, (_u, i) => entry(i + 1, { savedAt: i + 1 }));
	const failures = Array.from({ length: 10 }, (_u, i) => entry(900 + i, { status: "failed", savedAt: 0.1 * i }));

	const kept = selectRetainedDetail([...successes, ...failures], {
		cap: 100,
		isPinned: e => e.transferInfo.status === "completed",
	});

	assert.equal(kept.length, 100);
	assert.equal(kept.filter(e => e.transferInfo.status === "failed").length, 10,
		"failures keep their share regardless of how many downloadable successes exist");
});
