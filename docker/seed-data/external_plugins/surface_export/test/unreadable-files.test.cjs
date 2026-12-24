"use strict";

// A file that the controller cannot read or write is named where somebody looks: on the page, in a refusal and by clusterioctl.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { InternalServerError, Link, UnavailableError, atomicOverwriteFile } = require("@clusterio/lib");
const { controlWith, registeredCommands } = require("./ctl-harness.cjs");
const { messages, pageRequest, sendFromGame, sendFromPage, server, transferCluster, verdict } = require("./controller-harness.cjs");

const EXPORTS = "surface_export_storage.json", DETAILS = "surface_export_transaction_logs.json", HISTORY = "surface_export_transaction_audit.jsonl",
	OPEN = "surface_export_pending_transfers.json", QUEUE = "surface_export_transfer_queue.json", REGISTRY = "surface_export_lineage_registry.json",
	PLAYERS = "surface_export_player_locations.json";
const FILES = [EXPORTS, DETAILS, HISTORY, OPEN, QUEUE, REGISTRY];
const ID = "1:job";

const problems = async controller => (await controller.request(new messages.GetPlatformTreeRequest())).fileProblems;
const summary = async controller => (await controller.request(new messages.ListTransactionLogsRequest({ limit: 10 }))).find(row => row.transferId === ID);
const detail = (controller, transferId = ID) => controller.request(new messages.GetTransactionLogRequest({ transferId }));
/** A refused request leaves a record in the details and in the history. */
const refused = controller => controller.request(new messages.StartPlatformTransferRequest({ sourceInstanceId: 1, sourcePlatformIndex: 3, targetInstanceId: 1 }));
const begin = controller => controller.request(new messages.RecoveryPolicyRequest({ instanceId: 2, epoch: "boot-2", action: "begin" }), server(2));

/** Ship 3 has moved to server 2, so that every file holds something. Then the controller stops and one file is damaged. */
async function damaged(t, ...names) {
	const { db, world, start } = await transferCluster(t);
	let controller = await start();
	await sendFromPage(controller, ID);
	await controller.request(verdict(true), server(2));
	assert.equal(controller.plugin.activeTransfers.get(ID).status, "completed");
	await controller.plugin.orchestrator.requestQueue.pump();
	await controller.stop();
	const broken = new Map();
	for (const name of names) {
		await db.written(name);
		// A power cut leaves a file of the right size without content. A cut-off write leaves the beginning.
		broken.set(name, name === HISTORY ? "\0".repeat((await db.text(name)).length) : `${(await db.text(name)).slice(0, -8)}`);
		if (name === OPEN) broken.set(name, "[{");
		await db.write(name, broken.get(name));
	}
	controller = await start();
	return { db, world, controller, unchanged: async name => {
		await db.written(name);
		assert.equal(await db.text(name), broken.get(name), `${name} was changed`);
	} };
}

/** Text for people: it names the file and the next step, and nothing internal. */
function assertNames(text, name, dir) {
	assert.match(text, new RegExp(name.replaceAll(".", "\\.")));
	assert.match(text, /restart the controller|free space/);
	assert.doesNotMatch(text, /SyntaxError|JSON at|Unexpected|ENOSPC|EISDIR|undefined/, "the raw error belongs in the log");
	assert.ok(!text.includes(dir), "the full path belongs in the log");
}

for (const name of FILES) {
	test(`the page names ${name} when it cannot be read, and the file is kept`, async t => {
		const { db, controller, unchanged } = await damaged(t, name);
		const shown = await problems(controller);
		assert.deepEqual(shown?.map(problem => problem.file), [name]);
		assertNames(`${shown[0].title}. ${shown[0].description}`, name, db.dir);
		assert.match(shown[0].title, /could not read/);
		assert.ok(controller.log.some(({ level, message }) => level === "error" && message.includes(db.file(name))), "the log lacks the full path");

		await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: { platform: {}, entities: [] } }));
		await sendFromGame(controller, "job-2", 4);
		await unchanged(name);

		let pushed;
		controller.plugin.surfaceExportSubscriptions.set({ send: event => { pushed = event; } }, { tree: true });
		await controller.plugin.subscriptions.emitTreeUpdate();
		assert.deepEqual(pushed.tree.fileProblems, shown, "an open page loses the notice with the next update");
	});
}

test("the page names no file while every file can be read and written", async t => {
	const { controller } = await damaged(t);
	assert.deepEqual(await problems(controller), []);
});

const disk = { full: async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); } };
/** A server that starts claims a ship that nobody knows yet. */
const claim = async controller => {
	await begin(controller);
	return controller.request(new messages.LineageClassifyRequest({ instanceId: 2, epoch: "boot-2", platforms: [{ platformIndex: 5, platformUid: "boot-2:5",
		hadIdentity: true, lineage: "lineage:boot-2:5", generation: 0, hubUnitNumber: 5, surfaceIndex: 5, platformName: "new", forceName: "player", lockKind: "startup",
		jobOwns: false, journalUidMatch: false, journalHubMatch: false, protected: false }] }), server(2));
};
const join = (controller, id) => controller.plugin.playerTravel.onPlayerEvent({ id, config: { get: () => undefined } }, { type: "join", name: "Anna" });
const writes = {
	[EXPORTS]: controller => sendFromGame(controller),
	[DETAILS]: refused,
	[OPEN]: controller => sendFromGame(controller),
	[QUEUE]: controller => controller.request(pageRequest(3)),
	[REGISTRY]: controller => claim(controller).catch(() => {}),
	[PLAYERS]: controller => join(controller, 1),
};
for (const [name, act] of Object.entries(writes)) {
	test(`the page names ${name} when it cannot be written`, async t => {
		const { db, start } = await transferCluster(t);
		const controller = await start();
		db.onWrite(name, disk.full);
		await act(controller);
		await db.written(name);
		const shown = await problems(controller);
		assert.deepEqual(shown?.map(problem => problem.file), [name]);
		assert.match(shown[0].title, /could not save/);
		assertNames(`${shown[0].title}. ${shown[0].description}`, name, db.dir);
	});
}

test("a starting server is told which file could not be saved, and starts after the repair", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(REGISTRY, disk.full);
	await assert.rejects(claim(controller), error => { assertNames(error.message, REGISTRY, db.dir); return true; });
	await assert.rejects(claim(controller));
	assert.equal(controller.log.filter(({ message }) => message.includes("ENOSPC")).length, 1, "the original error belongs in the log, once");
	db.onWrite(REGISTRY, atomicOverwriteFile);
	assert.equal((await claim(controller)).verdicts.length, 1);
	assert.deepEqual(await problems(controller), []);
});

test("the page names the file of the players' places when it cannot be read, and the file is kept", async t => {
	const { db, start } = await transferCluster(t);
	await db.write(PLAYERS, "[{");
	const controller = await start();
	const shown = await problems(controller);
	assert.deepEqual(shown.map(problem => problem.file), [PLAYERS]);
	assert.match(shown[0].title, /could not read/);
	assertNames(`${shown[0].title}. ${shown[0].description}`, PLAYERS, db.dir);
	assert.ok(controller.log.some(({ message }) => message.includes(db.file(PLAYERS))), "the log lacks the full path");
	await join(controller, 1);
	await db.written(PLAYERS);
	assert.equal(await db.text(PLAYERS), "[{");
	assert.equal((await begin(controller)).epoch, "boot-2", "a server does not need this file to start");
});

test("places of players that cannot be saved are one line in the log, and the notice ends when they can", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(PLAYERS, disk.full);
	for (const id of [1, 2, 1]) await join(controller, id);
	assert.equal(controller.log.filter(({ message }) => message.includes("ENOSPC")).length, 1);
	db.onWrite(PLAYERS, atomicOverwriteFile);
	await join(controller, 2);
	assert.deepEqual(await problems(controller), []);
	assert.deepEqual((await db.json(PLAYERS)).locations, [["anna", 2]]);
});

test("the page names the transfer history when it cannot be written, until it can be written again", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	await fs.mkdir(db.file(HISTORY));
	const updates = t.mock.method(controller.plugin.subscriptions, "queueTreeBroadcast");
	await refused(controller);
	assert.equal(updates.mock.callCount(), 1, "an open page is not told");
	const shown = await problems(controller);
	assert.deepEqual(shown?.map(problem => problem.file), [HISTORY]);
	assertNames(`${shown[0].title}. ${shown[0].description}`, HISTORY, db.dir);
	await fs.rmdir(db.file(HISTORY));
	await refused(controller);
	assert.equal(updates.mock.callCount(), 2);
	assert.deepEqual(await problems(controller), []);
});

test("the page names the transfer history when single lines are damaged, and servers can still start", async t => {
	const { db, start } = await transferCluster(t);
	let controller = await start();
	await refused(controller);
	await refused(controller);
	await controller.stop();
	await db.written(HISTORY);
	await db.write(HISTORY, `{"transferId":"1:cut${await db.text(HISTORY)}`);
	controller = await start();
	const shown = await problems(controller);
	assert.deepEqual(shown.map(problem => problem.file), [HISTORY]);
	assert.match(shown[0].title, /every line/);
	assertNames(shown[0].title + shown[0].description, HISTORY, db.dir);
	assert.equal((await begin(controller)).epoch, "boot-2");
});

test("a snapshot in an unreadable file is not called expired", async t => {
	const { db, controller } = await damaged(t, EXPORTS);
	const row = await summary(controller);
	assert.equal(row.restorable, false);
	assertNames(row.restoreUnavailableReason, EXPORTS, db.dir);
	const download = await controller.request(new messages.GetStoredExportRequest({ exportId: ID }));
	assert.equal(download.success, false);
	assertNames(download.error, EXPORTS, db.dir);
	const restored = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: {},
		restoreExportId: ID, restoreRequestId: "0d0f4a7e-2f8e-4a56-9f0a-1f5a7a0e9f11" }));
	assert.equal(restored.success, false);
	assertNames(restored.error, EXPORTS, db.dir);
	assert.match(restored.error, /No platform was imported/);
	const again = await controller.request(new messages.TransferPlatformRequest({ exportId: "1:older", targetInstanceId: 2 }));
	assertNames(again.error, EXPORTS, db.dir);
});

test("a snapshot that the limit has removed is still called expired", async t => {
	const { controller } = await damaged(t);
	controller.plugin.platformStorage.clear();
	assert.match((await summary(controller)).restoreUnavailableReason, /missing or has expired/);
	assert.match((await controller.request(new messages.GetStoredExportRequest({ exportId: ID }))).error, /not found/);
});

test("a transfer detail in an unreadable file is not called expired", async t => {
	const { db, controller } = await damaged(t, DETAILS);
	const shown = await detail(controller);
	assert.equal(shown.success, true);
	assert.equal(shown.transferInfo.platformName, "ship 3", "the summary from the history is still there");
	assertNames(shown.detailUnreadable, DETAILS, db.dir);
	for (const id of ["1:unknown", "latest"]) {
		const missing = await detail(controller, id);
		assert.equal(missing.success, false);
		assertNames(missing.error, DETAILS, db.dir);
	}
});

test("a transfer whose detail aged out is still called expired", async t => {
	const { controller } = await damaged(t);
	controller.plugin.persistedTransactionLogs = [];
	const shown = await detail(controller);
	assert.deepEqual([shown.success, shown.detailRetained, shown.detailUnreadable], [true, false, undefined]);
});

test("a transfer that the unreadable history may hold is not called unknown", async t => {
	const { db, controller } = await damaged(t, HISTORY);
	assertNames((await detail(controller, "1:unknown")).error, HISTORY, db.dir);
});

for (const name of [DETAILS, HISTORY, OPEN, QUEUE, REGISTRY]) {
	test(`a starting server is told that ${name} blocks it`, async t => {
		const { db, controller } = await damaged(t, name);
		await assert.rejects(begin(controller), error => {
			assert.match(error.message, /unavailable/);
			assertNames(error.message, name, db.dir);
			// The page shows what the server received. It must not look like a controller that is away and will come back.
			const received = Link.errorFromResponse(Link.errorToResponse(error));
			assert.equal(received.message, error.message);
			assert.equal(received.constructor, InternalServerError);
			return true;
		});
	});
}

test("a starting server is told of every file that blocks it, and stored exports do not block it", async t => {
	const { controller } = await damaged(t, EXPORTS, OPEN, QUEUE);
	await assert.rejects(begin(controller), error => {
		assert.deepEqual(FILES.filter(name => error.message.includes(name)), [OPEN, QUEUE]);
		return true;
	});
	const other = await damaged(t, EXPORTS);
	assert.equal((await begin(other.controller)).epoch, "boot-2");
});

for (const name of [OPEN, QUEUE, REGISTRY]) {
	test(`a refused transfer names ${name}`, async t => {
		const { db, world, controller } = await damaged(t, name);
		world.sent.length = 0;
		const page = await controller.request(pageRequest(3));
		assert.equal(page.success, false);
		assertNames(page.error, name, db.dir);
		assert.match(page.error, /Nothing was locked or exported/);
		assert.equal(world.count("ExportPlatformRequest"), 0);
		const game = await sendFromGame(controller, "job-2", 4);
		assert.equal(game.success, false);
		assertNames(game.error, name, db.dir);
		// Only the queue journal says whether an export has left. Without it the ship stays locked.
		assert.equal(game.safeToUnlockSource, name !== QUEUE);
	});
}

test("a transfer that the queue cannot save names the file", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(QUEUE, disk.full);
	const page = await controller.request(pageRequest(3));
	assert.equal(page.success, false);
	assertNames(page.error, QUEUE, db.dir);
	assert.ok(controller.log.some(({ message }) => message.includes("ENOSPC")), "the raw error is missing in the log");
	db.onWrite(QUEUE, atomicOverwriteFile);
	assert.equal((await controller.request(pageRequest(3))).success, true);
	assert.doesNotMatch(page.error, /directory, then restart/, "a restart was demanded although the next transfer starts without one");
	assert.deepEqual(await problems(controller), []);
});

test("a queue that closed itself says that a restart may be needed", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(QUEUE, disk.full);
	assert.equal((await sendFromGame(controller)).success, false);
	db.onWrite(QUEUE, atomicOverwriteFile);
	const page = await controller.request(pageRequest(4));
	assert.equal(page.success, false, "the queue is closed until a restart");
	assert.match(page.error, /restart the controller/);
});

test("a transfer that stops because the queue cannot be saved names the file, and its ship stays protected", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	db.onWrite(QUEUE, async (file, data) => {
		if (world.count("ExportPlatformRequest")) throw Object.assign(new Error(`ENOSPC: no space left on device, open '${file}'`), { code: "ENOSPC" });
		await atomicOverwriteFile(file, data);
	});
	const { transferId } = await controller.request(pageRequest(3));
	const row = controller.plugin.activeTransfers.get(transferId);
	for (let i = 0; i < 200 && !row.jobObservation; i++) {
		await controller.plugin.orchestrator.requestQueue.pump();
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	assertNames(row.jobObservation.reason, QUEUE, db.dir);
	assert.equal(row.timingPendingRecovery, true);
	assert.deepEqual([world.count("ImportPlatformRequest"), world.count("UnlockSourcePlatformRequest")], [0, 0]);
	assert.ok(controller.log.some(({ level, message }) => level === "error" && message.includes("ENOSPC")), "the raw error is missing in the log");
});

test("quarantined copies are not listed or resolved while the platform histories cannot be read", async t => {
	const { db, controller } = await damaged(t, REGISTRY);
	await assert.rejects(controller.request(new messages.ListLineageConflictsRequest({})), error => { assertNames(error.message, REGISTRY, db.dir); return true; });
	const result = await controller.request(new messages.ResolvePlatformLineageRequest({ instanceId: 2, platformIndex: 7,
		platformUid: "boot:7", action: "release", requestId: "req-00000001" }));
	assert.deepEqual([result.success, result.refused], [false, true]);
	assertNames(result.error, REGISTRY, db.dir);
	const abandoned = await controller.request(new messages.AbandonPlatformResolutionRequest({ requestId: "req-00000001" }));
	assert.deepEqual([abandoned.success, abandoned.refused], [false, true]);
	assertNames(abandoned.error, REGISTRY, db.dir);
});

test("clusterioctl surface-export list ends with an error instead of an empty list", async t => {
	const { db, controller } = await damaged(t, EXPORTS);
	const list = registeredCommands().find(command => command.name === "list");
	const printed = [];
	t.mock.method(console, "log", line => printed.push(line));
	await assert.rejects(list.handler({}, controlWith((_target, request) => controller.request(request).catch(error => {
		throw Link.errorFromResponse(Link.errorToResponse(error));
	}))), error => {
		// clusterioctl prints this class without a stack trace.
		assert.ok(error instanceof UnavailableError);
		assertNames(error.message, EXPORTS, db.dir);
		return true;
	});
	assert.deepEqual(printed, []);
});
