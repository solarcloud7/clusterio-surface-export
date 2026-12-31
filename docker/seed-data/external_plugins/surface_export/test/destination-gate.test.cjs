"use strict";

// Characterization tests for DestinationGate typed outcomes:
// structured failure codes, legacy string fallback, and network unavailability.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const messages = require("../dist/node/messages.js");
const {
	verifyDestinationHold,
	activateDestinationHold,
	discardDestinationHold,
} = require("../dist/node/lib/transfers/destination-gate.js");

const hostWith = handler => ({ controller: { sendTo: async (dst, msg) => handler(dst, msg) } });

test("verifyDestinationHold returns typed verified, no_hold (structured or legacy), refused, and unavailable outcomes", async () => {
	const verified = await verifyDestinationHold(
		hostWith(() => ({ success: true, lineage: "lineage:b:3", generation: 1, localCopy: true })),
		messages, 2, "1:job",
	);
	assert.deepEqual(verified, { kind: "verified", lineage: "lineage:b:3", generation: 1, localCopy: true });

	// Current Lua structured failure code (no English string parsing required)
	const structuredNoHold = await verifyDestinationHold(
		hostWith(() => ({ success: false, code: "no_hold", error: "any localized or updated text" })),
		messages, 2, "1:job",
	);
	assert.equal(structuredNoHold.kind, "no_hold");

	// Backwards compatibility with older Lua modules that omit `code`
	const legacyNoHold = await verifyDestinationHold(
		hostWith(() => ({ success: false, error: "No destination hold for transfer_id 1:job" })),
		messages, 2, "1:job",
	);
	assert.equal(legacyNoHold.kind, "no_hold");

	const refused = await verifyDestinationHold(
		hostWith(() => ({ success: false, code: "hold_invalid", error: "Held platform is missing" })),
		messages, 2, "1:job",
	);
	assert.deepEqual(refused, { kind: "refused", error: "Held platform is missing" });

	const unavailable = await verifyDestinationHold(
		hostWith(() => { throw new Error("Session Closed"); }),
		messages, 2, "1:job",
	);
	assert.deepEqual(unavailable, { kind: "unavailable", error: "Session Closed" });
});

test("activateDestinationHold and discardDestinationHold distinguish success, refusal, and transport error", async () => {
	assert.deepEqual(
		await activateDestinationHold(hostWith(() => ({ success: true, arrivalName: "Odyssey" })), messages, 2, "1:job"),
		{ kind: "activated", arrivalName: "Odyssey", warnings: undefined },
	);
	assert.deepEqual(
		await activateDestinationHold(hostWith(() => ({ success: false, error: "hold missing" })), messages, 2, "1:job"),
		{ kind: "refused", error: "hold missing" },
	);
	assert.deepEqual(
		await activateDestinationHold(hostWith(() => { throw new Error("timeout"); }), messages, 2, "1:job"),
		{ kind: "unavailable", error: "timeout" },
	);

	assert.deepEqual(
		await discardDestinationHold(hostWith(() => ({ success: true })), messages, 2, "1:job"),
		{ kind: "discarded" },
	);
	assert.deepEqual(
		await discardDestinationHold(hostWith(() => ({ success: false, error: "evacuation failed" })), messages, 2, "1:job"),
		{ kind: "refused", error: "evacuation failed" },
	);
	assert.deepEqual(
		await discardDestinationHold(hostWith(() => { throw new Error("Session Lost"); }), messages, 2, "1:job"),
		{ kind: "unavailable", error: "Session Lost" },
	);
});
