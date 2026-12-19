"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { InstancePlugin } = require("../dist/node/instance");

const request = { platformIndex: 3, platformName: "ship", forceName: "player", exportId: "job" };
const passengers = [{ name: "alice", items: [{ name: "power-armor", count: 1 }] }];

function source() {
	const noop = () => {};
	const deletes = [], manifests = [];
	const recorded = Promise.withResolvers(), durable = Promise.withResolvers();
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.instance = { id: 1, sendTo: noop };
	plugin.logger = { info: noop, warn: noop, error: noop };
	plugin.retirementJournal = {
		retire(record) { recorded.resolve(record); return durable.promise; },
		snapshot: () => ({ retirements: [] }),
	};
	plugin.lua = {
		sourceRecovery: async () => JSON.stringify({ success: true, platformUid: "uid:3", surfaceIndex: 5 }),
		deleteSourcePlatform: async (...args) => { deletes.push(args); return "SUCCESS"; },
		passengerManifest: async exportId => { manifests.push(exportId); return passengers; },
	};
	return { plugin, recorded: recorded.promise, durable, deletes, manifests };
}

test("source deletion waits for durable retirement and passes the retired identity to Lua exactly once", async () => {
	const { plugin, recorded, durable, deletes, manifests } = source();
	const result = plugin.handleDeleteSourcePlatform(request);
	const record = await recorded;
	assert.deepEqual(record, { platformUid: "uid:3", surfaceIndex: 5, platformIndex: 3, forceName: "player", exportId: "job" });
	assert.deepEqual(deletes, []);
	durable.resolve();
	assert.deepEqual(await result, { success: true, passengers });
	assert.deepEqual(deletes, [[3, "ship", "player", "job", record.platformUid]]);
	assert.deepEqual(manifests, ["job"]);
});

test("failed retirement leaves the ship and its passengers untouched", async () => {
	const { plugin, recorded, durable, deletes, manifests } = source();
	const result = plugin.handleDeleteSourcePlatform(request);
	await recorded;
	durable.reject(new Error("Journal disk full"));
	assert.deepEqual(await result, { success: false, error: "Journal disk full" });
	assert.deepEqual(deletes, []);
	assert.deepEqual(manifests, []);
});

test("a missing passenger manifest reports that the source was already deleted", async () => {
	const { plugin, durable, deletes } = source();
	durable.resolve();
	plugin.lua.passengerManifest = async () => { throw new Error("rcon timeout"); };
	assert.deepEqual(await plugin.handleDeleteSourcePlatform(request),
		{ success: false, error: "Source deleted; passenger manifest unavailable: rcon timeout" });
	assert.equal(deletes.length, 1);
});
