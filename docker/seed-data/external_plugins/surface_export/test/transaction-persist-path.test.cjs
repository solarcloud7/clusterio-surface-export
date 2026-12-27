"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { setOutputFileWriterForTest } = require(path.join(distNode, "lib", "storage", "persist-queue.js"));
const { TransactionLogger } = require(path.join(distNode, "lib", "history", "transaction-logger.js"));
// Stays until the process ends: the usual writer would create the folder of a finished test again.
setOutputFileWriterForTest(async (file, data) => { fs.writeFileSync(file, data); });

function tempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surface-export-persist-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeHarness(t, { detailCap, extraLogIds = [] } = {}) {
	const dir = tempDir(t);
	const file = path.join(dir, "transactions.json");
	const transferId = "1:001_subject";
	const transfer = {
		transferId,
		operationType: "transfer",
		platformName: "pad",
		platformIndex: 3,
		forceName: "player",
		sourceInstanceId: 1,
		targetInstanceId: 2,
		status: "completed",
		startedAt: 1_000,
	};
	const transactionLogs = new Map([[transferId, [{ timestampMs: 1_010, eventType: "transfer_created", message: "x" }]]]);
	for (const id of extraLogIds) {
		transactionLogs.set(id, [{ timestampMs: 900, eventType: "stale", message: "y" }]);
	}
	const plugin = {
		gatewayConfig: { transferRefusal: () => null },
		transactionLogPath: file,
		transactionLogs,
		persistedTransactionLogs: [],
		activeTransfers: new Map([[transferId, transfer]]),
		platformStorage: new Map(),
		transactionLogLoadError: null,
		auditIndex: new Map(),
		auditRevisions: new Map(),
		auditRows: [],
		recordAuditRow: async function (row) { this.auditRows.push(row); },
		controller: {
			config: detailCap === undefined
				? undefined
				: { get: (key) => (key.endsWith("transaction_log_detail_entries") ? detailCap : undefined) },
		},
		platformTree: { resolveInstanceName: (id) => `instance-${id}` },
		subscriptions: { emitLogUpdate() {} },
		logger: { error() {}, info() {}, verbose() {}, warn() {} },
	};
	return { txLogger: new TransactionLogger(plugin), plugin, transferId, file };
}

test("rollback evidence is hydrated once, updated by events, and survives detail retention", async t => {
	const { txLogger, plugin, transferId, file } = makeHarness(t);
	const transfer = plugin.activeTransfers.get(transferId);
	transfer.status = "failed";
	const events = [{ eventType: "rollback_failed" }];
	let reads = 0;
	plugin.transactionLogs.set(transferId, new Proxy(events, { get(target, key) {
		if (key === "0") reads++;
		return Reflect.get(target, key);
	} }));
	assert.equal(txLogger.buildTransferInfo(transfer).sourceRollback, "failed");
	const hydratedReads = reads;
	assert.ok(hydratedReads > 0);
	for (let i = 0; i < 5; i++) assert.equal(txLogger.buildTransferInfo(transfer).sourceRollback, "failed");
	assert.equal(reads, hydratedReads);
	await txLogger.persistTransactionLog(transferId);
	const recorded = plugin.auditRows.at(-1);
	assert.equal(recorded.sourceRollback, "failed");
	plugin.activeTransfers.clear();
	plugin.persistedTransactionLogs = [];
	plugin.auditIndex.set(transferId, recorded);
	assert.equal(txLogger.getTransferSummaries().find(row => row.transferId === transferId).sourceRollback, "failed");
	plugin.activeTransfers.set(transferId, transfer);
	txLogger.logTransactionEvent(transferId, "rollback_success", "acknowledged");
	assert.equal(txLogger.buildTransferInfo(transfer).sourceRollback, "succeeded");
	assert.equal(txLogger.buildTransferInfo(transfer).sourceRestored, true);
	await txLogger.persistTransactionLog(transferId);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[0].transferInfo.sourceRollback, "succeeded");
});

for (const success of [true, false]) {
	test(`late ${success ? "success" : "discard failure"} keeps cleanup visible after history reload`, async t => {
		const { TransferOrchestrator } = require(path.join(distNode, "lib", "transfers", "transfer-orchestrator.js"));
		const { shipPhaseFor } = require(path.join(distNode, "shared", "transfer-status.js"));
		const { txLogger, plugin, transferId, file } = makeHarness(t);
		plugin.txLogger = txLogger;
		plugin.subscriptions.emitTransferUpdate = () => {};
		plugin.subscriptions.queueTreeBroadcast = () => {};
		plugin.controller.sendTo = () => assert.fail("late verdict must not send platform commands");
		const transfer = plugin.activeTransfers.get(transferId);
		Object.assign(transfer, { status: "failed", sourceRollback: "succeeded", timingPendingRecovery: false });
		const orch = new TransferOrchestrator(plugin, {});
		t.after(() => orch.stop());
		await orch.handleTransferValidation({ transferId, success,
			validation: success ? {} : { cleanup_failed: true, cleanup_error: "discard rejected" } });
		assert.equal(transfer.status, "cleanup_failed");
		assert.equal(transfer.sourceRollback, "succeeded");
		assert.equal(transfer.timingPendingRecovery, false);
		const stored = JSON.parse(fs.readFileSync(file, "utf8"));
		const audit = JSON.parse(JSON.stringify(plugin.auditRows.at(-1)));
		assert.ok(stored[0].events.some(event => event.eventType === "validation_after_settle"));
		plugin.activeTransfers.clear();
		plugin.transactionLogs.clear();
		plugin.persistedTransactionLogs = stored;
		const restarted = new TransactionLogger(plugin);
		const assertPending = () => {
			const row = restarted.getTransferSummaries().find(entry => entry.transferId === transferId);
			assert.equal(row.registrySource, "persisted");
			assert.equal(shipPhaseFor(row).terminal, false, "unresolved destination cleanup must survive reload");
		};
		assertPending();
		delete stored[0].transferInfo.lateDestinationCleanup;
		const legacy = new TransactionLogger(plugin).getTransferSummaries().find(row => row.transferId === transferId);
		assert.equal(shipPhaseFor(legacy).terminal, false, "older details must recover the existing late-verdict evidence");
		plugin.auditIndex.set(transferId, audit);
		plugin.persistedTransactionLogs = [];
		assertPending();
	});
}

test("retention trims the detail store on write", async t => {
	const { txLogger, plugin, transferId, file } = makeHarness(t, { detailCap: 10 });
	plugin.persistedTransactionLogs = Array.from({ length: 15 }, (_u, i) => ({
		transferId: `old-${i}`, savedAt: i + 1, events: [], transferInfo: { status: "completed" },
	}));

	await txLogger.persistTransactionLog(transferId);

	const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(onDisk.length, 10, "the cap is enforced against what is actually written");
	assert.ok(onDisk.some(e => e.transferId === transferId), "the entry just written must be among them");
});

test("with no cap configured the store is not trimmed", async t => {
	const { txLogger, plugin, transferId, file } = makeHarness(t, { detailCap: undefined });
	plugin.persistedTransactionLogs = Array.from({ length: 40 }, (_u, i) => ({
		transferId: `old-${i}`, savedAt: i, events: [], transferInfo: { status: "completed" },
	}));

	await txLogger.persistTransactionLog(transferId);

	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 41);
});


test("two concurrent persists both survive — neither entry is lost", async t => {
	const { txLogger, plugin, file } = makeHarness(t);
	const second = "1:002_rival";
	plugin.transactionLogs.set(second, [{ timestampMs: 1_020, eventType: "transfer_created", message: "x" }]);
	plugin.activeTransfers.set(second, {
		transferId: second, operationType: "transfer", platformName: "pad-2", platformIndex: 4,
		forceName: "player", sourceInstanceId: 1, targetInstanceId: 2, status: "completed", startedAt: 1_000,
	});

	await Promise.all([
		txLogger.persistTransactionLog("1:001_subject"),
		txLogger.persistTransactionLog(second),
	]);

	const onDisk = JSON.parse(fs.readFileSync(file, "utf8")).map(e => e.transferId);
	assert.ok(onDisk.includes("1:001_subject"), "the first transfer's detail must be on disk");
	assert.ok(onDisk.includes(second), "and so must the second's — neither may be lost to the race");
});

test("an unresolved transfer keeps its events even when evicted from activeTransfers", async t => {
	const { txLogger, plugin, transferId } = makeHarness(t);
	const inFlight = "1:777_inflight";
	plugin.transactionLogs.set(inFlight, [{ timestampMs: 800, eventType: "transfer_created", message: "x" }]);
	plugin.auditIndex.set(inFlight, { transferId: inFlight, rowKind: "start", status: "awaiting_validation" });

	await txLogger.persistTransactionLog(transferId);

	assert.ok(plugin.transactionLogs.has(inFlight),
		"a transfer whose ledger row is still `start` has not resolved — its events must not be dropped");
});

test("a history file that parses but is not an array latches instead of being overwritten", async t => {
	const dir = tempDir(t);
	const file = path.join(dir, "transactions.json");
	const original = '{"transferId":"hand-edited"}\n';
	fs.writeFileSync(file, original);
	const { txLogger, plugin, transferId } = makeHarness(t);
	plugin.transactionLogPath = file;

	await txLogger.loadTransactionLogs();
	assert.ok(plugin.transactionLogLoadError, "a non-array history must latch the gate");

	await txLogger.persistTransactionLog(transferId);
	assert.equal(fs.readFileSync(file, "utf8"), original, "the original bytes must be preserved");
});

test("a detail entry with NO LEDGER ROW outranks a same-class sibling when the window trims", t => {
	const { txLogger, plugin } = makeHarness(t, { detailCap: 10 });

	const entries = [];
	for (let i = 0; i < 12; i += 1) {
		const transferId = `1:1${String(i).padStart(2, "0")}`;
		entries.push({
			transferId,
			savedAt: 1_000 + i,
			events: [],
			transferInfo: { status: "completed", startedAt: 1_000 + i },
		});
		if (i > 0) {
			plugin.auditIndex.set(transferId, { transferId, rowKind: "terminal" });
		}
	}

	const retained = txLogger.applyDetailRetention(entries);

	assert.equal(retained.length, 10, "the cap must still bind");
	assert.ok(retained.some(e => e.transferId === "1:100"),
		"the row-less entry must survive a sibling that still has its permanent row");
	assert.ok(!retained.some(e => e.transferId === "1:101"),
		"and it must have DISPLACED one — otherwise the cap simply fit everything and this proves nothing");
});


test("a recycled transferId archives the old record and starts the live id clean", async t => {
	const { txLogger, plugin, transferId } = makeHarness(t);

	await txLogger.persistTransactionLog(transferId);
	assert.equal(plugin.persistedTransactionLogs.length, 1);

	await txLogger.archiveRecycledTransferId(transferId, 9_999);

	const archived = plugin.persistedTransactionLogs[0];
	assert.match(archived.transferId, new RegExp(`^${transferId}@\\d+$`),
		"the old record must keep its history under a recognizable archival id");
	assert.equal(archived.transferInfo.transferId, archived.transferId,
		"the nested info must carry the archival id too, or id-based readers see a ghost");
	assert.ok(!plugin.transactionLogs.has(transferId),
		"stale in-memory events must go — logTransactionEvent reuses an existing array, so leaving "
		+ "them would MERGE two operations' event streams");
	assert.ok(plugin.auditRows.some(r => r.transferId === archived.transferId && r.rowKind === "terminal"),
		"the archived record needs a ledger row under its archival id — without one, retention's "
		+ "isPinned treats it as 'only surviving evidence' and keeps it FOREVER, and the list shows "
		+ "revisions:0 for an operation that recorded a verdict");

	plugin.activeTransfers.set(transferId, {
		transferId, operationType: "transfer", platformName: "pad", platformIndex: 3,
		forceName: "player", sourceInstanceId: 1, targetInstanceId: 2,
		status: "completed", startedAt: 9_999,
	});
	plugin.transactionLogs.set(transferId,
		[{ timestampMs: 10_000, eventType: "transfer_created", message: "new run" }]);
	await txLogger.persistTransactionLog(transferId);

	assert.equal(plugin.persistedTransactionLogs.length, 2, "two operations, two records");
	const last = plugin.persistedTransactionLogs[plugin.persistedTransactionLogs.length - 1];
	assert.equal(last.transferId, transferId, "the newest entry owns the live id — `latest` is honest again");
});

test("the same operation re-registering does NOT archive its own record", async t => {
	const { txLogger, plugin, transferId } = makeHarness(t);
	await txLogger.persistTransactionLog(transferId);

	await txLogger.archiveRecycledTransferId(transferId, 1_000);

	assert.equal(plugin.persistedTransactionLogs[0].transferId, transferId,
		"a matching startedAt is the same operation; its record must stay live");
});
