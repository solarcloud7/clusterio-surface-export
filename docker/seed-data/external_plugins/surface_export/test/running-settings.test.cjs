"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readSettings } = require("../dist/node/shared/running-settings.js");
const { GetRunningSettingsRequest } = require("../dist/node/messages.js");
const { InstancePlugin } = require("../dist/node/instance.js");

const sample = { epoch: "new", configured: true, profile_batches: false, batch_size: 51,
	planets: ["nauvis", "gleba"], passenger_carry_armor: false, debug_mode: 0, belt_capture_budget: -1 };
const read = (data, scope = "instance") => readSettings(JSON.stringify(data), 32, "new", scope).values;

test("settings readback separates permissions and preserves false, missing and invalid values", () => {
	assert.deepEqual(read(sample), { "surface_export.planets": "nauvis,gleba",
		"surface_export.batch_size": 51, "surface_export.profile_batches": false });
	assert.deepEqual(read(sample, "passengers"), { "surface_export.passenger_carry_armor": false });
	assert.deepEqual(read({ ...sample, configured: false }), { "surface_export.planets": "nauvis,gleba" });
	assert.throws(() => read({ ...sample, epoch: "old" }));
	assert.throws(() => readSettings("", 32, "new", "instance"));
	for (const scope of ["passengers", "instance"]) {
		const expected = scope === "instance" ? "core.instance.get_config" : "core.controller.get_config";
		const checked = [];
		GetRunningSettingsRequest.permission({ checkPermission: p => checked.push(p) }, { data: { scope } });
		assert.deepEqual(checked, ["surface_export.ui.view", expected]);
		assert.throws(() => GetRunningSettingsRequest.permission({ checkPermission(p) {
			if (p === expected) throw Error("denied");
		} }, { data: { scope } }), /denied/);
	}
});

test("do not attribute a late RCON read to a new game or an incomplete startup", async () => {
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.instance = { id: 32, sendRcon: async () => JSON.stringify(sample) };
	plugin.timingEpoch = "new";
	const query = new GetRunningSettingsRequest(32, "instance");
	await assert.rejects(plugin.readRunningSettings(query), /Startup incomplete/);
	plugin.recoveryStatus = { state: "ready" };
	assert.deepEqual((await plugin.readRunningSettings(query)).values, read(sample));
	const pending = plugin.readRunningSettings(query);
	plugin.timingEpoch = "other";
	await assert.rejects(pending, /stopped or replaced/);
});
