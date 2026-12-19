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

test("a surface deletion reaches subscribers even though it names no platform", async () => {
	const { plugin, broadcasts } = harness();

	await ControllerPlugin.prototype.handlePlatformStateChanged.call(plugin, DELETION_EVENT);

	assert.deepEqual(broadcasts, ["player"],
		"the deleted platform's row survives in the canvas until a tree rebuild is broadcast");
});
