"use strict";

// A damaged list of open transfers is kept as it is. Nothing new starts, and nothing it may own is deleted or released.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { atomicOverwriteFile } = require("@clusterio/lib");
const { messages, pageRequest, sendFromGame, sendFromPage, server, transferCluster, verdict } = require("./controller-harness.cjs");

const OPEN = "surface_export_pending_transfers.json";
const ID = "1:job";

/** A ship is under way, the controller stops, and its list of open transfers is damaged. */
async function damaged(t) {
	const { db, world, start } = await transferCluster(t);
	let controller = await start();
	await sendFromPage(controller, ID);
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
	const result = await controller.request(pageRequest(4));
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
	const { validation } = verdict(false);
	world.result = { transfer_id: ID, source_instance_id: 1, success: false, validation };
	await controller.request(verdict(false), server(2));
	assert.equal(world.count("UnlockSourcePlatformRequest"), 0, "the ship was released while its open transfer cannot be updated");
	await unchanged();

	const repaired = await repair();
	// Nobody sends the result again. The controller asks for it, as it does after every restart.
	repaired.plugin.orchestrator.observationDue.set(ID, 0);
	await repaired.plugin.orchestrator.observeJobs();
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
	const { db, start } = await transferCluster(t);
	const controller = await start();
	assert.equal((await sendFromGame(controller)).success, true);
	await db.written(OPEN);
	assert.deepEqual((await db.json(OPEN)).map(entry => entry.transferId), [ID]);
});

test("a transfer whose entry cannot be written is refused before anything is sent to the destination", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(OPEN, async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); });
	const res = await sendFromGame(controller);
	assert.equal(res.success, false);
	assert.equal(world.count("ImportPlatformRequest"), 0, "the destination must never receive an import whose recovery intent could not be persisted");
	assert.equal(world.count("UnlockSourcePlatformRequest"), 1, "the untouched source is cleanly unlocked");
	assert.equal(controller.plugin.pendingTransfers.size, 0);
});

test("the original is not deleted while its entry cannot be written, and the transfer is finished afterwards", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	assert.equal((await sendFromGame(controller)).success, true);
	db.onWrite(OPEN, async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); });
	await controller.request(verdict(true), server(2));
	assert.equal(world.count("DeleteSourcePlatformRequest"), 0, "the original was deleted without a saved entry");
	const waiting = controller.plugin.activeTransfers.get(ID);
	assert.equal(waiting.status, "cleanup_failed");
	assert.match(waiting.error, new RegExp(OPEN));
	assert.doesNotMatch(waiting.error, /ENOSPC/, "the raw error belongs in the log");
	db.onWrite(OPEN, atomicOverwriteFile);
	await controller.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.count("DeleteSourcePlatformRequest"), 1);
	assert.equal(controller.plugin.activeTransfers.get(ID).status, "completed");
});
