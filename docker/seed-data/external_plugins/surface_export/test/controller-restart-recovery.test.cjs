"use strict";

// Regression tests for controller crashes across the transfer handoff boundaries:
// 1. import_ack: recovery intent is durable BEFORE ImportPlatformRequest is sent, so a crash
//    right after destination acceptance still recovers to one completed transfer.
// 2. claimed: a crash after claimHandoff + durable intent and before dispatch reconciles
//    against conclusive live evidence (no hold, no job/upload, no lineage copy, uncommitted
//    registry, pre_commit source) to restore the source once; ambiguous evidence stays protected.
// 3. after_complete: a crash after terminal completion is persisted and before pending_transfers
//    is retired does not duplicate audit rows or clobber the original event history.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Address } = require("@clusterio/lib");
const { database, messages, sendFromGame, sendFromPage, server, transferCluster, verdict } = require("./controller-harness.cjs");
const { InstancePlugin } = require("../dist/node/instance.js");
const { loadControllerAudit, recordControllerAuditRow } = require("../dist/node/lib/history/controller-audit.js");
const { buildAuditRow } = require("../dist/node/lib/history/audit-ledger.js");

const OPEN = "surface_export_pending_transfers.json";
const AUDIT = "surface_export_transaction_audit.jsonl";
const DETAILS = "surface_export_transaction_logs.json";
const QUEUE = "surface_export_transfer_queue.json";
const ID = "1:job";
const LINEAGE = "lineage:boot:3";

async function auditLines(db) {
	const raw = await db.text(AUDIT);
	return raw.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function withNoHoldAnswer(world, overrides = {}) {
	const base = world.answer;
	world.answer = async (instanceId, message) => {
		if (overrides.onMessage) {
			const custom = await overrides.onMessage(instanceId, message);
			if (custom !== undefined) {
				world.sent.push({ instanceId, name: message.constructor.name, action: message.action, operationId: message.operationId });
				return custom;
			}
		}
		if (message instanceof messages.DestinationTransferGateRequest && world.hold?.transferId !== message.transferId) {
			world.sent.push({ instanceId, name: message.constructor.name, action: message.action, operationId: message.operationId });
			return { success: false, error: `No destination hold for transfer_id ${message.transferId}` };
		}
		return base(instanceId, message);
	};
}

test("import_ack cut: recovery intent is durable BEFORE ImportPlatformRequest is sent and restart completes once", async t => {
	const { db, world, start } = await transferCluster(t);
	let intentOnDiskDuringDispatch = null;
	const baseAnswer = world.answer;
	world.answer = async (instanceId, message) => {
		if (message instanceof messages.ImportPlatformRequest) {
			intentOnDiskDuringDispatch = await db.json(OPEN);
		}
		return baseAnswer(instanceId, message);
	};

	const controller = await start();
	const res = await sendFromGame(controller);
	assert.equal(res.success, true);
	assert.ok(Array.isArray(intentOnDiskDuringDispatch), "pending_transfers must already exist on disk before ImportPlatformRequest is sent");
	assert.deepEqual(intentOnDiskDuringDispatch.map(entry => entry.transferId), [ID]);
	assert.equal(intentOnDiskDuringDispatch[0].lineage, LINEAGE);
	assert.equal(intentOnDiskDuringDispatch[0].lineageGeneration, 0);

	// Simulate abrupt controller loss right after destination accepted the import (destination finished & staged hold).
	await controller.stop();
	world.sent.length = 0;

	const restarted = await start();
	await restarted.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.count("ImportPlatformRequest"), 0, "recovery must never re-import");
	assert.equal(world.count("DeleteSourcePlatformRequest"), 1);
	assert.deepEqual(world.sent.filter(entry => entry.action).map(entry => entry.action), ["verify", "go_live"]);
	assert.equal(restarted.plugin.activeTransfers.get(ID).status, "completed");
	assert.deepEqual(await db.json(OPEN), []);
	assert.equal(restarted.plugin.lineageRegistry.get(LINEAGE).generation, 1);

	const rowsAfterFirst = (await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal");
	assert.equal(rowsAfterFirst.length, 1, "exactly one terminal completion audit row");

	// A second restart is a clean no-op.
	await restarted.stop();
	world.sent.length = 0;
	const third = await start();
	await third.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.sent.length, 0);
	const rowsAfterSecond = (await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal");
	assert.equal(rowsAfterSecond.length, 1);
});

test("claimed cut: crash after handoff + durable intent before dispatch restores source once and settles cleanly", async t => {
	const { db, world, start } = await transferCluster(t);
	const reachedDispatch = Promise.withResolvers();
	const freezeDispatch = new Promise(() => {});
	withNoHoldAnswer(world, {
		onMessage: (_id, message) => {
			if (message instanceof messages.ImportPlatformRequest) {
				reachedDispatch.resolve();
				// Simulate abrupt controller SIGKILL right before ImportPlatformRequest leaves the controller.
				return freezeDispatch;
			}
			return undefined;
		},
	});

	const controller = await start();
	assert.equal((await controller.request(new messages.StartPlatformTransferRequest({
		sourceInstanceId: 1, sourcePlatformIndex: 3, sourcePlatformUid: "boot:3", targetInstanceId: 2, forceName: "player",
	}))).success, true);
	await controller.plugin.orchestrator.requestQueue.pump();
	await reachedDispatch.promise;
	await db.written(OPEN);
	await db.written(QUEUE);
	await controller.stop();

	// Destination never received the import: no hold, no job/upload, no lineage copy; source still locked pre_commit.
	world.hold = null;
	world.result = null;
	world.sourceState = "pre_commit";
	withNoHoldAnswer(world);
	world.sent.length = 0;

	const restarted = await start();
	assert.equal(restarted.plugin.activeTransfers.get(ID).destinationJobId, undefined, "a true claimed cut never recorded a destinationJobId");
	await restarted.plugin.orchestrator.recoverPendingTransfers();
	await restarted.plugin.orchestrator.requestQueue.pump();
	await db.written(OPEN);
	await db.written(QUEUE);

	assert.equal(world.count("ImportPlatformRequest"), 0, "must never re-import");
	assert.equal(world.count("DeleteSourcePlatformRequest"), 0, "must never delete source");
	assert.equal(world.sent.filter(entry => entry.action === "go_live").length, 0);
	assert.equal(world.count("UnlockSourcePlatformRequest"), 1, "source must be cleanly unlocked once");
	assert.equal(world.sourceState, "unlocked");

	const settled = restarted.plugin.activeTransfers.get(ID);
	assert.equal(settled.status, "failed");
	assert.equal(settled.timingPendingRecovery, false);
	assert.match(String(settled.error), /interrupted before import reached destination/i);
	assert.deepEqual(await db.json(OPEN), [], "pending intent retired after unlock");
	const queueState = await db.json(QUEUE);
	assert.deepEqual(queueState.entries, [], "queue entry drained");
	const handoff = new Map(queueState.handoffs).get(ID);
	assert.equal(handoff.cancelledBy, ID, "handoff marked cancelled");

	const terminalRows = (await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal");
	assert.equal(terminalRows.length, 1);
	assert.equal(terminalRows[0].status, "failed");

	// Second restart: clean no-op, zero extra RPCs, no duplicate audit rows.
	await restarted.stop();
	world.sent.length = 0;
	const third = await start();
	await third.plugin.orchestrator.recoverPendingTransfers();
	assert.equal(world.sent.length, 0);
	assert.equal((await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal").length, 1);
});

test("claimed cut fails closed when destination already acknowledged a jobId", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	// Complete ImportPlatformRequest so destinationJobId is persisted in queue.json.
	await sendFromPage(controller, ID);
	await db.written(OPEN);
	await db.written(QUEUE);
	await controller.stop();

	world.hold = null;
	world.result = null;
	world.sourceState = "pre_commit";
	withNoHoldAnswer(world);
	world.sent.length = 0;

	const restarted = await start();
	assert.equal(restarted.plugin.activeTransfers.get(ID).destinationJobId, "import");
	await restarted.plugin.orchestrator.recoverPendingTransfers();

	assert.equal(world.count("UnlockSourcePlatformRequest"), 0, "an acknowledged destinationJobId must never be treated as un-dispatched");
	assert.equal(restarted.plugin.pendingTransfers.has(ID), true);
	assert.equal(restarted.plugin.activeTransfers.get(ID).status, "awaiting_validation");
});

for (const [label, setup] of [
	["destination job is still running", () => ({
		onMessage: (_id, msg) => msg instanceof messages.JobsStatusRequest
			? { version: 1, epoch: "boot", observedTick: 5, jobs: [{ operationId: ID, state: "running", phase: "entities" }] }
			: undefined,
	})],
	["destination upload session is active", () => ({
		onMessage: (_id, msg) => msg instanceof messages.JobsStatusRequest
			? { version: 1, epoch: "boot", observedTick: 5, jobs: [{ operationId: ID, state: "unavailable", phase: "upload receiving" }] }
			: undefined,
	})],
	["destination JobsStatusRequest has missing epoch", () => ({
		onMessage: (_id, msg) => msg instanceof messages.JobsStatusRequest
			? { version: 1, epoch: "", observedTick: 0, jobs: [{ operationId: ID, state: "unavailable" }] }
			: undefined,
	})],
	["destination reports a copy of the lineage is present", () => ({
		onMessage: (_id, msg) => msg instanceof messages.LineagePresenceRequest
			? { success: true, lineages: msg.lineages.map(lineage => ({ lineage, present: true })) }
			: undefined,
	})],
	["destination lineage presence check fails", () => ({
		onMessage: (_id, msg) => { if (msg instanceof messages.LineagePresenceRequest) throw new Error("timeout"); return undefined; },
	})],
	["source is already committed", world => { world.sourceState = "committed"; return {}; }],
	["source lock state is unknown/offline", () => ({
		onMessage: (_id, msg) => msg instanceof messages.GetSourceTransferLockStateRequest ? { state: "unknown/offline", transferId: "job" } : undefined,
	})],
	["lineage registry already committed the transfer", async (_world, db) => {
		await db.write("surface_export_lineage_registry.json", {
			version: 1,
			entries: [[LINEAGE, { instanceId: 2, generation: 1, platformName: "ship 3", forceName: "player", lastExportId: ID, updatedAt: 1, source: "transfer" }]],
		});
		return {};
	}],
]) {
	test(`claimed cut fails closed when ${label}`, async t => {
		const { db, world, start } = await transferCluster(t);
		const reachedDispatch = Promise.withResolvers();
		const base = world.answer;
		world.answer = async (instanceId, message) => {
			if (message instanceof messages.ImportPlatformRequest) {
				reachedDispatch.resolve();
				return new Promise(() => {});
			}
			return base(instanceId, message);
		};
		const controller = await start();
		void sendFromGame(controller);
		await reachedDispatch.promise;
		await db.written(OPEN);
		await controller.stop();

		world.hold = null;
		world.result = null;
		world.sourceState = "pre_commit";
		world.answer = base;
		const overrides = await setup(world, db);
		withNoHoldAnswer(world, overrides);
		world.sent.length = 0;

		const restarted = await start();
		await restarted.plugin.orchestrator.recoverPendingTransfers();

		assert.equal(world.count("UnlockSourcePlatformRequest"), 0, "ambiguous evidence must NEVER unlock source");
		assert.equal(world.count("DeleteSourcePlatformRequest"), 0, "must never delete source");
		assert.equal(restarted.plugin.pendingTransfers.has(ID), true, "recovery intent stays intact");
		assert.equal(restarted.plugin.activeTransfers.get(ID).status, "awaiting_validation");
	});
}

test("after_complete cut: restart with stale pending intent retires it without duplicate audit row or clobbered events", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	await sendFromGame(controller);
	const pendingBeforeComplete = await db.json(OPEN);
	assert.equal(pendingBeforeComplete.length, 1);

	await controller.request(verdict(true), server(2));
	await db.written(OPEN);
	await db.written(DETAILS);
	assert.equal(controller.plugin.activeTransfers.get(ID).status, "completed");

	const detailsBefore = await db.json(DETAILS);
	const entryBefore = detailsBefore.find(entry => entry.transferId === ID);
	assert.ok(entryBefore && entryBefore.events.length >= 4, `expected full event log before crash, got ${entryBefore?.events?.length}`);
	const eventTypesBefore = entryBefore.events.map(e => e.eventType);
	const terminalBefore = (await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal");
	assert.equal(terminalBefore.length, 1);

	// Simulate crash right after persistTransactionLog finished and before removePendingTransfer wrote OPEN.
	await controller.stop();
	await db.write(OPEN, pendingBeforeComplete);
	world.sent.length = 0;

	const restarted = await start();
	await restarted.plugin.orchestrator.recoverPendingTransfers();
	await db.written(OPEN);
	await db.written(DETAILS);

	assert.equal(world.sent.length, 0, "already-completed transfer must not re-run destination gate or source delete");
	assert.deepEqual(await db.json(OPEN), [], "stale pending intent must be retired");
	assert.equal(restarted.plugin.pendingTransfers.size, 0);

	const terminalAfter = (await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal");
	assert.equal(terminalAfter.length, 1, "must NOT append a duplicate completed audit row");
	assert.equal(restarted.plugin.auditRevisions.get(ID), 1);

	const detailsAfter = await db.json(DETAILS);
	const entryAfter = detailsAfter.find(entry => entry.transferId === ID);
	assert.deepEqual(entryAfter.events.map(e => e.eventType), eventTypesBefore, "original multi-event history must remain intact");

	// Second restart confirms stability.
	await restarted.stop();
	const third = await start();
	await third.plugin.orchestrator.recoverPendingTransfers();
	assert.equal((await auditLines(db)).filter(r => r.transferId === ID && r.rowKind === "terminal").length, 1);
	const shown = await third.request(new messages.GetTransactionLogRequest({ transferId: ID }), new Address(Address.control, 1));
	assert.deepEqual(shown.events.map(e => e.eventType), eventTypesBefore);
});

test("after_complete cut between AUDIT and DETAILS settles restored activeTransfers and drains queue", async t => {
	const { db, world, start } = await transferCluster(t);
	const controller = await start();
	await sendFromPage(controller, ID);
	await db.written(OPEN);
	await db.written(QUEUE);
	await db.written(DETAILS);
	const staleOpen = await db.json(OPEN);
	const staleQueue = await db.json(QUEUE);
	const staleDetails = await db.json(DETAILS);

	await controller.request(verdict(true), server(2));
	await db.written(OPEN);
	await db.written(DETAILS);
	await controller.stop();

	// Simulate crash right after AUDIT received the terminal completed row, before DETAILS/OPEN/QUEUE updated.
	await db.write(OPEN, staleOpen);
	await db.write(QUEUE, staleQueue);
	await db.write(DETAILS, staleDetails);
	world.sent.length = 0;

	const restarted = await start();
	assert.equal(restarted.plugin.activeTransfers.get(ID).status, "awaiting_validation");
	await restarted.plugin.orchestrator.recoverPendingTransfers();
	await restarted.plugin.orchestrator.requestQueue.pump();
	await db.written(OPEN);
	await db.written(QUEUE);

	assert.equal(world.sent.length, 0);
	assert.equal(restarted.plugin.activeTransfers.get(ID).status, "completed");
	assert.equal(restarted.plugin.activeTransfers.get(ID).timingPendingRecovery, false);
	assert.deepEqual(await db.json(OPEN), []);
	assert.deepEqual((await db.json(QUEUE)).entries, [], "queue entry must be drained once settled");
	assert.deepEqual(restarted.plugin.orchestrator.requestQueue.hooks.busyInstances(), [], "instances must be freed");
});

test("failed unlock after rejected import retains rollbackPending intent and recovers after restart", async t => {
	const { db, world, start } = await transferCluster(t);
	let unlockAllowed = false;
	const base = world.answer;
	world.answer = async (instanceId, message) => {
		if (message instanceof messages.ImportPlatformRequest) return { success: false, error: "destination rejected" };
		if (message instanceof messages.UnlockSourcePlatformRequest && !unlockAllowed) {
			return { success: false, error: "source temporarily offline" };
		}
		return base(instanceId, message);
	};

	const controller = await start();
	const res = await sendFromGame(controller);
	assert.equal(res.success, false);
	await db.written(OPEN);
	const savedOpen = await db.json(OPEN);
	assert.equal(savedOpen.length, 1, "intent must stay on disk until unlock succeeds");
	assert.equal(savedOpen[0].rollbackPending, true);
	await controller.stop();

	unlockAllowed = true;
	world.sent.length = 0;
	const restarted = await start();
	await restarted.plugin.orchestrator.recoverPendingTransfers();
	await db.written(OPEN);
	assert.equal(world.count("UnlockSourcePlatformRequest"), 1);
	assert.equal(world.sourceState, "unlocked");
	assert.deepEqual(await db.json(OPEN), []);
	assert.equal(restarted.plugin.activeTransfers.get(ID).status, "failed");
});

test("recordControllerAuditRow is idempotent for duplicate terminal rows but still appends genuine updates", async t => {
	const db = await database(t);
	const noop = () => {};
	const state = {
		auditLedgerPath: db.file(AUDIT),
		logger: { info: noop, warn: noop, error: noop, verbose: noop },
		auditIndex: new Map(),
		auditRevisions: new Map(),
		auditLoadError: null,
		persistedTransactionLogs: [],
	};
	const first = buildAuditRow({
		transferId: ID, rowKind: "terminal", savedAt: 1000, eventCount: 8, lastEventAt: 999,
		info: { status: "completed", platformName: "ship 3", sourceInstanceId: 1, targetInstanceId: 2, startedAt: 500, completedAt: 999 },
	});
	const duplicate = buildAuditRow({
		transferId: ID, rowKind: "terminal", savedAt: 2000, eventCount: 1, lastEventAt: 1999,
		info: { status: "completed", platformName: "ship 3", sourceInstanceId: 1, targetInstanceId: 2, startedAt: 500, completedAt: 1999 },
	});
	await recordControllerAuditRow(state, first);
	await recordControllerAuditRow(state, duplicate);
	assert.equal((await auditLines(db)).length, 1, "duplicate terminal row must not be appended");
	assert.equal(state.auditRevisions.get(ID), 1);

	const warningUpdate = buildAuditRow({
		transferId: ID, rowKind: "terminal", savedAt: 3000, eventCount: 9, lastEventAt: 2999,
		info: { status: "completed", platformName: "ship 3", sourceInstanceId: 1, targetInstanceId: 2, startedAt: 500, completedAt: 999,
			arrivalWarnings: [{ code: "heat", count: 1, text: "Heat pipe cooled" }] },
	});
	await recordControllerAuditRow(state, warningUpdate);
	assert.equal((await auditLines(db)).length, 2, "genuine arrival-warning update must still append");
	assert.equal(state.auditRevisions.get(ID), 2);

	const fresh = { ...state, auditIndex: new Map(), auditRevisions: new Map() };
	await loadControllerAudit(fresh);
	assert.equal(fresh.auditRevisions.get(ID), 2);
});

test("InstancePlugin JobsStatusRequest catches both live and finishing Node uploads without TOCTOU window", async t => {
	const db = await database(t);
	const handlers = new Map();
	const instance = {
		id: 2,
		config: { get: key => ({ "instance.name": "server 2", "surface_export.debug_mode": false }[key]) },
		server: { handle: () => {} },
		handle: (Msg, fn) => handlers.set(Msg, fn),
		sendTo: async () => ({}),
		sendRcon: async () => "",
		path: (...parts) => db.file(parts.join("_")),
	};
	const noop = () => {};
	const logger = { info: noop, warn: noop, error: noop, verbose: noop };
	const plugin = new InstancePlugin(instance, logger);
	plugin.validateInstanceConfiguration = noop;
	await plugin.init();

	const uploadHold = Promise.withResolvers();
	let statusGate = null;
	plugin.lua = {
		jobStatus: async jobs => {
			if (statusGate) await statusGate.promise;
			return { version: 1, epoch: "dest-boot", observedTick: 42, jobs: jobs.map(j => ({ ...j, state: "unavailable" })) };
		},
		importPlatformChunked: async () => uploadHold.promise,
	};

	const inFlight = handlers.get(messages.ImportPlatformRequest)({
		exportData: { _transferId: ID, _sourceInstanceId: 1, platform_name: "ship 3" },
		forceName: "player",
	});
	await new Promise(resolve => setImmediate(resolve));

	// Start JobsStatusRequest while upload is in flight, then finish the upload BEFORE lua.jobStatus resolves (TOCTOU test).
	statusGate = Promise.withResolvers();
	const racingStatus = handlers.get(messages.JobsStatusRequest)({ jobs: [{ operationId: ID }] });
	uploadHold.resolve({ jobId: "import_1", epoch: "dest-boot", attemptId: "att_1" });
	await inFlight;
	statusGate.resolve();
	const during = await racingStatus;
	assert.equal(during.jobs[0].state, "unavailable");
	assert.equal(during.jobs[0].phase, "upload receiving", "inFlightBefore snapshot must prevent TOCTOU race");

	statusGate = null;
	const after = await handlers.get(messages.JobsStatusRequest)({ jobs: [{ operationId: ID }] });
	assert.equal(after.jobs[0].phase, undefined);
});
