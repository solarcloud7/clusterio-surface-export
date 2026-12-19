"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const moduleRoot = path.join(__dirname, "..", "module");
const { InstancePlugin } = require(path.join(distNode, "instance.js"));
const { TransferOrchestrator } = require(path.join(distNode, "lib", "transfer-orchestrator.js"));

function makeInstanceHarness() {
	const calls = { sent: [], luaAccesses: 0, platformStateChanged: [] };
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.instance = {
		id: 22,
		sendTo: async (_dst, msg) => {
			if (msg.constructor.name !== "OperationTimingEvent") calls.sent.push(msg.toJSON ? msg.toJSON() : msg);
			return { success: true };
		},
	};
	plugin.logger = { info() {}, warn() {}, error() {}, verbose() {} };
	plugin.lua = new Proxy({}, {
		get(_target, prop) {
			calls.luaAccesses++;
			throw new Error(`Lua helper ${String(prop)} must not run for transfer verdicts`);
		},
	});
	plugin.handlePlatformStateChanged = async (payload) => {
		calls.platformStateChanged.push(payload);
	};
	return { plugin, calls };
}

test("instance forwards Lua single verdict payload without name-keyed refetch or re-derivation", async () => {
	const { plugin, calls } = makeInstanceHarness();
	const validation = {
		itemCountMatch: true,
		fluidCountMatch: false,
		failedStage: "fluids",
		mismatchDetails: "Fluid mismatches: water: fluid completely lost",
	};

	await plugin.handleImportCompleteValidation({
		platform_name: "Renamable Display Name",
		transfer_id: "1:001_composite",
		source_instance_id: 1,
		success: false,
		validation,
		metrics: { fluids_restored: 4, phase_spans: [{ name: "fluids", duration_ms: 10 }] },
	});

	assert.equal(calls.luaAccesses, 0, "transfer verdict must come from the event payload, not a Lua refetch");
	assert.equal(calls.sent.length, 1, "one TransferValidationEvent must be emitted");
	assert.equal(calls.sent[0].transferId, "1:001_composite");
	assert.equal(calls.sent[0].success, false, "payload success is the authoritative single verdict");
	assert.deepEqual(calls.sent[0].validation, validation);
	assert.equal(calls.sent[0].metrics.fluids_restored, 4);
	assert.deepEqual(calls.sent[0].metrics.phase_spans, [{ name: "fluids", duration_ms: 10 }]);
});

test("instance fails closed on success-only transfer payload without validation", async () => {
	const { plugin, calls } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "Malformed Success Only",
		transfer_id: "1:001_success_only",
		source_instance_id: 1,
		success: true,
		metrics: { fluids_restored: 4 },
	});

	assert.equal(calls.luaAccesses, 0, "transfer verdict must not fall back to a Lua refetch");
	assert.equal(calls.sent.length, 1, "one fail-closed TransferValidationEvent must be emitted");
	assert.equal(calls.sent[0].success, false, "missing validation payload must fail closed even when data.success is true");
	assert.equal(calls.sent[0].validation.itemCountMatch, false);
	assert.equal(calls.sent[0].validation.fluidCountMatch, false);
	assert.match(calls.sent[0].validation.mismatchDetails, /Validation payload not retrieved/);
});

test("instance fails closed when Lua omits the boolean success verdict", async () => {
	const { plugin, calls } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "Missing Boolean Verdict",
		transfer_id: "1:001_missing_boolean",
		source_instance_id: 1,
		validation: { itemCountMatch: true, fluidCountMatch: true },
	});

	assert.equal(calls.sent.length, 1);
	assert.equal(calls.sent[0].success, false, "missing data.success must fail closed despite matching counts");
});

function makeTransferHarness() {
	const noop = () => {};
	const activeTransfers = new Map();
	const transfer = {
		transferId: "1:001_composite",
		operationType: "transfer",
		exportId: "1:001_composite",
		sourceExportId: "001_composite",
		artifactSizeBytes: 1,
		platformName: "test-platform",
		platformIndex: 3,
		forceName: "player",
		sourceInstanceId: 1,
		sourceInstanceName: "source",
		targetInstanceId: 2,
		targetInstanceName: "dest",
		startedAt: Date.now(),
		status: "awaiting_validation",
		validationTimeout: null,
	};
	activeTransfers.set(transfer.transferId, transfer);
	const plugin = {
		gatewayConfig: { transferRefusal: () => null },
		logger: { error() {}, warn() {}, info() {}, verbose() {} },
		activeTransfers,
		recordTransferStarted: async () => { calls.startRows = (calls.startRows || 0) + 1; },
		retireQueueAuditRow: async (queueId, canonicalId) => { calls.retired = [...(calls.retired || []), [queueId, canonicalId]]; },
		txLogger: {
			...require("./timing-harness.cjs").makeTimingHarness(),
			logTransactionEvent: noop,
			archiveRecycledTransferId() {},
			startPhase: noop,
			endPhase: () => 0,
			persistTransactionLog: async () => {},
			buildPhaseSummary: () => ({}),
		},
		subscriptions: { emitTransferUpdate: noop, queueTreeBroadcast: noop },
		removePendingTransfer: noop,
		controller: { sendTo: async () => ({ success: true }) },
	};
	const orch = new TransferOrchestrator(plugin, require(path.join(distNode, "messages.js")));
	orch.tryUnlockSource = async () => null;
  orch.broadcastTransferAbort = async () => {};
	orch.pruneOldTransfers = noop;
	return { orch, transfer };
}

test("orchestrator preserves failedStage from the single verdict on failed transfers", async () => {
	const { orch, transfer } = makeTransferHarness();

	await orch.handleTransferValidation({
		transferId: transfer.transferId,
		success: false,
		platformName: transfer.platformName,
		sourceInstanceId: transfer.sourceInstanceId,
		validation: {
			itemCountMatch: true,
			fluidCountMatch: false,
			failedStage: "fluids",
			mismatchDetails: "Fluid gate failed",
		},
	});

	assert.equal(transfer.status, "failed");
	assert.equal(transfer.failedStage, "fluids");
	assert.equal(transfer.validationResult.failedStage, "fluids");
});

test("single gate is exact for items and by-name fluids", () => {
	const transferValidation = fs.readFileSync(path.join(moduleRoot, "validators", "transfer-validation.lua"), "utf8");
	assert.match(transferValidation, /function\s+aggregate_fluid_counts_by_name\s*\(/,
		"fluid parity must aggregate temperatures by fluid name");
	assert.match(transferValidation, /EXACT_EPSILON\s*=\s*1e-6/,
		"the only fluid comparison nuance is serializer-scale floating representation");
	assert.doesNotMatch(transferValidation, /STRICT_ABS|STRICT_PCT|FLUID_GAIN_TOLERANCE|FLUID_LOSS_TOLERANCE/,
		"destructive transfer parity must contain no band, floor, or percentage tolerance");
	assert.match(transferValidation, /CargoCounter\.count_fluids\s*\(\s*surface\s*,\s*options\.segment_temps\s*\)/,
		"the exact census must receive injection segment temperatures (2.1 registry: no ownership-exclusion arg)");
});
