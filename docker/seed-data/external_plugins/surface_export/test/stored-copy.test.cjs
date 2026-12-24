"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Address } = require("@clusterio/lib");
const { messages, pageRequest, sendFromGame, sendFromPage, transferCluster } = require("./controller-harness.cjs");

const administrator = new Address(Address.control, 1);
/** clusterioctl surface-export transfer <exportId> 2 */
const sendStoredCopy = controller => controller.request(new messages.TransferPlatformRequest({ exportId: "1:download", targetInstanceId: 2 }), administrator);

async function storedCopy(t, sourceState) {
	const { world, start } = await transferCluster(t);
	const answer = world.answer;
	world.asked = [];
	world.answer = async (id, message) => {
		if (message instanceof messages.GetSourceTransferLockStateRequest) world.asked.push([id, message.transferId, message.platformIndex, message.forceName]);
		return answer(id, message);
	};
	world.sourceState = sourceState;
	const controller = await start();
	await controller.deliver(new messages.PlatformExportEvent({ exportId: "download", platformName: "ship 3", platformIndex: 3, instanceId: 1, timestamp: Date.now(),
		exportData: { platform_name: "ship 3", platform: { name: "ship 3", force: "player" }, entities: [], lineage: "lineage:boot:3", generation: 0 } }));
	return { world, controller };
}

for (const [what, state, safe, says] of [
	["flies on", "unlocked", true, /start a normal transfer/i],
	["is locked for another transfer, or is another ship", "identity_mismatch", true, /start a normal transfer/i],
	["is already being deleted", "committed", false, /start a normal transfer/i],
	["is already gone", "source_gone_matching_transfer", false, /start a normal transfer/i],
	["is on a server that cannot answer", "unknown/offline", true, /could not be asked.*try again/i],
]) {
	test(`a stored copy is not sent when the original ${what}`, async t => {
		const { world, controller } = await storedCopy(t, state);
		const { success, safeToUnlockSource, error } = await sendStoredCopy(controller);
		assert.deepEqual([success, safeToUnlockSource], [false, safe]);
		assert.match(error, says);
		assert.match(error, /Nothing was sent/);
		assert.deepEqual(world.asked, [[1, "download", 3, "player"]]);
		assert.deepEqual(["ImportPlatformRequest", "DeleteSourcePlatformRequest"].map(world.count), [0, 0]);
		assert.equal(controller.plugin.activeTransfers.size, 0);
		assert.deepEqual([...controller.plugin.orchestrator.requestQueue.handoffs], [], "the copy can still be sent when its original is locked for it");
	});
}

test("a stored copy whose original is locked for exactly this export is sent", async t => {
	const { world, controller } = await storedCopy(t, "pre_commit");
	const answer = await sendStoredCopy(controller);
	assert.equal(answer.success, true, answer.error);
	assert.equal(world.count("ImportPlatformRequest"), 1);
});

test("the question fails with the connection, and nothing is sent", async t => {
	const { world, controller } = await storedCopy(t, "pre_commit");
	const answer = world.answer;
	controller.plugin.controller.sendTo = async ({ instanceId }, message) => {
		if (message instanceof messages.GetSourceTransferLockStateRequest) throw new Error("Session Lost");
		return answer(instanceId, message);
	};
	const { success, error } = await sendStoredCopy(controller);
	assert.equal(success, false);
	assert.match(error, /could not be asked/);
	assert.equal(world.count("ImportPlatformRequest"), 0);
});

test("a normal transfer from the page and one from the game still pass", async t => {
	for (const send of [controller => sendFromPage(controller, "1:job"), controller => sendFromGame(controller)]) {
		const { world, start } = await transferCluster(t);
		await send(await start());
		assert.equal(world.count("ImportPlatformRequest"), 1);
		assert.equal(world.controller.plugin.activeTransfers.get("1:job").status, "awaiting_validation");
	}
});

test("a normal transfer whose server stops answering after the lock keeps its ship protected until it is unlocked", async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	const answer = world.answer;
	let away = false;
	controller.plugin.controller.sendTo = async ({ instanceId }, message) => {
		if (message instanceof messages.GetSourceTransferLockStateRequest) away = true;
		if (away && instanceId === 1) throw new Error("Session Lost");
		return answer(instanceId, message);
	};
	assert.equal((await controller.request(pageRequest(3))).success, true);
	const { orchestrator } = controller.plugin;
	await orchestrator.requestQueue.pump();
	const [operation] = controller.plugin.activeTransfers.values();
	for (let i = 0; i < 200 && !operation.timingPendingRecovery; i++) await new Promise(resolve => setTimeout(resolve, 5));
	assert.equal(operation.timingPendingRecovery, true, "the ship is locked and nobody has unlocked it");
	assert.equal(world.count("ImportPlatformRequest"), 0);
	away = false;
	controller.plugin.controller.sendTo = async ({ instanceId }, message) => message instanceof messages.JobsStatusRequest
		? { version: 1, epoch: "boot", observedTick: 1, jobs: message.jobs.map(job => ({ ...job, state: "completed" })) } : answer(instanceId, message);
	orchestrator.observationDue.set(operation.transferId, 0);
	await orchestrator.observeJobs();
	assert.deepEqual([operation.status, operation.timingPendingRecovery, world.sourceState], ["failed", false, "unlocked"]);
	assert.equal(world.count("ImportPlatformRequest"), 0);
});
