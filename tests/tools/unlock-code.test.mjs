import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { createCluster, DIST } from "./lineage-seams.harness.mjs";

const binary = process.env.SE_TEST_LUA;
const skip = binary ? false : "set SE_TEST_LUA and SE_PLUGIN_DIST (CI runs this on Lua 5.2 after building the plugin)";

/** Asks the real game code to unlock ship `index`, the way the plugin does it, and says whether nothing was left to release. */
async function unlock(cluster, index, job = "job") {
	const { isBenignUnlockError } = createRequire(import.meta.url)(path.join(DIST, "helpers.js"));
	const printed = String(await cluster.instances.get(1).lua.unlockPlatform(index, undefined, job)).trim();
	const reply = await cluster.instances.get(1).handleUnlockSourcePlatform({ platformIndex: index, operationId: `1:${job}` });
	assert.equal(reply.success, false);
	assert.equal(isBenignUnlockError(printed), isBenignUnlockError(reply.error), "the server and the controller read the same answer differently");
	return { free: isBenignUnlockError(printed), printed };
}
const reword = cluster => cluster.world(1).eval(`(function()
	local unlock = harness.SurfaceLock.unlock_platform
	harness.SurfaceLock.unlock_platform = function(...)
		local ok, err = unlock(...)
		return ok, err and "this ship moves freely"
	end
	return true
end)()`);

test("a ship that is not locked is recognized by a code, whatever the sentence says", { skip }, async () => {
	const cluster = await createCluster({ binary, ids: [1] });
	try {
		const ship = await cluster.create(1, "ship");
		assert.equal((await unlock(cluster, ship)).free, true);
		await cluster.world(1).eval("(function() storage.locked_platforms = nil return true end)()");
		assert.equal((await unlock(cluster, ship)).free, true, "a save that never had a lock");
		await reword(cluster);
		const { free, printed } = await unlock(cluster, ship);
		assert.match(printed, /this ship moves freely/);
		assert.equal(free, true);
	} finally { await cluster.close(); }
});

test("a ship that stays protected is never taken for a free one", { skip }, async () => {
	const cluster = await createCluster({ binary, ids: [1] });
	try {
		const ship = await cluster.create(1, "platform_not_locked: No locked platforms");
		const job = await cluster.world(1).eval(`harness.async.queue_export(${ship}, "player", "harness", 2)`);
		assert.equal((await unlock(cluster, ship, "other")).free, false, "another transfer owns the lock");
		await cluster.world(1).eval(`(function() assert(harness.SurfaceLock.commit_source_transfer_lock(${ship}, ${JSON.stringify(job)})) return true end)()`);
		const committed = await unlock(cluster, ship, job);
		assert.match(committed.printed, /platform_not_locked/, "the refusal names the ship");
		assert.equal(committed.free, false, "the ship moved, and only its name looks like the code");
		assert.equal((await cluster.platform(1, ship)).usable, false);

		const free = await cluster.create(1, "free");
		await cluster.world(1).eval("(function() storage.source_recovery_ready = false return true end)()");
		assert.equal((await unlock(cluster, free)).free, false, "the startup check has not looked at this ship yet");
		assert.equal((await unlock(cluster, ship, job)).free, false);
	} finally { await cluster.close(); }
});
