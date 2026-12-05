"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { InstancePlugin } = require(path.join(__dirname, "..", "dist", "node", "instance.js"));

test("the platform list carries no flight-time estimate or departure tick, even from a module that still sends them", async () => {
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.logger = { error: message => assert.fail(message) };
	plugin.lua = {
		listPlatformsJson: async () => [{
			platform_index: 3, platform_name: "Ship", force_name: "player", current_target: "vulcanus",
			state: "on_the_path", speed: 1.5, departure_tick: 5, estimated_duration_ticks: 900,
		}],
	};

	const [platform] = await plugin.listPlatforms("player");

	assert.equal(platform.platformName, "Ship");
	assert.equal(platform.currentTarget, "vulcanus");
	assert.deepEqual(Object.keys(platform).filter(key => /estimate|departure/i.test(key)), [],
		"the controller and web would receive a flight-time estimate or departure tick");
});
