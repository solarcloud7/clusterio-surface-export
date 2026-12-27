"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { InstancePlugin } = require("../dist/node/instance.js");
const { LuaInterface } = require("../dist/node/lib/game/lua-interface.js");
const { TransferPlatformRequest } = require("../dist/node/messages.js");

function sourcePlugin(response, routeReply = { success: true, tracked: true }) {
	const plugin = Object.create(InstancePlugin.prototype);
	const order = [];
	const warnings = [];
	plugin.instance = { id: 4, sendTo: async () => response };
	plugin.logger = { info: () => {}, verbose: () => {}, error: () => {}, warn: message => warnings.push(message) };
	plugin.lua = {
		unlockPlatform: async (index, name, jobId) => { order.push(["unlock", index, jobId]); return "SUCCESS"; },
		routeTransferFailed: async (jobId, failure) => {
			order.push(["route", jobId, failure]);
			if (routeReply instanceof Error) throw routeReply;
			return routeReply;
		},
		printToGame: async message => { order.push(["print", message]); },
	};
	return { plugin, order, warnings };
}

test("a refused transfer hands its failure to the planet route after the source is unlocked", async () => {
	const error = "Instance is reconciling its loaded save; retry after recovery completes";
	const { plugin, order } = sourcePlugin({ success: false, safeToUnlockSource: true, error });
	await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.deepEqual(order.map(entry => entry[0]), ["unlock", "route", "print"]);
	assert.deepEqual(order[0], ["unlock", 7, "job-7"]);
	assert.deepEqual(order[1], ["route", "job-7", error]);
});

test("a failure that keeps the source locked is told to the players and to the planet route, and unlocks nothing", async () => {
	for (const [response, state] of [
		[{ success: false, safeToUnlockSource: false, error: "import failed on the destination" }, "committed"],
		[{ success: false, error: "controller exception while transferring." }, "pre_commit"],
		[{ success: false, error: "controller exception while transferring." }, null],
	]) {
		const { plugin, order } = sourcePlugin(response);
		if (state) plugin.lua.getSourceTransferLockState = async () => JSON.stringify({ state });
		await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
		assert.deepEqual(order.map(entry => entry[0]), ["route", "print"]);
		assert.deepEqual(order[0], ["route", "job-7", response.error]);
		assert.match(order[1][1], /^The transfer of platform 'Hauler' stopped: (import failed on the destination|controller exception while transferring)\. The platform stays locked/);
		assert.doesNotMatch(order[1][1], /unlock-platform/, "nobody has shown that the destination has no copy");
	}
});

test("a ship that the controller has already released is not called locked", async () => {
	const { plugin, order } = sourcePlugin({ success: false, error: "The destination refused the import" });
	const asked = [];
	plugin.lua.getSourceTransferLockState = async (...args) => { asked.push(args.slice(0, 2)); return JSON.stringify({ state: "unlocked" }); };
	await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.deepEqual(asked, [["job-7", 7]]);
	assert.deepEqual(order.at(-1), ["print", "Platform 'Hauler' aborted transfer: The destination refused the import"]);
});

test("a ship whose release was refused in the game is called locked", async () => {
	const { plugin, order } = sourcePlugin({ success: false, safeToUnlockSource: true, error: "offline" });
	plugin.lua.unlockPlatform = async () => "ERROR:Unlock refused: platform location unavailable; protection retained";
	await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.match(order.at(-1)[1], /offline\. The platform stays locked/);
	const free = sourcePlugin({ success: false, safeToUnlockSource: true, error: "offline" });
	free.plugin.lua.unlockPlatform = async () => "ERROR:platform_not_locked: Platform not locked: index 7";
	await free.plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.deepEqual(free.order.at(-1), ["print", "Platform 'Hauler' aborted transfer: offline"]);
});

test("a started transfer reports nothing to the planet route", async () => {
	const { plugin, order } = sourcePlugin({ success: true, transferId: "4:job-7" });
	await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.deepEqual(order, []);
});

test("a module without the planet route remote does not change the refusal handling", async () => {
	const { plugin, order, warnings } = sourcePlugin({ success: false, safeToUnlockSource: true, error: "offline" }, new Error("Unknown interface"));
	await plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.deepEqual(order.map(entry => entry[0]), ["unlock", "route", "print"]);
	assert.match(warnings.at(-1), /job-7.*Unknown interface/);
	const refused = sourcePlugin({ success: false, safeToUnlockSource: true, error: "offline" }, { success: false, error: "bad text" });
	await refused.plugin.startControllerTransfer("job-7", 5, 7, "Hauler");
	assert.match(refused.warnings.at(-1), /job-7.*bad text/);
});

test("an abort notice for this instance's transfer reaches the planet route", async () => {
	const { plugin, order } = sourcePlugin(null);
	const message = "Platform 'Hauler' aborted transfer: validation failed";
	assert.deepEqual(await plugin.handleTransferStatusUpdate({ transferId: "4:job-7", platformName: "Hauler", message, color: "red" }), { success: true });
	assert.deepEqual(order, [["route", "job-7", message], ["print", message]]);
	order.length = 0;
	await plugin.handleTransferStatusUpdate({ transferId: "9:job-7", platformName: "Hauler", message, color: "red" });
	await plugin.handleTransferStatusUpdate({ transferId: "observation-3", platformName: "Hauler", message, color: "red" });
	assert.deepEqual(order, [["print", message], ["print", message]], "another instance's transfer is only printed");
});

test("a player's transfer that stops after its export is announced once in the game and never unlocked", async () => {
	const completed = { export_id: "job-7", platform_name: "Hauler", platform_index: 7, destination_instance_id: 5 };
	const readFailed = /'Hauler' stopped and nothing was sent.*still locked.*\/unlock-platform 7$/;
	const sendFailed = /'Hauler' is unknown: session lost\. Keep the platform locked .* recovery/;
	for (const [reply, lostMessage, expected] of [
		["", null, readFailed], ["Cannot execute command", null, readFailed], ["null", null, readFailed],
		['{"platform_name":"Hauler"}', Object, sendFailed], ['{"platform_name":"Hauler"}', TransferPlatformRequest, sendFailed],
	]) {
		const { plugin, order } = sourcePlugin(null);
		const lua = new LuaInterface({ sendRcon: async () => reply }, {});
		plugin.lua.getExportJson = id => lua.getExportJson(id);
		let requests = 0;
		plugin.instance.sendTo = async (_target, message) => {
			if (message instanceof TransferPlatformRequest) requests += 1;
			assert.ok(lostMessage, "a transfer without its export must send nothing");
			if (message instanceof lostMessage) throw new Error("session lost");
		};
		await plugin.handleExportCompleteMeasured(completed);
		assert.deepEqual(order.map(entry => entry[0]), ["print"]);
		assert.match(order[0][1], expected);
		if (expected === sendFailed) assert.doesNotMatch(order[0][1], /unlock-platform/);
		await plugin.handleExportCompleteMeasured({ ...completed, operation_id: "4:job-7" });
		assert.equal(order.length, 1, "the controller reports the transfers it started");
		assert.equal(requests, lostMessage === TransferPlatformRequest ? 1 : 0, "an export with an operation id must not start a second transfer");
	}
});

test("the planet route remote is called with the job and the failure text", async () => {
	const calls = [];
	const lua = new LuaInterface({ sendRcon: async command => { calls.push(command); return '{"success":true,"tracked":true}'; } }, {});
	assert.deepEqual(await lua.routeTransferFailed("job-7", "refused \"now\""), { success: true, tracked: true });
	assert.equal(calls.length, 1);
	assert.match(calls[0], /remote\.call\("surface_export", "route_transfer_failed", "job-7", "refused \\"now\\""\)/);
});
