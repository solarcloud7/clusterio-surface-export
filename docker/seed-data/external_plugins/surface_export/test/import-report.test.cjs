"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { InstancePlugin } = require("../dist/node/instance.js");
const { messages, pageRequest, sendFromGame, server, transferCluster } = require("./controller-harness.cjs");

const COUNTS = { itemCountMatch: true, fluidCountMatch: true };
const METRICS = { tiles_ticks: 4, entities_ticks: 60, total_ticks: 300, tiles_placed: 40, entities_created: 12, belt_items_restored: 7,
	phase_ticks: [{ name: "tiles", start_tick: 0, end_tick: 4 }] };
// What the game keeps and sends for an upload. It gives no verdict for a plain upload that went well.
const UPLOADS = {
	"a good plain upload": {},
	"a belt failure": { success: false, failed_stage: "belts", error: "3 belts could not be restored", cleanup_failed: false,
		validation: { ...COUNTS, success: false, failedStage: "belts", mismatchDetails: "3 belts could not be restored" } },
	"a failed cleanup": { success: false, failed_stage: "items", error: "4 iron plates are missing", cleanup_failed: true, cleanup_error: "the platform is held",
		validation: { itemCountMatch: false, fluidCountMatch: true, success: false, failedStage: "items", mismatchDetails: "4 iron plates are missing", cleanup_failed: true } },
};
const report = fields => ({ job_id: "import", platform_name: "ship 3 (2)", entity_count: 12, duration_ticks: 300, metrics: METRICS, ...fields });

/** The game sends its report to its server, and the server to the controller. */
async function sendReport(controller, data) {
	const instance = Object.create(InstancePlugin.prototype);
	instance.logger = { info() {}, verbose() {}, warn() {}, error() {} };
	instance.handlePlatformStateChanged = async () => {};
	instance.instance = { id: 2, sendTo: async (_target, message) => {
		if (!(message instanceof messages.OperationTimingEvent)) await controller.request(message, server(2));
	} };
	await instance.handleImportCompleteValidation(data);
}

/** The controller asks for the result, as it does when no report came. */
async function askForResult(controller, operationId) {
	const { orchestrator } = controller.plugin;
	orchestrator.observationDue.set(operationId, 0);
	orchestrator.observer.instances.clear();
	await orchestrator.observeJobs();
}

async function upload(controller) {
	const reply = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2,
		exportData: { platform_name: "ship 3", platform: { force: "player" }, entities: [] } }));
	assert.equal(reply.success, true, reply.error);
	assert.equal(controller.plugin.activeTransfers.get(reply.operationId).status, "awaiting_completion");
	return reply.operationId;
}

const outcome = operation => ({ status: operation.status, error: operation.error, failedStage: operation.failedStage ?? null, platformName: operation.platformName,
	importMetrics: operation.importMetrics, validation: operation.validationResult ?? null });

for (const [name, fields] of Object.entries(UPLOADS)) test(`${name} is recorded the same when it is reported and when it is asked for`, async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	const reported = await upload(controller), asked = await upload(controller);
	await sendReport(controller, report({ ...fields, operation_id: reported }));
	world.result = report({ ...fields, operation_id: asked });
	await askForResult(controller, asked);
	const [first, second] = [reported, asked].map(id => outcome(controller.plugin.activeTransfers.get(id)));
	assert.deepEqual(second, first);
	assert.equal(first.status, { "a good plain upload": "completed", "a belt failure": "failed", "a failed cleanup": "cleanup_failed" }[name]);
	assert.equal(first.importMetrics.entities_created, 12);
	assert.equal(first.importMetrics.total_ticks, 300);
	if (fields.cleanup_error) assert.match(first.error, /4 iron plates are missing.*leftover platform.*the platform is held/);
});

// A stored copy can be the last one, so the game keeps a restored ship that it could not prepare, and compares it with the copy.
const COMPARED = { differences: 1, lines: ["iron-plate: 12 in the stored copy, 8 on the ship"], notes: ["Not in the file, so not compared: the flight schedule."] };
const broken = "Destination preparation failed: __level__/modules/surface_export/core/destination-hold.lua:12: attempt to index nil";
for (const [what, ids] of [["a restored transfer", id => ({ operation_id: id, transfer_id: id })], ["a restored download", id => ({ operation_id: id })]]) {
	test(`${what} that was kept on purpose is not called a leftover, and its comparison stays with it`, async t => {
		const { start } = await transferCluster(t);
		const controller = await start();
		const kept = await upload(controller), good = await upload(controller);
		await sendReport(controller, report({ ...ids(kept), success: false, failed_stage: "destination_hold", error: broken, cleanup_failed: true, cleanup_error: broken,
			validation: { success: false, failedStage: "destination_hold", mismatchDetails: broken, cleanup_failed: true, cleanup_error: broken, restoreReport: COMPARED } }));
		await sendReport(controller, report({ ...ids(good), success: true, validation: { success: true, restoreReport: COMPARED } }));
		const { status, error, validationResult } = controller.plugin.activeTransfers.get(kept);
		assert.equal(status, "cleanup_failed");
		assert.equal(error, "The restored platform could not be prepared. It was kept, hidden and paused. Look at the server log.");
		assert.equal(validationResult.mismatchDetails, broken);
		assert.equal(controller.plugin.activeTransfers.get(good).status, "completed");
		for (const id of [kept, good]) {
			const { summary } = await controller.request(new messages.GetTransactionLogRequest({ transferId: id }));
			assert.deepEqual(summary.validation.restoreReport, COMPARED);
		}
	});
}

// The game checks a restored copy like a transfer, under the name of the upload. It has no source server.
const RESTORED = { "a good restored copy": { success: true, validation: { ...COUNTS, success: true } },
	"a restored copy with a loss": { ...UPLOADS["a failed cleanup"], cleanup_failed: false }, "a restored copy that could not be removed": UPLOADS["a failed cleanup"] };
for (const [name, fields] of Object.entries(RESTORED)) test(`${name} settles its upload when it is reported and when it is asked for`, async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	const reported = await upload(controller), asked = await upload(controller);
	await sendReport(controller, report({ ...fields, operation_id: reported, transfer_id: reported }));
	world.result = report({ ...fields, operation_id: asked, transfer_id: asked });
	await askForResult(controller, asked);
	const [first, second] = [reported, asked].map(id => outcome(controller.plugin.activeTransfers.get(id)));
	assert.deepEqual(second, first);
	assert.equal(first.status, { "a good restored copy": "completed", "a restored copy with a loss": "failed", "a restored copy that could not be removed": "cleanup_failed" }[name]);
});

/** Queues ship 3 from the page. The queue decides at once whether the servers are free. */
async function queueShip(controller) {
	const reply = await controller.request(pageRequest(3));
	assert.equal(reply.success, true, reply.error);
	const { requestQueue } = controller.plugin.orchestrator;
	return { status: async () => { await requestQueue.pump(); return requestQueue.entries.get(reply.transferId)?.operation.status; } };
}
const holds = (controller, id) => controller.plugin.clusterPause.listHolds().filter(hold => hold.ref === id);

test("a plain upload that finished while the controller was away completes, and the server is free for the queue", async t => {
	const { world, start } = await transferCluster(t);
	const first = await start();
	const id = await upload(first);
	await first.stop();

	const controller = await start();
	const ship = await queueShip(controller);
	assert.equal(await ship.status(), "queued", "the server is taken until the result of the upload is known");
	assert.equal(holds(controller, id).length, 1);
	world.result = report({ operation_id: id });
	await askForResult(controller, id);
	assert.equal(controller.plugin.activeTransfers.get(id).status, "completed");
	assert.deepEqual(holds(controller, id), []);
	assert.notEqual(await ship.status(), "queued");
});

test("a transfer report is read the same both ways, and without a verdict it never counts as a success", async t => {
	const id = "1:job", validation = { ...COUNTS, success: true };
	const transfer = fields => report({ transfer_id: id, operation_id: id, source_instance_id: 1, success: true, validation, ...fields });
	const { readImportReport } = require("../dist/node/lib/transfers/import-report.js");
	const { event } = readImportReport(transfer(), 2);
	assert.equal(event.success, true);
	for (const [wrong, fields] of Object.entries({
		"no counts": { validation: undefined }, "a list instead of counts": { validation: [] }, "no result": { success: undefined },
		"a result that is not a yes or no": { success: "true" }, "different items": { validation: { ...validation, itemCountMatch: false } },
		"counts that could not be measured": { validation: { ...validation, measurementAvailable: false } },
	})) assert.equal(readImportReport(transfer(fields), 2).event.success, false, wrong);
	assert.equal(readImportReport(transfer({ source_instance_id: undefined, success: undefined }), 2), null,
		"a transfer that lost its source was read as an upload that went well");

	const { world, start } = await transferCluster(t);
	const controller = await start();
	await sendFromGame(controller);
	const events = [];
	controller.plugin.orchestrator.handleTransferValidation = async sent => { events.push(sent); };
	for (const incomplete of [{ validation: undefined }, { success: undefined }, { source_instance_id: undefined }, { transfer_id: undefined }, { transfer_id: "1:other" }]) {
		world.result = transfer(incomplete);
		await askForResult(controller, id);
		assert.deepEqual(events, [], "an answer without a verdict for this transfer settles nothing");
		assert.equal(controller.plugin.activeTransfers.get(id).status, "awaiting_validation");
	}
	world.result = transfer();
	await askForResult(controller, id);
	assert.deepEqual(events.map(sent => ({ ...sent })), [event]);
});

test("a good transfer whose report is lost on the way is never reported as failed", async () => {
	const instance = Object.create(InstancePlugin.prototype), sent = [], errors = [];
	instance.logger = { info() {}, verbose() {}, warn() {}, error: message => errors.push(message) };
	instance.instance = { id: 2, sendTo: async (_target, message) => {
		if (message instanceof messages.OperationTimingEvent) return;
		sent.push(message.success);
		if (sent.length === 1) throw new Error("Session Lost");
	} };
	await instance.handleImportCompleteValidation(report({ transfer_id: "1:job", source_instance_id: 1, success: true, validation: { ...COUNTS, success: true } }));
	assert.deepEqual(sent, [true], "a failure would release the ship on its server while the copy waits on the destination");
	assert.match(errors.join(), /1:job.*Session Lost/);
});

test("an upload is not settled by the report of a transfer", async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	const id = await upload(controller);
	for (const fields of [{ success: undefined }, { success: true, validation: { ...COUNTS, success: true } }]) {
		world.result = report({ operation_id: id, transfer_id: "1:job", ...fields });
		await askForResult(controller, id);
		assert.equal(controller.plugin.activeTransfers.get(id).status, "awaiting_completion");
	}
});

const listed = async (controller, id) => (await controller.request(new messages.ListTransactionLogsRequest({ limit: 50 }))).filter(row => row.transferId === id);
/** `world.jobs` answers the status checks from here on. Call it before the controller starts. */
const answerJobs = world => {
	const others = world.answer;
	world.answer = (instanceId, message) => world.jobs && message instanceof messages.JobsStatusRequest ? world.jobs(message) : others(instanceId, message);
};
const statusReply = (message, job) => ({ version: 1, epoch: "boot", observedTick: 1, jobs: message.jobs.map(ref => ({ ...ref, ...job })) });

test("an upload whose result no longer exists is closed as unknown, frees the server and stays closed", async t => {
	const { db, world, start } = await transferCluster(t);
	const first = await start();
	const id = await upload(first);
	const ship = await queueShip(first);
	assert.equal(await ship.status(), "queued");
	await askForResult(first, id);
	assert.equal(first.plugin.activeTransfers.get(id).status, "awaiting_completion", "nobody may decide this but an administrator");
	const freed = [];
	first.plugin.clusterPauseHoldsChanged = () => freed.push(holds(first, id).length);

	assert.deepEqual(await first.request(new messages.CloseUnknownUploadRequest({ operationId: id })), { success: true });
	assert.deepEqual(holds(first, id), []);
	assert.equal(freed.at(-1), 0, "the cluster pause is told after the server is free");
	assert.notEqual(await ship.status(), "queued");
	const [row] = await listed(first, id);
	assert.equal(row.status, "unknown");
	assert.deepEqual([row.completedAt, row.failedAt], [null, null]);
	assert.equal((await first.request(new messages.GetTransactionLogRequest({ transferId: id }))).summary.result, "UNKNOWN");
	assert.match(row.error, /unknown whether the ship arrived/);
	assert.equal((await first.plugin.orchestrator.closeUnknownUpload(id)).success, false);
	await db.written("surface_export_transaction_logs.json");
	await first.stop();

	const controller = await start();
	assert.equal(controller.plugin.activeTransfers.has(id), false);
	assert.deepEqual(holds(controller, id), []);
	assert.equal((await listed(controller, id))[0].status, "unknown");
	await sendReport(controller, report({ operation_id: id }));
	const late = (await controller.request(new messages.ListTransactionLogsRequest({ limit: 50 }))).filter(entry => entry.transferId.startsWith(id));
	assert.deepEqual(late.map(entry => [entry.transferId, entry.status, entry.startedAt]), [[id, "completed", row.startedAt]], "a late report still gives the real result");
	const { events } = await controller.request(new messages.GetTransactionLogRequest({ transferId: id }));
	assert.deepEqual(events.slice(-3).map(event => event.eventType), ["import_closed_unknown", "import_recovered", "import_completed"]);
	assert.deepEqual([...controller.plugin.auditIndex.keys()].filter(key => key.startsWith(id)), [id]);
	assert.deepEqual(holds(controller, id), []);
});

test("an upload is not closed while its result can still come", async t => {
	const { world, start } = await transferCluster(t);
	answerJobs(world);
	const controller = await start();
	const { orchestrator, activeTransfers } = controller.plugin;
	const id = await upload(controller);
	let job;
	world.jobs = message => statusReply(message, job);
	const refused = async (reason, target = id) => {
		const before = activeTransfers.get(target)?.status;
		const reply = await orchestrator.closeUnknownUpload(target);
		assert.equal(reply.success, false);
		assert.match(reply.error, reason);
		assert.equal(activeTransfers.get(target)?.status, before);
	};
	for (const state of ["queued", "running", "waiting", "interrupted", "cleanup-pending"]) { job = { state }; await refused(/still working on this import/); }
	for (const phase of ["upload receiving", "upload admitting"]) { job = { state: "unavailable", phase }; await refused(/still working on this import/); }
	job = { state: "something new" };
	await refused(/still working on this import/);
	for (const answer of [() => { throw new Error("Session Lost"); }, () => ({ version: 1, epoch: "boot", observedTick: 1, jobs: [] }),
		() => ({ version: 1, observedTick: 1, jobs: [{ operationId: id, state: "unavailable" }] })]) {
		world.jobs = answer;
		await refused(/could not be asked/);
	}
	world.jobs = null;
	controller.plugin.controller.instances.get(2).status = "stopped";
	await refused(/could not be asked/);
	controller.plugin.controller.instances.get(2).status = "running";

	await sendFromGame(controller);
	await refused(/Only an import/, "1:job");
	await refused(/no longer open/, "import:none");
});

test("a result that is still there, or arrives while the administrator closes the upload, wins", async t => {
	const { world, start } = await transferCluster(t);
	answerJobs(world);
	const controller = await start();
	const { orchestrator, activeTransfers } = controller.plugin;
	const kept = await upload(controller);
	world.result = report({ ...UPLOADS["a belt failure"], operation_id: kept });
	const reply = await orchestrator.closeUnknownUpload(kept);
	assert.equal(reply.success, false);
	assert.match(reply.error, /still had the result/);
	assert.equal(activeTransfers.get(kept).status, "failed");

	const raced = await upload(controller);
	world.jobs = async message => {
		await sendReport(controller, report({ operation_id: raced }));
		return statusReply(message, { state: "unavailable" });
	};
	assert.equal((await orchestrator.closeUnknownUpload(raced)).success, false);
	assert.equal(activeTransfers.get(raced).status, "completed");
});

test("a result that arrives while the closing is saved replaces it completely, and the administrator is told", async t => {
	const { atomicOverwriteFile } = require("@clusterio/lib");
	for (const [fields, status, error] of [[{}, "completed", null], [{ success: false, failed_stage: "setup", error: "no room" }, "failed", /no room/]]) {
		const { db, start } = await transferCluster(t);
		const controller = await start();
		const { orchestrator, activeTransfers } = controller.plugin;
		const id = await upload(controller);
		let save;
		const saving = new Promise(resolve => { save = resolve; });
		db.onWrite("surface_export_transaction_logs.json", async (file, data) => { await saving; await atomicOverwriteFile(file, data); });
		const closing = orchestrator.closeUnknownUpload(id);
		for (let i = 0; i < 500 && activeTransfers.get(id).status !== "unknown"; i++) await new Promise(resolve => setTimeout(resolve, 1));
		const late = sendReport(controller, report({ operation_id: id, ...fields }));
		for (let i = 0; i < 500 && activeTransfers.get(id).status === "unknown"; i++) await new Promise(resolve => setTimeout(resolve, 1));
		save();
		const reply = await closing;
		await late;
		const check = async asked => {
			const [row] = await listed(asked, id);
			assert.equal(row.status, status);
			if (error) assert.match(row.error, error);
			else assert.equal(row.error, null);
			assert.doesNotMatch(String(row.error), /administrator closed/);
		};
		await check(controller);
		assert.equal(reply.success, false);
		assert.match(reply.error, /arrived in the meantime/);
		await db.written("surface_export_transaction_logs.json");
		await controller.stop();
		await check(await start());
	}
});

test("a repeated restore whose first try was closed without a result is not called started", async t => {
	const { world, start } = await transferCluster(t);
	const controller = await start();
	await controller.deliver(new messages.PlatformExportEvent({ exportId: "download", platformName: "ship 3", platformIndex: 3, instanceId: 1, timestamp: Date.now(),
		exportData: { platform_name: "ship 3", platform: { name: "ship 3", force: "player" }, entities: [], lineage: "lineage:boot:3", generation: 0 } }));
	const restore = () => controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: {}, restoreExportId: "1:download",
		restoreRequestId: "4f1c0000-0000-4000-8000-000000000001" }));
	const first = await restore();
	assert.deepEqual([first.success, first.outcomeUnknown], [true, undefined]);
	assert.deepEqual(await controller.plugin.orchestrator.closeUnknownUpload(first.operationId), { success: true });
	assert.deepEqual([await restore()].map(({ operationId, outcomeUnknown }) => [operationId, outcomeUnknown]), [[first.operationId, true]]);
	assert.equal(world.count("ImportPlatformRequest"), 1, "the ship was restored a second time");
});

test("an upload to a server that was deleted can be closed", async t => {
	const { start } = await transferCluster(t);
	const controller = await start();
	const id = await upload(controller);
	controller.plugin.controller.instances.get(2).isDeleted = true;
	assert.deepEqual(await controller.plugin.orchestrator.closeUnknownUpload(id), { success: true });
	assert.equal((await listed(controller, id))[0].status, "unknown");
});

test("history and open transfers saved by an older version with a preserved destination still load", async t => {
	const { db, start } = await transferCluster(t);
	const validation = { itemCountMatch: false, fluidCountMatch: true, mismatchDetails: "4 iron plates are missing", destinationPreserved: true };
	const info = { transferId: "1:old", operationType: "transfer", exportId: "1:old", sourceExportId: "old", platformName: "ship 3", platformIndex: 3,
		forceName: "player", sourceInstanceId: 1, targetInstanceId: 2, status: "failed", startedAt: 1, failedAt: 2, error: "4 iron plates are missing" };
	await db.write("surface_export_transaction_logs.json", [{ transferId: "1:old", transferInfo: info, savedAt: 2,
		events: [{ eventType: "validation_failed", timestampMs: 2, validation }], summary: { transferId: "1:old", status: "failed", result: "FAILED", validation } }]);
	await db.write("surface_export_pending_transfers.json", [{ transferId: "1:open", sourceInstanceId: 1, sourcePlatformIndex: 3, sourcePlatformName: "ship 3",
		forceName: "player", targetInstanceId: 2, startedAt: 1, exportId: "1:open", sourceExportId: "open", rollbackPending: true, rollbackValidation: validation }]);
	const controller = await start();
	assert.equal((await listed(controller, "1:old"))[0].status, "failed");
	const detail = await controller.request(new messages.GetTransactionLogRequest({ transferId: "1:old" }));
	assert.equal(detail.summary.validation.mismatchDetails, "4 iron plates are missing");
	await controller.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(controller.plugin.activeTransfers.get("1:open").status, "failed");
	assert.equal((await sendFromGame(controller, "old")).success, false, "an export of the history was sent again");
});

test("an unlock answer of this and of the last version says when a ship has no lock", () => {
	const { isBenignUnlockError } = require("../dist/node/helpers.js");
	for (const text of ["platform_not_locked: new words", "ERROR:platform_not_locked: new words", "ERROR:Platform not locked: index 3", "Platform not locked: index 3", "No locked platforms"]) {
		assert.equal(isBenignUnlockError(text), true, text);
	}
	for (const text of ["", "SUCCESS", "ERROR:Unknown error", "Unlock refused: transfer identity changed", "Platform no longer exists",
		"Unlock refused: committed transfer lock for 'platform_not_locked: No locked platforms' (index 3)", "Startup recovery has not authorized platform use"]) {
		assert.equal(isBenignUnlockError(text), false, text);
	}
});
