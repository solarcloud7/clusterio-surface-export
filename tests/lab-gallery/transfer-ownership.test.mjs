import test from "node:test";
import assert from "node:assert/strict";
import { waitForOwnership } from "./transfer-ownership.mjs";
import { transferPlatform } from "./batch-lifecycle.mjs";

test("a source refusal reports the exact queued job without waiting for an import or trusting another job", async () => {
	let saved;
	const io = {
		dropMarker: () => "start", transferFailureLines: () => [],
		rcon: () => "[2/2] ✓ Export queued: 123_test\n",
		filesNewerThanMarker: () => ["another"], readContainerJson: () => ({ transfer_id: "3:122_other" }),
		lua: () => ({ job: "123_test", failed: true, present: true, locked: false, reason: "missing name_tag" }),
		recordFailure: d => { saved = d; }, sleep: () => assert.fail("waited for an impossible import"),
	};
	await assert.rejects(transferPlatform(io, 1, 72, 4, "tag"), /123_test.*missing name_tag.*present=true, locked=false/);
	assert.equal(saved.stage, "export");
	io.rcon = () => "Transfer failed: platform missing";
	await assert.rejects(transferPlatform(io, 1, 72, 4, "tag"), /platform missing/);
});

const sent = { index: 10, name: "ship", source: 1, destination: 2,
	result: { transfer_id: "123:example", platform_name: "ship", validation_success: true } };
const gone = { success: true, platform: -1, live: -1, original: false, held: false };
const live = { success: true, platform: 7, live: 7, receiptMatches: true, held: false };

test("an absent or still-held destination receipt cannot prove arrival even after source deletion", async () => {
	for (const target of [{ ...live, held: true }, { ...live, live: -1 }, { ...live, live: 8 },
		{ ...live, receiptMatches: false }, { ...live, platform: 0, live: 0 }]) {
		await assert.rejects(waitForOwnership({ lua: host => host === 1 ? gone : target }, sent,
			{ timeout: 0 }), /did not settle/);
	}
	await assert.rejects(waitForOwnership({ lua: () => ({ success: false, error: "unavailable" }) }, sent), /unavailable/);
	await waitForOwnership({ lua: host => host === 1 ? gone : live }, sent);
});

test("a refused platform must return to its source unlocked before the next transfer", async () => {
	const refusal = { ...sent, rollback: true, result: { ...sent.result, validation_success: false } };
	let locked = true;
	const cluster = { lua: host => host === 1 ? { success: true, platform: 10, original: true, live: -1, locked } : gone };
	await waitForOwnership(cluster, refusal, { delay: async () => { locked = false; } });
	assert.equal(locked, false);
});
