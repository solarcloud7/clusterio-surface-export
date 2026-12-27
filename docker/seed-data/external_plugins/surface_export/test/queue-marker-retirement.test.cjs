"use strict";

// Invariant: a queue marker (request:<uuid>) that handed off to a canonical transfer is
// never listed as its own operation in progress: not after the handoff, not after a
// controller restart, and not once the detail store has forgotten the canonical record.
// A queue marker with no canonical record naming it stays listed, and so does every
// canonical transfer. Restart tests exercise the dashboard and subsequent admission.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { TransferOrchestrator } = require(path.join(distNode, "lib", "transfers", "transfer-orchestrator.js"));
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));
const { TransactionLogger } = require(path.join(distNode, "lib", "history", "transaction-logger.js"));
const audit = require(path.join(distNode, "lib", "history", "controller-audit.js"));
const { buildAuditRow } = require(path.join(distNode, "lib", "history", "audit-ledger.js"));
const messages = require(path.join(distNode, "messages.js"));
const { LineageRegistry, withLineage, presenceOf, lockedForStart } = require("./lineage-harness.cjs");

const noop = () => {};
const flush = () => new Promise(resolve => setImmediate(resolve));

const stops = new Map();

async function tempDir(t) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-queue-marker-"));
	stops.set(dir, []);
	t.after(async () => {
		// First everything that can still write: a late write creates the folder again.
		for (const stop of stops.get(dir)) stop();
		await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
	});
	return dir;
}

function stopWith(dir, { orch, plugin }) {
	stops.get(dir).push(() => {
		orch.stop();
		for (const transfer of plugin.activeTransfers.values()) clearTimeout(transfer.validationTimeout);
		for (const timer of plugin.txLogger.timingWrites.values()) clearTimeout(timer);
	});
}

function auditState(dir, details = []) {
	return { auditLedgerPath: path.join(dir, "audit.jsonl"), logger: { info: noop, warn: noop, error: noop, verbose: noop },
		auditIndex: new Map(), auditRevisions: new Map(), persistedTransactionLogs: details };
}

// What the dashboard is given by a controller that started over this ledger and these detail records.
async function listedAfterStart(dir, details = []) {
	const state = auditState(dir, details);
	await audit.loadControllerAudit(state);
	const plugin = { ...state, activeTransfers: new Map(), transactionLogs: new Map(),
		platformStorage: new Map(), platformTree: { resolveInstanceName: id => `instance-${id}` },
		controller: { config: { get: () => undefined } } };
	return new TransactionLogger(plugin).getTransferSummaries(500).map(summary => [summary.transferId, summary.status]);
}

const ids = plugin => plugin.txLogger.getTransferSummaries(500).map(summary => summary.transferId);
const writeLedger = (dir, rows) => fs.writeFile(path.join(dir, "audit.jsonl"), rows.map(line => `${JSON.stringify(line)}\n`).join(""));

function row(transferId, rowKind, status, extra = {}) {
	return buildAuditRow({ transferId, rowKind, savedAt: extra.savedAt ?? 100, eventCount: 1, lastEventAt: 100,
		info: { status, platformName: "hauler", sourceInstanceId: 1, targetInstanceId: 2, startedAt: 50, ...extra } });
}

function makeHarness(dir) {
	const stored = new Map();
	const plugin = {
		...auditState(dir),
		gatewayConfig: { transferRefusal: () => null },
		persistPendingTransfer: noop, persistPendingTransfers: async () => {}, removePendingTransfer: noop,
		pendingTransfers: new Map(),
		isInstanceOnline: () => true, autoPauseRefusal: async () => null,
		persistStorage: async () => {},
		lineageRegistry: new LineageRegistry(), lineagePresence: presenceOf(),
		platformStorage: stored,
		platformTree: { requestInstancePlatforms: async () => ({ platforms: [] }), resolvePlatformUid: async (_id, index, _force, uid) => uid || `fixture:${index}`,
			resolveInstanceName: id => `instance-${id}`, resolveTargetInstance: id => ({ id }) },
		activeTransfers: new Map(), transactionLogs: new Map(),
		transactionLogPath: path.join(dir, "logs.json"), transactionLogLoadError: null,
		subscriptions: { emitTransferUpdate: noop, emitLogUpdate: noop, queueTreeBroadcast: noop },
		controller: {
			instances: new Map([1, 2].map(id => [id, { id, isDeleted: false }])),
			config: { get: () => undefined },
			sendTo: async (_dst, msg) => {
				if (msg.constructor.name === "ExportPlatformRequest") {
					stored.set("1:job-7", { exportId: "1:job-7", sourceExportId: "job-7", instanceId: 1, platformName: "hauler",
						platformIndex: 5, size: 10, exportMetrics: null, exportData: withLineage({ platform: { force: "player" } }) });
					return { success: true, exportId: "job-7" };
				}
				if (msg.constructor.name === "ImportPlatformRequest") return { success: true, jobId: "import-1", epoch: "runtime" };
				return lockedForStart(plugin.activeTransfers, msg) ?? { success: true };
			},
		},
	};
	plugin.txLogger = new TransactionLogger(plugin);
	plugin.recordAuditRow = auditRow => audit.recordControllerAuditRow(plugin, auditRow);
	plugin.recordTransferStarted = transfer => plugin.recordAuditRow(buildAuditRow({ transferId: transfer.transferId, rowKind: "start",
		savedAt: Date.now(), eventCount: 0, lastEventAt: null, info: plugin.txLogger.buildTransferInfo(transfer) }));
	plugin.retireQueueAuditRow = (queueId, canonicalId) => audit.retireQueueAuditRow(plugin, queueId, canonicalId);
	const orch = new TransferOrchestrator(plugin, messages);
	return { plugin, orch };
}

async function runQueuedTransfer(dir) {
	const h = makeHarness(dir);
	stopWith(dir, h);
	await h.orch.requestQueue.init(path.join(dir, "queue.json"));
	const admitted = await h.orch.handleStartPlatformTransferRequest({ sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2 });
	assert.equal(admitted.success, true);
	const queueId = admitted.transferId;
	assert.match(queueId, /^request:/);
	for (let i = 0; i < 200 && !h.plugin.activeTransfers.has("1:job-7"); i++) {
		await h.orch.requestQueue.pump(); await flush();
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	for (let i = 0; i < 200 && h.plugin.activeTransfers.get("1:job-7")?.status !== "awaiting_validation"; i++) {
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.equal(h.plugin.activeTransfers.get("1:job-7")?.status, "awaiting_validation");
	assert.equal(h.plugin.activeTransfers.get("1:job-7").queuedRequestId, queueId);
	return { ...h, queueId };
}

// Starts a controller's stores over what is on disk, in the order controller.ts init() does.
async function restart(dir) {
	const h = makeHarness(dir);
	stopWith(dir, h);
	await h.plugin.txLogger.loadTransactionLogs();
	await audit.loadControllerAudit(h.plugin);
	await h.orch.requestQueue.init(path.join(dir, "queue.json"));
	assert.equal(h.orch.requestQueue.admissionError, undefined);
	h.orch.restoreImportObservations();
	return h;
}

test("a queued transfer is listed once, under its canonical ID, at the handoff and after a restart", async t => {
	const dir = await tempDir(t);
	const { plugin } = await runQueuedTransfer(dir);
	assert.deepEqual(ids(plugin), ["1:job-7"]);

	const restarted = await restart(dir);
	assert.deepEqual([...restarted.plugin.activeTransfers.keys()], ["1:job-7"]);
	assert.deepEqual(ids(restarted.plugin), ["1:job-7"]);

	// The same, once the detail store no longer holds the transfer.
	assert.deepEqual((await listedAfterStart(dir)).map(([id]) => id), ["1:job-7"]);
});

test("a handoff cut off by a crash after it was journaled is completed at startup", async t => {
	const dir = await tempDir(t);
	const marker = "request:cut-off", canonical = "1:job-7";
	// What the disk holds when the controller dies right after the queue journal named the canonical ID:
	// the marker's ledger row and detail record from the source-job checkpoint, and nothing canonical.
	await writeLedger(dir, [row(marker, "terminal", "preparing")]);
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId: marker, savedAt: 100, events: [],
		summary: {}, transferInfo: { transferId: marker, operationType: "transfer", status: "preparing", sourceInstanceId: 1,
			targetInstanceId: 2, platformIndex: 5, sourceExportId: "job-7", startedAt: 50 } }]));
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({ v: 2, handoffs: [], entries: [{ id: marker,
		request: { sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2 },
		operation: { transferId: canonical, queuedRequestId: marker, operationType: "transfer", status: "transporting",
			sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5, platformName: "hauler", forceName: "player",
			sourceExportId: "job-7", exportId: canonical, startedAt: 50 } }] }));

	const { plugin } = await restart(dir);
	assert.deepEqual([...plugin.activeTransfers.keys()], [canonical]);
	assert.deepEqual(ids(plugin), [canonical]);
});

test("a request that failed before any handoff stays listed as failed through a restart", async t => {
	const dir = await tempDir(t);
	const marker = "request:failed-early";
	const info = { transferId: marker, operationType: "transfer", status: "failed", error: "Export failed", sourceInstanceId: 1,
		targetInstanceId: 2, platformIndex: 5, startedAt: 50, failedAt: 60 };
	await writeLedger(dir, [row(marker, "terminal", "failed", { failedAt: 60 })]);
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId: marker, savedAt: 100, events: [], summary: {}, transferInfo: info }]));
	// Still in the journal: the queue had not yet dropped the settled entry when the controller stopped.
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({ v: 2, handoffs: [], entries: [{ id: marker,
		request: { sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2 }, operation: info }] }));

	const { plugin } = await restart(dir);
	assert.equal(plugin.activeTransfers.size, 0, "a settled request is not revived");
	assert.deepEqual(plugin.txLogger.getTransferSummaries(500).map(summary => [summary.transferId, summary.status]), [[marker, "failed"]]);
});

for (const journaled of [true, false]) {
	test(`a completed transfer frees its route across two restarts with stale details and a ${journaled ? "pending" : "drained"} journal`, async t => {
		const dir = await tempDir(t);
		const transferId = "1:job-7", id = "request:previous";
		const request = { sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformIndex: 5 };
		const operation = { transferId, queuedRequestId: id, operationType: "transfer", status: "transporting",
			sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5, startedAt: 50, sourceExportId: "job-7" };
		await writeLedger(dir, [row(transferId, "terminal", "completed", { completedAt: 90 })]);
		await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({ v: 2, handoffs: [[transferId, { destination: 2 }]],
			entries: journaled ? [{ id, request, operation }] : [] }));
		await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId, transferInfo: operation,
			savedAt: 60, events: [], summary: { status: "transporting", result: "IN_PROGRESS" } }]));

		const first = await restart(dir);
		assert.deepEqual(first.plugin.txLogger.getTransferSummaries().map(r => [r.transferId, r.status]), [[transferId, "completed"]]);
		const detail = await ControllerPlugin.prototype.readTransactionLog.call(first.plugin, { transferId });
		assert.equal(detail.transferInfo.status, "completed");
		assert.equal(detail.summary.result, "SUCCESS");
		first.orch.stop();
		const { plugin, orch } = await restart(dir);
		await expectFreshExport(plugin, orch, dir, request);
	});
}

async function expectFreshExport(plugin, orch, dir, request) {
	const sent = [];
	plugin.controller.sendTo = async (_, msg) => {
		sent.push(msg);
		return { success: false, error: "end of fixture" };
	};
	const next = await orch.handleStartPlatformTransferRequest(request);
	assert.equal(next.success, true, next.error);
	// The pump dispatches asynchronously. Wait for the fixture's rejected export to
	// leave the durable queue before tearing down the controller's directory.
	for (let attempt = 0; attempt < 100; attempt++) {
		await orch.requestQueue.pump();
		const journal = JSON.parse(await fs.readFile(path.join(dir, "queue.json"), "utf8"));
		if (!journal.entries.length) break;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.deepEqual(sent.map(msg => msg.operationId), [next.transferId], "only the new export is dispatched");
}

test("a journaled handoff retires a leftover marker detail even when its audit row was lost", async t => {
	const dir = await tempDir(t), id = "request:missing-row", transferId = "1:job-7";
	const request = { sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformIndex: 5 };
	const operation = { transferId, operationType: "transfer", status: "transporting", startedAt: 50,
		sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5, sourceExportId: "job-7" };
	await writeLedger(dir, [row(transferId, "terminal", "completed", {completedAt: 90})]);
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId: id, savedAt: 60, events: [],
		transferInfo: { ...operation, transferId: id, status: "preparing" } }]));
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({v: 2, handoffs: [[transferId, {destination: 2}]],
		entries: [{ id, request, operation }] }));
	(await restart(dir)).orch.stop();
	const {plugin, orch} = await restart(dir);
	assert.deepEqual(ids(plugin), [transferId]);
	await expectFreshExport(plugin, orch, dir, request);
});

test("the compact ledger cannot shorten the detail error from the same checkpoint", async t => {
	const dir = await tempDir(t), transferId = "1:job-7";
	const error = "failure details ".repeat(50);
	await writeLedger(dir, [row(transferId, "terminal", "failed", {error})]);
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId, savedAt: 100, events: [],
		transferInfo: {transferId, status: "failed", startedAt: 50, error}, summary: {status: "failed", error} }]));
	const {plugin} = await restart(dir);
	const detail = await ControllerPlugin.prototype.readTransactionLog.call(plugin, { transferId });
	assert.equal(detail.transferInfo.error, error);
	assert.equal(detail.summary.error, error);
});

test("a newer cleanup warning replaces a prior failure in both history views without losing events", async t => {
	const dir = await tempDir(t), transferId = "1:job-7";
	const events = [{eventType: "transfer_failed", message: "rollback"}];
	await writeLedger(dir, [row(transferId, "terminal", "cleanup_failed", {error: "Late destination copy"})]);
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId, savedAt: 60, events,
		transferInfo: {transferId, status: "failed", startedAt: 50}, summary: {status: "failed"} }]));
	const {plugin} = await restart(dir);
	assert.equal(plugin.txLogger.getTransferSummaries()[0].status, "cleanup_failed");
	const detail = await ControllerPlugin.prototype.readTransactionLog.call(plugin, { transferId });
	assert.equal(detail.transferInfo.status, "cleanup_failed");
	assert.equal(detail.summary.error, "Late destination copy");
	assert.deepEqual(detail.events, events);
});

test("a cancelled direct handoff recovers from the source alone after restart", async t => {
	const dir = await tempDir(t), transferId = "1:job-7";
	const operation = { transferId, operationType: "transfer", status: "transporting", startedAt: 50,
		sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5, sourceExportId: "job-7" };
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId, savedAt: 60, events: [], transferInfo: operation }]));
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({v: 2, entries: [],
		handoffs: [[transferId, {destination: 2, cancelledBy: transferId}]]}));
	let now = 0;
	t.mock.method(require("node:perf_hooks").performance, "now", () => now);
	const {plugin, orch} = await restart(dir);
	const actions = [];
	plugin.controller.sendTo = async (target, msg) => {
		if (msg instanceof messages.JobsStatusRequest) {
			actions.push(["observe", target.instanceId, msg.jobs[0].jobId]);
			return {version: 1, epoch: "boot", observedTick: 30, jobs: [{jobId: "job-7", state: "completed"}]};
		}
		actions.push([msg.constructor.name, target.instanceId, msg.operationId]);
		return {success: true};
	};
	await orch.observeJobs();
	now += 3600000;
	await orch.observeJobs();
	assert.deepEqual(actions, [["observe", 1, "job-7"], ["UnlockSourcePlatformRequest", 1, transferId]]);
	assert.equal(plugin.txLogger.getTransferSummaries()[0].status, "failed");
});

test("queue-only failure remains in the audit ledger if the detail store is damaged", async t => {
	const dir = await tempDir(t), id = "request:rejected";
	const request = {sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformIndex: 5};
	const operation = { transferId: id, operationType: "transfer", sourceInstanceId: 1, targetInstanceId: 2,
		platformIndex: 5, startedAt: 50, failedAt: 60, status: "failed", error: "Export refused" };
	await fs.writeFile(path.join(dir, "logs.json"), "{}");
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({v: 2, handoffs: [], entries: [{id, request, operation}]}));
	(await restart(dir)).orch.stop();
	const {plugin} = await restart(dir);
	assert.deepEqual(plugin.txLogger.getTransferSummaries().map(r => [r.status, r.error]), [["failed", "Export refused"]]);
	assert.equal(await fs.readFile(path.join(dir, "logs.json"), "utf8"), "{}");
});

test("a failure recorded only in the queue survives restart and releases the route", async t => {
	const dir = await tempDir(t), id = "request:rejected";
	const request = { sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformIndex: 5 };
	const operation = { transferId: id, operationType: "transfer", sourceInstanceId: 1, targetInstanceId: 2,
		platformIndex: 5, startedAt: 50, failedAt: 60, status: "failed", error: "Export refused" };
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({ v: 2, handoffs: [], entries: [{ id, request, operation }] }));
	const first = await restart(dir);
	assert.deepEqual(first.plugin.txLogger.getTransferSummaries().map(r => [r.status, r.error]), [["failed", "Export refused"]]);
	first.orch.stop();
	const { plugin, orch } = await restart(dir);
	assert.deepEqual(ids(plugin), [id]);
	await expectFreshExport(plugin, orch, dir, request);
});

test("an export reply saved only in detail survives two restarts and directs the next source poll", async t => {
	const dir = await tempDir(t);
	const id = "request:exporting", request = { sourceInstanceId: 1, targetInstanceId: 2, sourcePlatformIndex: 5 };
	const operation = { transferId: id, operationType: "transfer", status: "preparing", startedAt: 50,
		sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5 };
	await fs.writeFile(path.join(dir, "queue.json"), JSON.stringify({ v: 2, handoffs: [], entries: [{ id, request, operation }] }));
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([{ transferId: id, savedAt: 60, events: [],
		summary: { timing: { v: 1, records: [{ id: "export", status: "running" }] } },
		transferInfo: { ...operation, sourceExportId: "job-7" } }]));
	(await restart(dir)).orch.stop();
	const { plugin, orch } = await restart(dir);
	const detail = await ControllerPlugin.prototype.readTransactionLog.call(plugin, { transferId: id });
	assert.equal(detail.transferInfo.sourceExportId, "job-7");
	assert.equal(detail.summary.timing.records[0].status, "interrupted");
	const requests = [];
	plugin.controller.sendTo = async (target, message) => {
		requests.push([target.instanceId, message]);
		return { version: 1, epoch: "boot", observedTick: 30, jobs: [{ jobId: "job-7", state: "running" }] };
	};
	let now = 0;
	t.mock.method(require("node:perf_hooks").performance, "now", () => now);
	await orch.observeJobs();
	now += 24 * 60 * 60 * 1000;
	await orch.observeJobs();
	assert.deepEqual(requests, [[1, new messages.JobsStatusRequest([{ jobId: "job-7" }])]]);
});

test("a delayed audit append cannot overwrite another operation's newer detail checkpoint", async t => {
	const dir = await tempDir(t);
	const { plugin, orch } = makeHarness(dir);
	t.after(() => orch.stop());
	const blocked = Promise.withResolvers(), release = Promise.withResolvers();
	const append = plugin.recordAuditRow;
	plugin.recordAuditRow = async record => { blocked.resolve(); await release.promise; await append(record); };
	for (const id of ["1:first", "1:second"]) {
		plugin.activeTransfers.set(id, { transferId: id, status: "completed", operationType: "transfer",
			platformIndex: 5, sourceInstanceId: 1, targetInstanceId: 2, startedAt: 50, completedAt: 90 });
		plugin.txLogger.logTransactionEvent(id, "completed", "Checkpoint retained");
	}
	const earlier = plugin.txLogger.persistTransactionLog("1:first");
	await blocked.promise;
	try { await plugin.txLogger.persistTransactionLog("1:second", false); } finally { release.resolve(); }
	await earlier;
	const boot = await restart(dir);
	for (const transferId of ["1:first", "1:second"]) {
		const detail = await ControllerPlugin.prototype.readTransactionLog.call(boot.plugin, { transferId });
		assert.equal(detail.events?.[0]?.message, "Checkpoint retained", transferId);
	}
});

test("a marker left listed by an earlier version leaves the list for good at the first start that still has the transfer's details", async t => {
	const dir = await tempDir(t);
	const marker = "request:e81cbfa1", canonical = "1:148_demo-hauler";
	await writeLedger(dir, [row(marker, "terminal", "preparing"), row(canonical, "start", "transporting"),
		row(canonical, "terminal", "completed", { completedAt: 90 })]);
	const detail = [{ transferId: canonical, savedAt: 100, events: [],
		transferInfo: { transferId: canonical, status: "completed", queuedRequestId: marker, startedAt: 50 } }];

	const stale = { transferId: marker, savedAt: 60, events: [], summary: {},
		transferInfo: { transferId: marker, operationType: "transfer", status: "preparing",
			sourceInstanceId: 1, targetInstanceId: 2, platformIndex: 5, sourceExportId: "148_demo-hauler", startedAt: 50 } };
	assert.deepEqual(await listedAfterStart(dir, [...detail, stale]), [[canonical, "completed"]]);

	// The ledger advanced, but the detail store still contains the pre-handoff checkpoint.
	await fs.writeFile(path.join(dir, "logs.json"), JSON.stringify([stale]));
	const { plugin } = await restart(dir);
	assert.equal(plugin.activeTransfers.size, 0, "the stale checkpoint cannot reserve either instance");
	assert.deepEqual(ids(plugin), [canonical]);
});

test("only a marker that a canonical record names leaves the list", async t => {
	const dir = await tempDir(t);
	const interrupted = "request:interrupted", canonical = "1:job-1";
	// A ledger row claiming a canonical transfer was superseded removes nothing: the canonical ID
	// is what refuses a second import of the same export.
	await writeLedger(dir, [row(interrupted, "terminal", "preparing", { timingPendingRecovery: true }),
		row(canonical, "terminal", "completed"),
		{ ...row(canonical, "terminal", "completed"), supersededBy: "1:job-2" }]);
	// No record names the interrupted request as the one it came from.
	const detail = [{ transferId: canonical, savedAt: 100, events: [],
		transferInfo: { transferId: canonical, status: "completed", queuedRequestId: "request:another" } }];

	assert.deepEqual((await listedAfterStart(dir, detail)).sort(), [[canonical, "completed"], [interrupted, "preparing"]]);
});
