const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const pluginRoot = path.resolve(__dirname, "..");

function read(relPath) {
	return fs.readFileSync(path.join(pluginRoot, relPath), "utf8");
}

test("stage refuses a second hold on the same platform under a different transfer id", () => {
	const hold = read("module/core/destination-hold.lua");
	assert.match(hold, /function find_hold_for_platform\(holds, surface_index, platform_index, except_transfer_id\)/);
	assert.match(hold, /find_hold_for_platform\(holds, surface\.index, platform\.index, transfer_id\)/);
	assert.match(hold, /platform is already held by transfer_id/);
});

test("surface lock cargo pod completion preserves descending overflow via recover-and-spill", () => {
	const lock = read("module/utils/surface-lock.lua");
	assert.match(lock, /state == "descending" or state == "parking"/);
	assert.match(lock, /recover_pod_cargo_to_hub_and_spill\(pod, hub, surface\)/);
	assert.match(lock, /stack\.count = remainder/);
	assert.match(lock, /stack\.clear\(\)/);
	assert.match(lock, /surface\.spill_item_stack/);
	assert.doesNotMatch(lock, /pod\.force_finish_descending\(/);
});
test("unlock_platform defers not-live ownership to an active destination hold", () => {
	const lock = read("module/utils/surface-lock.lua");
	const unlockAt = lock.indexOf("local function unlock_platform(platform_index, expected_name,");
	const identityAt = lock.indexOf("Platform index reused since lock", unlockAt);
	const holdCheckAt = lock.indexOf("SurfaceLock.destination_hold_owns_surface", unlockAt);
	const restoreAt = lock.indexOf("local restored = unfreeze_entities", unlockAt);
	const holdBranch = lock.slice(holdCheckAt, restoreAt);

	assert.match(lock, /function SurfaceLock\.destination_hold_owns_surface\(surface, platform\)/);
	assert.notEqual(unlockAt, -1);
	assert.notEqual(identityAt, -1);
	assert.notEqual(holdCheckAt, -1);
	assert.notEqual(restoreAt, -1);
	assert.ok(identityAt < holdCheckAt, "hold ownership check must run after the existing surface identity tripwire");
	assert.ok(holdCheckAt < restoreAt, "hold ownership check must run before any restore side effects");
	assert.match(holdBranch, /storage\.locked_platforms\[platform_index\] = nil/);
	assert.match(holdBranch, /destination hold .* owns .* not restoring/i);
	assert.doesNotMatch(holdBranch, /unfreeze_entities/);
	assert.doesNotMatch(holdBranch, /set_surface_hidden/);
	assert.doesNotMatch(holdBranch, /platform\.paused/);
	const helperAt = lock.indexOf("function SurfaceLock.destination_hold_owns_surface");
	assert.notEqual(helperAt, -1, "destination_hold_owns_surface must exist");
	const helperEnd = lock.indexOf("\nfunction SurfaceLock.lock_platform", helperAt);
	assert.notEqual(helperEnd, -1, "the helper must be bounded by the next function, not by a comment");
	assert.doesNotMatch(lock.slice(helperAt, helperEnd), /force_name/);
});
