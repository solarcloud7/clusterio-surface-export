"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const pluginDir = path.join(__dirname, "..");
const distNode = path.join(pluginDir, "dist", "node");
const {
	SOURCE_TRANSFER_LOCK_STATES,
	normalizeSourceTransferLockState,
	parseSourceTransferLockStateJson,
} = require(path.join(distNode, "lib", "transfers", "source-lock-state.js"));

test("source transfer lock state normalizer preserves every protocol state", () => {
	const expected = [
		"pre_commit",
		"committed",
		"source_gone_matching_transfer",
		"unknown/offline",
		"identity_mismatch",
		"unlocked",
	];

	assert.deepEqual(SOURCE_TRANSFER_LOCK_STATES, expected);
	for (const state of expected) {
		assert.equal(normalizeSourceTransferLockState({ state }).state, state, `state ${state} should round-trip`);
	}
	assert.equal(normalizeSourceTransferLockState(null).state, "unknown/offline");
	assert.equal(normalizeSourceTransferLockState({ state: "nonsense" }).state, "unknown/offline");
});

test("source transfer lock state parser handles Lua JSON and failures", () => {
	assert.deepEqual(parseSourceTransferLockStateJson('{"state":"pre_commit","transferId":"t1"}'), {
		state: "pre_commit",
		transferId: "t1",
		error: null,
	});
	assert.equal(parseSourceTransferLockStateJson('{"state":"identity_mismatch","error":"surface changed"}').state, "identity_mismatch");
	assert.equal(parseSourceTransferLockStateJson("not json").state, "unknown/offline");
	assert.equal(parseSourceTransferLockStateJson("").state, "unknown/offline");
});
