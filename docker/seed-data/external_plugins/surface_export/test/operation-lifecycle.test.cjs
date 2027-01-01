"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	OPERATION_STATUSES,
	isOperationStatus,
	isSourceJobPending,
	isDestinationJobPending,
	isJobObservationPending,
	hasFailed,
	hasRecordedOutcome,
	isOperationOver,
	isAdmissionSettled,
	hasUnresolvedPlatformOwnership,
} = require("../dist/node/shared/operation-lifecycle");

test("OPERATION_STATUSES accepts every canonical lifecycle status and rejects unknown strings", () => {
	assert.equal(new Set(OPERATION_STATUSES).size, OPERATION_STATUSES.length);
	for (const status of OPERATION_STATUSES) {
		assert.equal(isOperationStatus(status), true, `expected ${status} to be recognized`);
	}
	for (const bogus of ["", "running", "pending", "cancelled", null, undefined, 42]) {
		assert.equal(isOperationStatus(bogus), false, `expected ${String(bogus)} to be rejected`);
	}
});

test("lifecycle predicates classify every canonical status consistently", () => {
	for (const status of OPERATION_STATUSES) {
		assert.equal(
			isJobObservationPending(status),
			isSourceJobPending(status) || isDestinationJobPending(status),
		);
		if (hasFailed(status)) {
			assert.equal(hasRecordedOutcome(status), true, `failed status ${status} must have a recorded outcome`);
			assert.equal(isOperationOver(status), true, `failed status ${status} must be over`);
		}
		if (hasRecordedOutcome(status)) {
			assert.equal(isOperationOver(status), true, `recorded outcome ${status} must be over`);
			assert.equal(isAdmissionSettled({ status, timingPendingRecovery: false }), true);
			assert.equal(isAdmissionSettled({ status, timingPendingRecovery: true }), false);
		} else {
			assert.equal(isAdmissionSettled({ status }), false);
		}
	}
	assert.equal(isOperationOver("unknown"), true);
	assert.equal(hasRecordedOutcome("unknown"), false);
	assert.equal(hasUnresolvedPlatformOwnership({ status: "cleanup_failed" }), true);
	assert.equal(hasUnresolvedPlatformOwnership({ status: "completed" }), false);
	assert.equal(hasUnresolvedPlatformOwnership({ status: "queued" }), false);
});
