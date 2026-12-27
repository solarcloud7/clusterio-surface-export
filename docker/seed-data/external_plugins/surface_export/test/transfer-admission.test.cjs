"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { messages, pageRequest, sendFromPage, server, transferCluster } = require("./controller-harness.cjs");
const { InstancePlugin } = require("../dist/node/instance.js");
const { readImportReport } = require("../dist/node/lib/transfers/import-report.js");
const { LuaInterface } = require("../dist/node/lib/game/lua-interface.js");

const PLACES = [{ name: "nauvis", unlocked: true, planet: true }, { name: "aquilo", unlocked: false, planet: true },
	{ name: "solar-system-edge", unlocked: false, planet: false }, { name: "shattered-planet", unlocked: true, planet: false },
	{ name: "surfexp_gateway_hub", unlocked: false, planet: false }];
const to = targetPlanet => new messages.StartPlatformTransferRequest({ ...pageRequest(3), targetPlanet });

/** Nothing on either server was changed, and no transfer waits. */
function assertUntouched({ world }) {
	assert.deepEqual(["ExportPlatformRequest", "ImportPlatformRequest", "UnlockSourcePlatformRequest"].map(world.count), [0, 0, 0]);
	assert.equal(world.controller.plugin.orchestrator.requestQueue.entries.size, 0);
}

test("a place that is locked on the destination refuses the transfer before the ship is locked, and names the place and the server", async t => {
	const cluster = await transferCluster(t);
	cluster.world.locations = PLACES;
	const controller = await cluster.start();
	const answer = await controller.request(to("solar-system-edge"));
	assert.equal(answer.success, false);
	assert.match(answer.error, /"solar-system-edge".*not unlocked.*"server 2"/);
	assert.match(answer.error, /Choose another place/);
	assertUntouched(cluster);
});

for (const [what, place] of [["a planet that nobody there has unlocked", "aquilo"], ["an unlocked place", "shattered-planet"],
	["the Gateway, which the destination unlocks by itself", "surfexp_gateway_hub"], ["a place that the destination does not list", "mod-moon"], ["no place", null]]) {
	test(`a transfer to ${what} is accepted`, async t => {
		const cluster = await transferCluster(t);
		cluster.world.locations = PLACES;
		const answer = await (await cluster.start()).request(to(place));
		assert.equal(answer.success, true, answer.error);
	});
}

test("a destination that cannot say what is unlocked is not reported as locked, and the reason is in the log", async t => {
	const cluster = await transferCluster(t);
	const controller = await cluster.start();
	const answer = await controller.request(to("solar-system-edge"));
	assert.equal(answer.success, true, answer.error);
	assert.ok(controller.log.some(({ level, message }) => level === "warn" && /Unrecognized request/.test(message)));
});

test("the server reads its places from the game", async () => {
	const asked = [];
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.lua = new LuaInterface({ sendRcon: async command => { asked.push(command); return `${JSON.stringify({ locations: PLACES })}\n`; } }, { info() {} });
	assert.deepEqual(messages.SpaceLocationsRequest.Response.fromJSON(await plugin.handleSpaceLocationsRequest()), { locations: PLACES });
	assert.deepEqual(asked, ['/sc rcon.print(remote.call("surface_export", "space_locations"))']);
	plugin.lua = new LuaInterface({ sendRcon: async () => "Cannot execute command. Error: Unknown interface function: space_locations" }, { info() {} });
	await assert.rejects(plugin.handleSpaceLocationsRequest());
});

const flying = "Platform 'ship 3' is flying. Wait until it has stopped at a planet or at the Gateway, then send it again.";

test("a ship that may not leave is refused at once with the game's own reason, and nothing waits in the queue", async t => {
	const cluster = await transferCluster(t);
	cluster.world.refusal = flying;
	const controller = await cluster.start();
	const answer = await controller.request(pageRequest(3));
	assert.deepEqual([answer.success, answer.error], [false, `${flying} Nothing was locked or exported.`]);
	assertUntouched(cluster);
	cluster.world.refusal = null;
	assert.equal((await controller.request(pageRequest(3))).success, true, "the ship has stopped");
	cluster.world.refusal = flying;
	assert.match((await controller.request(pageRequest(3))).message, /already queued/, "a repeated request says what became of the first");
});

for (const [what, list] of [["is not in the list", { platforms: [] }], ["is on a server of an older version", { platforms: [{ platformIndex: 3, platformUid: "boot:3" }] }],
	["cannot be read", { platforms: [], platformError: "RCON failed" }]]) {
	test(`a ship whose state ${what} is not refused here, because the game checks it again before it locks the ship`, async t => {
		const { world, start } = await transferCluster(t);
		const answer = world.answer;
		world.answer = async (id, message) => message instanceof messages.InstanceListPlatformsRequest ? { autoPause: false, tickPaused: false, ...list } : answer(id, message);
		const started = await (await start()).request(pageRequest(3));
		assert.equal(started.success, true, started.error);
	});
}

test("a waiting transfer says which server and which ship it waits for, once for each change", async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	const { orchestrator, subscriptions, recoveryReservations, txLogger } = controller.plugin;
	await sendFromPage(controller, "1:job");
	const sent = [], emit = subscriptions.emitTransferUpdate;
	subscriptions.emitTransferUpdate = operation => {
		sent.push([operation.platformIndex, operation.status, txLogger.buildTransferSummary(operation.transferId, operation).queueReason]);
		return emit.call(subscriptions, operation);
	};
	const [fourth, fifth] = [(await controller.request(pageRequest(4))).transferId, (await controller.request(pageRequest(5))).transferId];
	const reason = async id => (await controller.request(new messages.ListTransactionLogsRequest())).find(row => row.transferId === id).queueReason;
	for (let i = 0; i < 5; i++) await orchestrator.requestQueue.pump();
	assert.equal(await reason(fourth), 'Server "server 1" is busy with "ship 3".');
	assert.equal(await reason(fifth), 'Server "server 1" is busy with "ship 3".');
	assert.deepEqual(sent.filter(([, , text]) => text), [[4, "queued", 'Server "server 1" is busy with "ship 3".'], [5, "queued", 'Server "server 1" is busy with "ship 3".']]);

	await controller.request(new messages.TransferValidationEvent(readImportReport(refusedByTheGame, 2).event), server(2));
	recoveryReservations.set(2, { epoch: "boot", mode: "plugin_history", allowAdoption: false });
	for (let i = 0; i < 5; i++) await orchestrator.requestQueue.pump();
	assert.equal(await reason(fourth), 'Server "server 2" has started and still checks its platforms.');
	assert.equal(await reason(fifth), 'Server "server 1" is busy with "Platform #4".', "it waits behind the other one");

	recoveryReservations.clear();
	world.sourceState = "pre_commit";
	await orchestrator.requestQueue.pump();
	assert.equal(await reason(fourth), undefined, "it left the queue");
	assert.deepEqual(sent.filter(([ship, status, text]) => ship === 4 && status !== "queued" && text), []);
	await orchestrator.requestQueue.pump();
	assert.equal(await reason(fifth), 'Server "server 1" is busy with "Platform #4".');
	assert.equal(sent.filter(([ship, , text]) => ship === 5 && text).length, 2);
});

test("a waiting transfer that only a full disk holds back no longer names a server that is free", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	const { orchestrator: { requestQueue } } = controller.plugin;
	await sendFromPage(controller, "1:job");
	const { transferId } = await controller.request(pageRequest(4));
	const row = async () => (await controller.request(new messages.ListTransactionLogsRequest())).find(entry => entry.transferId === transferId);
	await requestQueue.pump();
	assert.equal((await row()).queueReason, 'Server "server 1" is busy with "ship 3".');
	db.onWrite("surface_export_transfer_queue.json", async () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); });
	await controller.request(new messages.TransferValidationEvent(readImportReport(refusedByTheGame, 2).event), server(2));
	const sent = [];
	controller.plugin.surfaceExportSubscriptions.set({ send: event => sent.push(JSON.parse(JSON.stringify(event)).transfer) }, { transfers: true });
	for (let i = 0; i < 3; i++) await requestQueue.pump();
	const { status, queueReason } = await row();
	assert.deepEqual([status, queueReason], ["queued", null]);
	assert.deepEqual(sent.filter(transfer => transfer.transferId === transferId).map(transfer => transfer.queueReason), [null], "the page takes the old reason back once");
});

test("a waiting transfer never names one that is queued behind it", async t => {
	const { start } = await transferCluster(t);
	const { plugin, request } = await start();
	const { requestQueue } = plugin.orchestrator;
	requestQueue.hooks.busyInstances = () => [1];
	const ids = [];
	for (const ship of [4, 5]) ids.push((await request(pageRequest(ship))).transferId);
	const waits = async () => {
		await requestQueue.pump();
		const rows = await request(new messages.ListTransactionLogsRequest());
		return ids.map(id => rows.find(row => row.transferId === id).queueReason);
	};
	assert.deepEqual(await waits(), ['Server "server 1" is busy.', 'Server "server 1" is busy with "Platform #4".']);
	const imported = await request(new messages.ImportUploadedExportRequest({ targetInstanceId: 1,
		exportData: { platform_name: "uploaded ship", platform: { force: "player" }, entities: [] } }));
	assert.deepEqual(await waits(), Array(2).fill('Server "server 1" is busy with "uploaded ship".'), "it started later, but it runs");
	plugin.activeTransfers.delete(imported.operationId);
	// Its two servers stay reserved until it is recovered, although its own record has ended.
	plugin.pendingTransfers.set("1:old", { transferId: "1:old", sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformName: "old ship" });
	assert.deepEqual(await waits(), Array(2).fill('Server "server 1" is busy with "old ship".'));
});

// The answer of the game when an import stops before a ship exists, as finish_setup_failure in module/core/import-pipeline.lua sends it.
const reason = "The place 'solar-system-edge' is not unlocked on the destination server. Choose another place to arrive at.";
const refusedByTheGame = { job_id: "import", platform_name: "ship 3", success: false, failed_stage: "setup", error: reason,
	validation: { success: false, failedStage: "setup", mismatchDetails: reason }, transfer_id: "1:job", source_instance_id: 1 };

for (const [how, refuse] of [
	["reported by the server", ({ controller }) => controller.request(new messages.TransferValidationEvent(readImportReport(refusedByTheGame, 2).event), server(2))],
	["read by the controller, because the report was lost", async ({ controller, world }) => {
		world.result = refusedByTheGame;
		controller.plugin.orchestrator.observationDue.set("1:job", 0);
		await controller.plugin.orchestrator.observeJobs();
	}],
]) {
	test(`a place that the destination refuses later releases the original: ${how}`, async t => {
		const { world, start } = await transferCluster(t);
		const controller = await start();
		await sendFromPage(controller, "1:job");
		assert.equal(world.count("ImportPlatformRequest"), 1);
		await refuse({ controller, world });
		const { status, sourceRollback, error } = controller.plugin.activeTransfers.get("1:job");
		assert.deepEqual([status, sourceRollback, error, world.sourceState], ["failed", "succeeded", reason, "unlocked"]);
		assert.deepEqual(["UnlockSourcePlatformRequest", "DeleteSourcePlatformRequest", "DestinationTransferGateRequest"].map(world.count), [1, 0, 0]);
		assert.equal(controller.plugin.pendingTransfers.size, 0);
	});
}

test("a place that the destination refuses at once releases the original", async t => {
	const { world, start } = await transferCluster(t);
	const answer = world.answer;
	world.answer = async (instanceId, message) => message instanceof messages.ImportPlatformRequest
		? { success: false, error: reason } : answer(instanceId, message);
	const controller = await start();
	await sendFromPage(controller, "1:job");
	assert.deepEqual([controller.plugin.activeTransfers.get("1:job").status, world.sourceState], ["failed", "unlocked"]);
	assert.deepEqual(["UnlockSourcePlatformRequest", "DeleteSourcePlatformRequest"].map(world.count), [1, 0]);
});
