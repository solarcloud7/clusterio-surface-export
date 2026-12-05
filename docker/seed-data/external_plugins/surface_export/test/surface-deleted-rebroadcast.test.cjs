"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));

function harness() {
	const broadcasts = [];
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.subscriptions = { queueTreeBroadcast: forceName => broadcasts.push(forceName) };
	return { plugin, broadcasts };
}

const DELETION_EVENT = { instanceId: 1, platformName: "", forceName: "player" };
const STATE_CHANGE_EVENT = { instanceId: 1, platformName: "lab-fixture", forceName: "player" };

test("a surface deletion reaches subscribers even though it names no platform", async () => {
	const { plugin, broadcasts } = harness();

	await ControllerPlugin.prototype.handlePlatformStateChanged.call(plugin, DELETION_EVENT);

	assert.deepEqual(broadcasts, ["player"],
		"the deleted platform's row survives in the canvas until a tree rebuild is broadcast");
});

test("a named platform state change also reaches subscribers", async () => {
	const { plugin, broadcasts } = harness();

	await ControllerPlugin.prototype.handlePlatformStateChanged.call(plugin, STATE_CHANGE_EVENT);

	assert.deepEqual(broadcasts, ["player"]);
});

test("the empty string is the shape the instance actually sends", () => {
	const instanceSource = require("node:fs").readFileSync(path.join(__dirname, "..", "instance.ts"), "utf8");

	assert.match(instanceSource, /platformName:\s*String\(data\.platform_name \|\| ""\)/,
		"the Lua omits platform_name on deletion and the instance coerces it to \"\" — if this becomes "
		+ "null or undefined the deletion path still works, but these tests would stop pinning the real wire");
});
