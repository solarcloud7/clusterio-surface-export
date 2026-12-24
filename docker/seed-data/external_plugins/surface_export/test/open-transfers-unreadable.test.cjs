"use strict";

// A damaged list of open transfers is kept as it is. Nothing new starts, and nothing it may own is deleted or released.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Address, atomicOverwriteFile } = require("@clusterio/lib");
const { database, messages, startController } = require("./controller-harness.cjs");

const OPEN = "surface_export_pending_transfers.json", LINKS = "surface_export_gateways.json", REGISTRY = "surface_export_lineage_registry.json";
const ID = "1:job";
const server = id => new Address(Address.instance, id);

function shipExport(jobId, platformIndex, lineage) {
	return new messages.PlatformExportEvent({ exportId: jobId, platformName: `ship ${platformIndex}`, platformIndex, instanceId: 1, timestamp: Date.now(),
		exportData: { platform_name: `ship ${platformIndex}`, platform: { name: `ship ${platformIndex}`, force: "player" }, entities: [], lineage, generation: 0 } });
}

/** Two servers with one ship under way from 1 to 2. `hold` is the copy that waits on server 2. */
function servers() {
	const world = { sent: [], hold: null, sourceState: "pre_commit" };
	world.count = name => world.sent.filter(entry => entry.name === name).length;
	world.answer = async (instanceId, message) => {
		const name = message.constructor.name;
		world.sent.push({ instanceId, name, action: message.action, operationId: message.operationId });
		if (message instanceof messages.InstanceListPlatformsRequest) {
			return { autoPause: false, tickPaused: false, platforms: [{ platformIndex: 3, platformName: "ship 3", platformUid: "boot:3", forceName: "player" }] };
		}
		if (message instanceof messages.LineagePresenceRequest) return { success: true, lineages: message.lineages.map(lineage => ({ lineage, present: false })) };
		if (message instanceof messages.ImportPlatformRequest) {
			if (message.exportData._transferId) world.hold = { transferId: message.exportData._transferId, lineage: message.exportData._lineage, generation: 1 };
			return { success: true, jobId: "import", epoch: "boot" };
		}
		if (message instanceof messages.DestinationTransferGateRequest) {
			return world.hold?.transferId === message.transferId ? { success: true, ...world.hold } : { success: false, error: "No verified destination hold" };
		}
		if (message instanceof messages.GetSourceTransferLockStateRequest) return { state: world.sourceState, transferId: message.transferId };
		if (message instanceof messages.DeleteSourcePlatformRequest) return { success: true, passengers: [] };
		if (message instanceof messages.UnlockSourcePlatformRequest) { world.sourceState = "unlocked"; return { success: true }; }
		if (message instanceof messages.JobsStatusRequest) {
			return { version: 1, epoch: "boot", observedTick: 1, jobs: message.jobs.map(job => ({ ...job, state: "unavailable" })) };
		}
		if (message instanceof messages.ExportPlatformRequest) {
			await world.controller.request(shipExport("job", message.platformIndex, "lineage:boot:3"), server(1));
			return { success: true, exportId: "job" };
		}
		return { success: true };
	};
	return world;
}

async function cluster(t) {
	const db = await database(t), world = servers();
	await db.write(LINKS, { version: 2, links: [[1, 2]] });
	await db.write(REGISTRY, { version: 1, entries: [] });
	const start = async () => world.controller = await startController(t, db.dir, world.answer);
	return { db, world, start };
}

/** Sends the ship as the game does it: the ship is already locked and exported when the controller is asked. */
async function sendFromGame(controller, jobId = "job", platformIndex = 3) {
	await controller.request(shipExport(jobId, platformIndex, `lineage:boot:${platformIndex}`), server(1));
	return controller.request(new messages.TransferPlatformRequest({ exportId: `1:${jobId}`, targetInstanceId: 2,
		sourceInstanceId: 1, sourceExportId: jobId }), server(1));
}

const sendFromPage = (controller, platformIndex = 3) => controller.request(new messages.StartPlatformTransferRequest({ sourceInstanceId: 1,
	sourcePlatformIndex: platformIndex, sourcePlatformUid: `boot:${platformIndex}`, targetInstanceId: 2, forceName: "player" }));

const verdict = success => new messages.TransferValidationEvent({ transferId: ID, platformName: "ship 3", sourceInstanceId: 1, success,
	validation: success ? { itemCountMatch: true, fluidCountMatch: true } : { itemCountMatch: false, mismatchDetails: "3 iron plates are missing" } });

/** A ship is under way, the controller stops, and its list of open transfers is damaged. */
async function damaged(t) {
	const { db, world, start } = await cluster(t);
	let controller = await start();
	assert.equal((await sendFromPage(controller)).success, true);
	for (let i = 0; i < 200 && controller.plugin.activeTransfers.get(ID)?.status !== "awaiting_validation"; i++) {
		await controller.plugin.orchestrator.requestQueue.pump();
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	await db.written(OPEN);
	await controller.stop();
	const intact = await db.text(OPEN);
	assert.equal(JSON.parse(intact)[0].transferId, ID);
	const broken = intact.slice(0, -10);
	await db.write(OPEN, broken);
	controller = await start();
	world.sent.length = 0;
	return { db, world, start, controller, broken,
		unchanged: async () => { await db.written(OPEN); assert.equal(await db.text(OPEN), broken, "the damaged list of open transfers was overwritten"); },
		repair: async () => { await controller.stop(); await db.write(OPEN, intact); return start(); } };
}

function assertRefusal(error) {
	assert.match(error, new RegExp(OPEN));
	assert.match(error, /[Rr]epair/);
	assert.match(error, /restart the controller/);
	assert.doesNotMatch(error, /JSON|SyntaxError|se-controller-/, "the raw error and the full path belong in the log");
}

test("a transfer from the page is refused, and the damaged list keeps every byte", async t => {
	const { world, controller, unchanged } = await damaged(t);
	const result = await sendFromPage(controller, 4);
	assert.equal(result.success, false, "a transfer was queued although open transfers are unknown");
	assertRefusal(result.error);
	assert.match(result.error, /Nothing was locked or exported/);
	await controller.plugin.orchestrator.requestQueue.pump();
	assert.equal(world.count("ExportPlatformRequest"), 0);
	await unchanged();
});

test("a ship sent from the game is refused with its release, and the damaged list keeps every byte", async t => {
	const { world, controller, unchanged } = await damaged(t);
	const result = await sendFromGame(controller, "job-2", 4);
	assert.equal(world.count("ImportPlatformRequest"), 0, "a new transfer started although its entry cannot be saved");
	assert.equal(result.success, false);
	assert.equal(result.safeToUnlockSource, true, "the server keeps the ship locked and tells nobody why");
	assertRefusal(result.error);
	await unchanged();
});

test("an export that was handed over before the damage is never released by a repeated request", async t => {
	const { world, controller, unchanged } = await damaged(t);
	const result = await sendFromGame(controller);
	assert.notEqual(result.safeToUnlockSource, true, "the original would exist beside the copy on the destination");
	assert.equal(world.count("ImportPlatformRequest"), 0);
	await unchanged();
});

test("nothing writes over a damaged list", async t => {
	const { controller, unchanged } = await damaged(t);
	controller.plugin.persistPendingTransfer({ transferId: "1:other", sourceInstanceId: 1, sourcePlatformIndex: 4, sourcePlatformName: "ship 4",
		forceName: "player", targetInstanceId: 2, startedAt: 1, exportId: "1:other", sourceExportId: "other" });
	await unchanged();
	await assert.rejects(controller.plugin.persistPendingTransfers("1:other"), error => { assertRefusal(error.message); return true; });
	controller.plugin.removePendingTransfer("1:other");
	await unchanged();
});

test("a confirmed arrival waits for the repair, then the transfer is finished", async t => {
	const { world, controller, unchanged, repair } = await damaged(t);
	await controller.request(verdict(true), server(2));
	await controller.request(verdict(true), server(2));
	assert.equal(world.count("DeleteSourcePlatformRequest"), 0, "the original was deleted without a saved entry");
	const waiting = controller.plugin.activeTransfers.get(ID);
	assert.equal(waiting.status, "awaiting_validation");
	assertRefusal(waiting.error);
	await unchanged();

	const repaired = await repair();
	await repaired.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.count("DeleteSourcePlatformRequest"), 1);
	assert.deepEqual(world.sent.filter(entry => entry.action).map(entry => entry.action), ["verify", "go_live"]);
	const done = repaired.plugin.activeTransfers.get(ID);
	assert.deepEqual([done.status, done.error], ["completed", null]);
});

test("a rejected arrival waits for the repair, then the ship is released on its server", async t => {
	const { world, controller, unchanged, repair } = await damaged(t);
	world.hold = null;
	await controller.request(verdict(false), server(2));
	assert.equal(world.count("UnlockSourcePlatformRequest"), 0, "the ship was released while its open transfer cannot be updated");
	await unchanged();

	const repaired = await repair();
	await repaired.plugin.orchestrator.recoverPendingTransfers();
	await repaired.request(verdict(false), server(2));
	assert.equal(world.count("UnlockSourcePlatformRequest"), 1);
	assert.equal(world.count("DeleteSourcePlatformRequest"), 0);
	const done = repaired.plugin.activeTransfers.get(ID);
	assert.deepEqual([done.status, done.error], ["failed", "3 iron plates are missing"]);
	assert.deepEqual([...repaired.plugin.pendingTransfers.keys()], []);
});

test("no copy is resolved while the open transfers are unknown", async t => {
	const { world, controller, unchanged } = await damaged(t);
	const result = await controller.request(new messages.ResolvePlatformLineageRequest({ instanceId: 2, platformIndex: 7,
		platformUid: "boot:7", action: "stale_copy", requestId: "req-00000001" }));
	assert.equal(result.success, false);
	assertRefusal(result.error);
	assert.equal(world.sent.length, 0);
	await unchanged();
});

test("downloads and imports still work", async t => {
	const { world, controller, unchanged } = await damaged(t);
	const stored = await controller.request(new messages.GetStoredExportRequest({ exportId: ID }));
	assert.equal(stored.success, true, stored.error);
	assert.equal((await controller.request(new messages.ListExportsRequest())).length, 1);
	const imported = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: stored.exportData }));
	assert.equal(imported.success, true, imported.error);
	assert.equal(world.count("ImportPlatformRequest"), 1);
	await unchanged();
});

test("a controller without the file starts transfers as before", async t => {
	const { db, start } = await cluster(t);
	const controller = await start();
	assert.equal((await sendFromGame(controller)).success, true);
	await db.written(OPEN);
	assert.deepEqual((await db.json(OPEN)).map(entry => entry.transferId), [ID]);
});

test("the original is not deleted while its entry cannot be written, and the transfer is finished afterwards", async t => {
	const { db, world, start } = await cluster(t);
	const controller = await start();
	db.onWrite(OPEN, async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); });
	assert.equal((await sendFromGame(controller)).success, true);
	await controller.request(verdict(true), server(2));
	assert.equal(world.count("DeleteSourcePlatformRequest"), 0, "the original was deleted without a saved entry");
	assert.equal(controller.plugin.activeTransfers.get(ID).status, "cleanup_failed");
	db.onWrite(OPEN, atomicOverwriteFile);
	await controller.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.count("DeleteSourcePlatformRequest"), 1);
	assert.equal(controller.plugin.activeTransfers.get(ID).status, "completed");
});
