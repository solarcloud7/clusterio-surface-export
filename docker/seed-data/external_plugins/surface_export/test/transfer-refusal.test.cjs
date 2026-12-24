"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { InstancePlugin } = require(path.join(__dirname, "..", "dist", "node", "instance.js"));

const refusal = "Platform 'Ship: one' is flying. Wait until it has stopped at a planet or at the Gateway, then send it again.";
function instance(lua) {
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.logged = [];
	plugin.logger = { info: message => plugin.logged.push(message), error() {} };
	plugin.lua = lua;
	return plugin;
}

test("a refused transfer reports the game's own reason, and is not taken for an unknown outcome", async () => {
	const plugin = instance({ exportPlatform: async () => `EXPORT_FAILED:${refusal}\n` });
	assert.deepEqual(await plugin.exportPlatform(3, "player", 2, "operation", "uid"), { success: false, error: refusal });
	assert.deepEqual(await plugin.exportPlatform(3, "player", null), { success: false, error: `Export failed - ${refusal}` },
		"a download still says that an export failed");
});

test("a refusal that names a platform with a line break in its name is not taken for a started export", async () => {
	const plugin = instance({ exportPlatform: async () => `EXPORT_FAILED:${refusal.replace("Ship: one", "Ship\none")}\n` });
	assert.deepEqual(await plugin.exportPlatform(3, "player", 2, "operation", "uid"), { success: false, error: refusal.replace("Ship: one", "Ship one") });
	const started = instance({ exportPlatform: async () => "a line of another mod\n004_Ship_epoch\n" });
	assert.deepEqual(await started.exportPlatform(3, "player", 2, "operation", "uid"), { success: true, exportId: "004_Ship_epoch" });
	assert.ok(started.logged.includes("Export queued: 004_Ship_epoch"), "the game has only accepted the export");
	assert.doesNotMatch(started.logged.join("\n"), /completed/i);
});

test("the platform list says which platforms may not be sent", async () => {
	const plugin = instance({ listPlatformsJson: async () => [
		{ platform_index: 3, platform_name: "Ship: one", transfer_refusal: refusal }, { platform_index: 4, platform_name: "Two" },
	] });
	assert.deepEqual((await plugin.listPlatforms("player")).map(platform => platform.transferRefusal), [refusal, null]);
});
