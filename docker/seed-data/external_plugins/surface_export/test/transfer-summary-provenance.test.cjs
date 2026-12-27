"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { TransactionLogger } = require(path.join(distNode, "lib", "history", "transaction-logger.js"));
const { buildAuditRow, foldAuditRows, countRevisions } = require(path.join(distNode, "lib", "history", "audit-ledger.js"));

const ACTIVE_ID = "2:001_alpha";
const PERSISTED_ID = "2:002_beta";
const BOTH_ID = "2:003_gamma";

function makeLogger({ active = [], persisted = [], extraRows = [], dropLedgerRows = false } = {}) {
	const persistedEntries = persisted.map(entry => ({
		transferId: entry.transferId,
		savedAt: entry.startedAt || 2_000,
		events: [],
		transferInfo: {
			platformName: entry.platformName || "pad",
			operationType: "transfer",
			sourceInstanceId: 2,
			targetInstanceId: 1,
			status: entry.status || "completed",
			startedAt: entry.startedAt || 2_000,
		},
	}));
	const auditRows = dropLedgerRows ? [...extraRows] : [
		...persistedEntries.map(entry => buildAuditRow({
			transferId: entry.transferId,
			rowKind: "terminal",
			savedAt: entry.savedAt,
			eventCount: entry.events.length,
			lastEventAt: null,
			info: entry.transferInfo,
		})),
		...extraRows,
	];
	const plugin = {
		activeTransfers: new Map(active.map(entry => [entry.transferId, {
			platformName: entry.platformName || "pad",
			sourceInstanceId: 2,
			targetInstanceId: 1,
			status: entry.status || "completed",
			startedAt: entry.startedAt || 1_000,
			exportId: null,
		}])),
		persistedTransactionLogs: persistedEntries,
		auditIndex: foldAuditRows(auditRows),
		auditRevisions: countRevisions(auditRows),
		platformStorage: new Map(),
		transactionLogs: new Map(),
		platformTree: { resolveInstanceName: (id) => `instance-${id}` },
		logger: { info() {}, error() {}, warn() {} },
	};
	return new TransactionLogger(plugin);
}

const byId = (summaries) => new Map(summaries.map(s => [s.transferId, s]));

test("live transfer and log emissions identify active cleanup failures without waiting for a tree refresh", () => {
	const { SubscriptionManager } = require(path.join(distNode, "lib", "connections", "subscription-manager.js"));
	const { shipPhaseFor } = require(path.join(distNode, "shared", "transfer-status.js"));
	const logger = makeLogger({ active: [{ transferId: ACTIVE_ID, status: "cleanup_failed" }] });
	const plugin = logger.plugin, emitted = [];
	plugin.txLogger = logger;
	plugin.transferRevision = 0;
	plugin.logRevision = 0;
	plugin.surfaceExportSubscriptions = new Map([[{ send: event => emitted.push(event) }, { transfers: true, logs: true }]]);
	const manager = new SubscriptionManager(plugin, { RateLimiter: class { activate() {} cancel() {} } },
		require(path.join(distNode, "messages.js")));
	const transfer = plugin.activeTransfers.get(ACTIVE_ID);
	transfer.transferId = ACTIVE_ID;
	manager.emitTransferUpdate(transfer);
	assert.equal(emitted[0].transfer.registrySource, "active");
	assert.equal(shipPhaseFor(emitted[0].transfer).terminal, false);
	manager.emitLogUpdate(ACTIVE_ID, { eventType: "transfer_failed", timestampMs: 100 });
	assert.equal(emitted[1].transferInfo.registrySource, "active");
	assert.equal(shipPhaseFor(emitted[1].transferInfo).terminal, false);
});

test("gateway summaries preserve pending recovery and only expose acknowledged source recovery", () => {
	const logger=makeLogger({active:[{transferId:ACTIVE_ID,status:"error"}]});
	const transfer=logger.plugin.activeTransfers.get(ACTIVE_ID);
	transfer.transferId=ACTIVE_ID;
	transfer.timingPendingRecovery=true;
	logger.plugin.transactionLogs.set(ACTIVE_ID,[{eventType:"rollback_success"}]);
	let row=logger.getTransferSummaries()[0];
	assert.equal(row.timingPendingRecovery,true);assert.equal(row.sourceRestored,false);
	transfer.timingPendingRecovery=false;
	row=logger.getTransferSummaries()[0];assert.equal(row.sourceRestored,true);
	logger.plugin.subscriptions = { emitLogUpdate() {} };
	logger.logTransactionEvent(ACTIVE_ID, "rollback_failed", "unlock rejected");
	assert.equal(logger.getTransferSummaries()[0].sourceRestored,false);
});
test("terminal ledger summaries keep recovery flags across detail eviction and older ledger formats",()=>{
	for(const legacy of [false,true]) {
		const logger=makeLogger({persisted:[{transferId:PERSISTED_ID,status:'error'}]});
		const entry=logger.plugin.persistedTransactionLogs[0];
		entry.transferInfo.timingPendingRecovery=true;
		const row=logger.plugin.auditIndex.get(PERSISTED_ID);
		if(!legacy) {
			Object.assign(row,buildAuditRow({transferId:PERSISTED_ID,rowKind:'terminal',savedAt:entry.savedAt,
				eventCount:0,lastEventAt:null,info:entry.transferInfo}));
			logger.plugin.persistedTransactionLogs=[];
		}
		assert.equal(logger.getTransferSummaries()[0].timingPendingRecovery,true);
	}
});
test("old retained detail cannot reinstate recovery after a newer explicit ledger observation",()=>{
	const logger=makeLogger({persisted:[{transferId:PERSISTED_ID,status:'error'}]});
	logger.plugin.persistedTransactionLogs[0].transferInfo.timingPendingRecovery=true;
	Object.assign(logger.plugin.auditIndex.get(PERSISTED_ID),{timingPendingRecovery:false,savedAt:9000});
	assert.equal(logger.getTransferSummaries()[0].timingPendingRecovery,false);
});

const LEDGER_ONLY_ID = "2:005_epsilon";

test("an unknown start time stays unknown, sorts last and never proves the same attempt", () => {
	const row = buildAuditRow({ transferId: LEDGER_ONLY_ID, rowKind: "terminal", savedAt: 2_000, eventCount: 0,
		lastEventAt: null, info: { status: "completed" } });
	const logger = makeLogger({ active: [{ transferId: ACTIVE_ID }], extraRows: [row], dropLedgerRows: true,
		persisted: [{ transferId: LEDGER_ONLY_ID }, { transferId: PERSISTED_ID }] });
	for (const log of logger.plugin.persistedTransactionLogs) Object.assign(log.transferInfo, { startedAt: null, sourceRestored: true });
	const summaries = logger.getTransferSummaries();
	assert.deepEqual(summaries.map(summary => [summary.transferId, summary.startedAt]),
		[[ACTIVE_ID, 1_000], [LEDGER_ONLY_ID, null], [PERSISTED_ID, null]]);
	assert.equal(summaries[1].sourceRestored, undefined);
});

function startOnlyRow(transferId) {
	return buildAuditRow({ transferId, rowKind: "start", savedAt: 2_000, eventCount: 1,
		lastEventAt: 2_000, info: { status: "transporting", startedAt: 2_000,
			platformName: "cleanup-fault", sourceInstanceId: 2, targetInstanceId: 1 } });
}

for (const status of ["cleanup_failed", "completed", "failed", "error"]) {
	test(`retained ${status} detail supersedes a start-only ledger entry`, () => {
		const summary = byId(makeLogger({
			persisted: [{ transferId: PERSISTED_ID, status }],
			extraRows: [startOnlyRow(PERSISTED_ID)], dropLedgerRows: true,
		}).getTransferSummaries()).get(PERSISTED_ID);
		assert.equal(summary.status, status, "a recorded result must not reappear as in transit after restart");
		assert.equal(summary.registrySource, "persisted");
		assert.equal(summary.revisions, 0, "do not invent a terminal ledger row");
	});
}

test("a live transfer still wins over retained detail and a start-only ledger", () => {
	const summary = byId(makeLogger({
		active: [{ transferId: BOTH_ID, status: "awaiting_validation" }],
		persisted: [{ transferId: BOTH_ID, status: "cleanup_failed" }],
		extraRows: [startOnlyRow(BOTH_ID)], dropLedgerRows: true,
	}).getTransferSummaries()).get(BOTH_ID);
	assert.equal(summary.status, "awaiting_validation");
	assert.equal(summary.registrySource, "active");
});

test("nonterminal detail does not turn a start-only ledger into a recorded result", () => {
	const summary = byId(makeLogger({
		persisted: [{ transferId: PERSISTED_ID, status: "awaiting_validation" }],
		extraRows: [startOnlyRow(PERSISTED_ID)], dropLedgerRows: true,
	}).getTransferSummaries()).get(PERSISTED_ID);
	assert.equal(summary.status, "transporting");
});

test("a different attempt's retained verdict cannot replace a newer start", () => {
	const summary = byId(makeLogger({
		persisted: [{ transferId: PERSISTED_ID, status: "completed", startedAt: 1_000 }],
		extraRows: [startOnlyRow(PERSISTED_ID)], dropLedgerRows: true,
	}).getTransferSummaries()).get(PERSISTED_ID);
	assert.equal(summary.status, "transporting");
	assert.equal(summary.startedAt, 2_000);
});

test("a transfer present ONLY in the audit ledger still appears in the list", () => {
	const row = buildAuditRow({
		transferId: LEDGER_ONLY_ID,
		rowKind: "terminal",
		savedAt: 5_000,
		eventCount: 4,
		lastEventAt: 5_100,
		info: {
			platformName: "evicted-pad",
			operationType: "transfer",
			sourceInstanceId: 2,
			targetInstanceId: 1,
			status: "completed",
			startedAt: 5_000,
		},
	});
	const summaries = makeLogger({ extraRows: [row] }).getTransferSummaries();
	const summary = byId(summaries).get(LEDGER_ONLY_ID);

	assert.ok(summary, "a transfer whose detail was evicted must still be listed");
	assert.equal(summary.platformName, "evicted-pad");
	assert.equal(summary.status, "completed");
	assert.equal(summary.registrySource, "persisted",
		"history, not a live blocker — the retry guard never reads the ledger");
});

test("a second terminal row is visible as a revision, not silently collapsed", () => {
	const base = {
		rowKind: "terminal",
		info: { platformName: "pad", operationType: "transfer", sourceInstanceId: 2, targetInstanceId: 1, startedAt: 6_000 },
	};
	const first = buildAuditRow({ ...base, transferId: "2:006_zeta", savedAt: 6_000, eventCount: 3, lastEventAt: 6_010,
		info: { ...base.info, status: "failed" } });
	const second = buildAuditRow({ ...base, transferId: "2:006_zeta", savedAt: 6_500, eventCount: 5, lastEventAt: 6_510,
		info: { ...base.info, status: "completed" } });

	const summaries = makeLogger({ extraRows: [first, second] }).getTransferSummaries();
	const summary = byId(summaries).get("2:006_zeta");

	assert.equal(summary.revisions, 2, "both verdicts must be counted");
	assert.equal(summary.status, "completed", "the later terminal row is the current one");
});

test("a terminal row is never buried by a start row that lands after it", () => {
	const shared = { transferId: "2:007_eta", info: { platformName: "pad", sourceInstanceId: 2, targetInstanceId: 1 } };
	const terminal = buildAuditRow({ ...shared, rowKind: "terminal", savedAt: 7_000, eventCount: 4, lastEventAt: 7_010,
		info: { ...shared.info, status: "completed", startedAt: 7_000 } });
	const lateStart = buildAuditRow({ ...shared, rowKind: "start", savedAt: 7_500, eventCount: 0, lastEventAt: null,
		info: { ...shared.info, status: "awaiting_validation", startedAt: 7_500 } });

	const summaries = makeLogger({ extraRows: [terminal, lateStart] }).getTransferSummaries();
	assert.equal(byId(summaries).get("2:007_eta").status, "completed",
		"a start row must never supersede a terminal one, whatever the file order");
});

test("a start-only transfer reports ZERO recorded verdicts, not one", () => {
	const started = buildAuditRow({
		transferId: "2:008_theta",
		rowKind: "start",
		savedAt: 8_000,
		eventCount: 1,
		lastEventAt: 8_010,
		info: { platformName: "pad", sourceInstanceId: 2, targetInstanceId: 1, status: "awaiting_validation", startedAt: 8_000 },
	});

	const summary = byId(makeLogger({ extraRows: [started] }).getTransferSummaries()).get("2:008_theta");

	assert.ok(summary, "an interrupted transfer must still be listed");
	assert.equal(summary.revisions, 0, "no terminal row means no verdict was ever recorded");
});


test("a transfer whose LEDGER ROW FAILED TO WRITE is still listed", () => {
	const summaries = makeLogger({
		persisted: [{ transferId: PERSISTED_ID, status: "completed" }],
		dropLedgerRows: true,
	}).getTransferSummaries();

	const summary = byId(summaries).get(PERSISTED_ID);
	assert.ok(summary, "the detail entry is the only surviving evidence — it must reach the list");
	assert.equal(summary.status, "completed", "and carry its real verdict, not a placeholder");
	assert.equal(summary.registrySource, "persisted",
		"still history rather than a live blocker: the retry guard reads neither store");
});

test("the LEDGER still wins where the two disagree", () => {
	const ledgerRow = buildAuditRow({
		transferId: "2:012_mu",
		rowKind: "terminal",
		savedAt: 12_000,
		eventCount: 1,
		lastEventAt: 12_010,
		info: { platformName: "pad", sourceInstanceId: 2, targetInstanceId: 1, status: "completed", startedAt: 12_000 },
	});
	const summaries = makeLogger({
		persisted: [{ transferId: "2:012_mu", status: "failed", startedAt: 12_000 }],
		extraRows: [ledgerRow],
		dropLedgerRows: true,
	}).getTransferSummaries();

	assert.equal(summaries.filter(s => s.transferId === "2:012_mu").length, 1, "and must not duplicate");
	assert.equal(byId(summaries).get("2:012_mu").status, "completed",
		"the ledger row is the permanent record; the detail entry only fills gaps it leaves");
});
