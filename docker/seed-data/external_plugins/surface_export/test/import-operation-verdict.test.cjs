"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { InstancePlugin } = require(path.join(distNode, "instance.js"));
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));
const { createOperationRecord } = require(path.join(distNode, "lib", "operation-record.js"));
const { TransactionLogger } = require(path.join(distNode, "lib", "transaction-logger.js"));
const messages = require(path.join(distNode, "messages.js"));

test("an instance with script commands turned off is refused; the removed export cache limit is not read", () => {
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.cfg = () => { throw new Error("no plugin setting is read to validate an instance"); };
	plugin.instance = { config: { get: () => false } };
	assert.throws(() => plugin.validateInstanceConfiguration(), /enable_script_commands/);
	plugin.instance = { config: { get: () => true } };
	assert.doesNotThrow(() => plugin.validateInstanceConfiguration());
});

const GATE_VERDICT = Object.freeze({
	success: false,
	itemCountMatch: false,
	fluidCountMatch: true,
	failedStage: "items",
	entityCount: 12,
	mismatchDetails: "Item mismatches: copper-plate: loss - expected 5000, got 0",
	expectedItemCounts: { "copper-plate": 5000, "iron-plate": 81 },
	actualItemCounts: { "iron-plate": 81 },
	expectedFluidCounts: {},
	actualFluidCounts: {},
	entityTypeBreakdown: { container: 1, inserter: 1, "transport-belt": 1 },
	itemTypesExpected: 2,
	itemTypesActual: 1,
	fluidTypesExpected: 0,
	fluidTypesActual: 0,
	totalExpectedItems: 5081,
	totalActualItems: 81,
	totalExpectedFluids: 0,
	totalActualFluids: 0,
	itemLossByType: { "copper-plate": { expected: 5000, actual: 0, loss: 5000 } },
	totalItemLoss: 5000,
});

const PASSING_VERDICT = Object.freeze({
	success: true,
	itemCountMatch: true,
	fluidCountMatch: true,
	entityCount: 12,
	expectedItemCounts: { "iron-plate": 81 },
	actualItemCounts: { "iron-plate": 81 },
	expectedFluidCounts: {},
	actualFluidCounts: {},
	itemTypesExpected: 1,
	itemTypesActual: 1,
	totalExpectedItems: 81,
	totalActualItems: 81,
	totalItemLoss: 0,
});

function makeSummaryHarness() {
	const logger = new TransactionLogger({
		platformTree: { resolvePlatformUid: async (_id, index, _force, uid) => uid || `fixture:${index}`, resolveInstanceName: (id) => `instance-${id}` },
		transactionLogs: new Map(),
		platformStorage: new Map(),
	});
	return logger;
}

function makeInstanceHarness() {
	const sent = [];
	const errors = [];
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.instance = {
		id: 22,
		sendTo: async (_dst, message) => {
			if (message.constructor.name !== "OperationTimingEvent") sent.push(message.toJSON ? message.toJSON() : message);
			return { success: true };
		},
	};
	plugin.logger = { info() {}, warn() {}, error: (message) => errors.push(message), verbose() {} };
	plugin.lua = new Proxy({}, {
		get(_target, prop) {
			throw new Error(`Lua helper ${String(prop)} must not run for an import completion`);
		},
	});
	plugin.handlePlatformStateChanged = async () => {};
	return { plugin, sent, errors };
}

function makeControllerHarness() {
	const logged = [];
	const operation = createOperationRecord("import", {
		operationId: "import:upload-1",
		platformName: "uploaded platform",
		sourceInstanceId: -1,
		sourceInstanceName: "Uploaded JSON",
		targetInstanceId: 2,
	});
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.activeTransfers = new Map([[operation.transferId, operation]]);
	plugin.logger = { info() {}, warn() {}, error() {}, verbose() {} };
	plugin.txLogger = {
		...require("./timing-harness.cjs").makeTimingHarness(),
		logTransactionEvent: (transferId, eventType, message, data) =>
			logged.push({ transferId, eventType, message, data }),
		persistTransactionLog: async () => {},
	};
	plugin.subscriptions = { emitTransferUpdate() {}, queueTreeBroadcast() {} };
	plugin.platformTree = { resolvePlatformUid: async (_id, index, _force, uid) => uid || `fixture:${index}`, resolveInstanceName: (id) => `instance-${id}`,
		requestInstancePlatforms: async () => ({ platforms: [], autoPause: false, tickPaused: false, error: null }) };
	plugin.orchestrator = { pruneOldTransfers() {} };
	plugin.isInstanceOnline = () => true;
	return { plugin, operation, logged };
}

test("standalone export preserves uncertain admission but rejects confirmed routing failures", async () => {
	for (const reply of [{success: false, admissionUncertain: true, error: "no RCON reply"},
		new Error("socket failed after buffering"), new (require("@clusterio/lib").UnavailableError)("Instance is not running.")]) {
		const {plugin, operation} = makeControllerHarness();
		operation.operationType = "export"; operation.status = "in_progress";
		plugin.requireRecoveryReady = () => {};
		plugin.createOperationRecord = async () => operation;
		plugin.controller = {instances: new Map([[1, {id: 1}]]), sendTo: async () => {
			if (reply instanceof Error) throw reply; return reply;
		}};
		let observed = false;
		plugin.orchestrator.observeUnconfirmedExport = async () => {observed = true;};
		const result = await plugin.handleExportPlatformForDownloadRequestMeasured({sourceInstanceId: 1, sourcePlatformIndex: 3});
		const rejected = reply instanceof require("@clusterio/lib").UnavailableError;
		assert.equal(operation.status, rejected ? "failed" : "in_progress");
		assert.equal(observed, !rejected);
		if (!rejected) assert.equal(result.operationId, operation.transferId);
	}
});

test("unassigned, stopped, disconnected and removed destinations cannot acknowledge an unsent import", async () => {
	for (const state of ["unassigned", "stopped", "disconnected", "removed"]) {
		const {plugin, operation} = makeControllerHarness();
		plugin.recoveryReservations = new Map();
		plugin.platformTree.resolveTargetInstance = () => ({id: 2, instance: {}});
		plugin.createOperationRecord = async () => operation;
		delete plugin.isInstanceOnline; // Exercise the actual controller guard, including a valid host 0.
		let sends = 0;
		plugin.controller = {
			instances: new Map(state === "removed" ? [] : [[2, {status: state === "stopped" ? "stopped" : "running",
				config: {get: () => state === "unassigned" ? null : 0}}]]),
			hosts: new Map([[0, {connected: state !== "disconnected"}]]),
			sendTo: async () => { sends++; throw new Error("dispatch must not run"); },
		};
		const response = await plugin.handleImportUploadedExportRequestMeasured({targetInstanceId: 2,
			exportData: {platform: {force: "player"}, entities: []}});
		assert.equal(response.success, false, state);
		assert.equal(sends, 0, state);
		assert.equal(operation.status, "failed", state);
		assert.equal(operation.jobObservation, undefined, state);
	}
});

test("a definite controller dispatch rejection cannot acknowledge an import", async () => {
	const {plugin,operation}=makeControllerHarness();
	plugin.recoveryReservations=new Map();
	plugin.platformTree.resolveTargetInstance=()=>({id:2,instance:{}});
	plugin.createOperationRecord=async()=>operation;
	plugin.controller={sendTo:async()=>{throw new (require("@clusterio/lib").UnavailableError)("Host containing instance is not connected");}};
	const response=await plugin.handleImportUploadedExportRequestMeasured({targetInstanceId:2,
		exportData:{platform:{force:"player"},entities:[]}});
	assert.equal(response.success,false);
	assert.equal(operation.status,"failed");
	assert.equal(operation.jobObservation,undefined);
});

test("synchronous pre-dispatch failures terminate without waiting for an absent Lua job", async () => {
	for (const [message, kind] of [["Instance is not assigned to a host", "ConflictError"], ["Instance with ID 2 does not exist", "NotFoundError"], ["Instance is not running.", "UnavailableError"]]) {
		const {plugin, operation} = makeControllerHarness();
		plugin.recoveryReservations = new Map();
		plugin.platformTree.resolveTargetInstance = () => ({id: 2, instance: {}});
		plugin.createOperationRecord = async () => operation;
		plugin.controller = {sendTo() {throw new (require("@clusterio/lib")[kind])(message);}};
		const response = await plugin.handleImportUploadedExportRequestMeasured({targetInstanceId: 2,
			exportData: {platform: {force: "player"}, entities: []}});
		assert.equal(response.success, false, message);
		assert.equal(operation.status, "failed", message);
		assert.equal(operation.jobObservation, undefined, message);
	}
});

test("concurrent recovered import completions create and settle one operation", async () => {
	const {plugin,operation,logged}=makeControllerHarness();
	plugin.activeTransfers.clear();
	let creations=0, release;
	const blocked=new Promise(resolve=>{release=resolve;});
	plugin.createOperationRecord=async()=>{creations++; await blocked; plugin.activeTransfers.set(operation.transferId,operation);return operation;};
	const event=new messages.ImportOperationCompleteEvent({operationId:operation.transferId,instanceId:2,
		platformName:"fixture",success:true,validation:PASSING_VERDICT});
	const first=plugin.handleImportOperationCompleteEvent(event);
	const second=plugin.handleImportOperationCompleteEvent(event);
	await Promise.resolve();release();
	await Promise.all([first,second]);
	assert.equal(creations,1);
	assert.equal(logged.filter(e=>e.eventType==="import_completed").length,1);
});

test("a lost standalone import reply stays pending; duplicate verdicts keep the first completion", async () => {
	const {plugin,operation,logged}=makeControllerHarness();
	plugin.recoveryReservations=new Map();
	plugin.platformTree.resolveTargetInstance=()=>({id:2,instance:{}});
	plugin.createOperationRecord=async()=>operation;
	let sends=0;
	plugin.controller={sendTo:async()=>{sends++;throw Object.assign(Error("Session closed"),{code:"SessionLost"});}};
	const response=await plugin.handleImportUploadedExportRequestMeasured({targetInstanceId:2,exportData:{platform_name:"fixture",platform:{force:"player"},entities:[]}});
	assert.equal(response.success,true);
	assert.equal(operation.status,"awaiting_completion");
	assert.equal(operation.completedAt??null,null);
	assert.equal(operation.jobObservation.message,"Status unavailable");
	const event=new messages.ImportOperationCompleteEvent({operationId:operation.transferId,instanceId:2,
		platformName:"fixture",success:true,validation:PASSING_VERDICT});
	await plugin.handleImportOperationCompleteEvent(event);
	const completed=operation.completedAt;
	await plugin.handleImportOperationCompleteEvent(event);
	assert.equal(operation.completedAt,completed);
	assert.equal(logged.filter(e=>e.eventType==="import_completed").length,1);
	assert.equal(sends,1);
});

test("restoration uses the retained artifact, creates new authority, and never mutates the old export", async () => {
	const { plugin, logged } = makeControllerHarness();
	const original = {platform_name: "fixture", platform: {force: "player"}, entities: [], _transferId: "1:old", _sourceInstanceId: 1, _operationId: "old"};
	plugin.recoveryReservations = new Map();
	plugin.platformStorage = new Map([["1:old", {exportData: original}]]);
	plugin.platformTree.resolveTargetInstance = () => ({id: 2, instance: {}});
	let sent;
	plugin.controller = {sendTo: async (_target, request) => {sent = request; return {success: true};}};
	plugin.createOperationRecord = async (kind, options) => createOperationRecord(kind, options);
	const request = {targetInstanceId: 2, restoreExportId: "1:old", restoreRequestId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", exportData: {malicious: true}};
	const result = await plugin.handleImportUploadedExportRequestMeasured(request);
	assert.equal(result.success, true);
	assert.equal(sent.exportData._operationId, `restore:${request.restoreRequestId}`);
	assert.equal(sent.exportData._sourceInstanceId, undefined);
	assert.equal(sent.exportData._transferId, undefined);
	assert.equal(sent.exportData._standaloneImport, true);
	assert.equal(sent.exportData._restoreSnapshot, true);
	assert.equal(original._transferId, "1:old");assert.equal(original._sourceInstanceId, 1);
	assert.ok(logged.some(e => e.data.restoredFromExportId === "1:old"));
	plugin.platformStorage.clear();sent = undefined;
	assert.equal((await plugin.handleImportUploadedExportRequestMeasured(request)).success, false);
	assert.equal(sent, undefined, "expired snapshot still sent an import");
});

test("an import completion arriving before its request reply stays terminal", async () => {
	for (const succeeds of [true,false]) for (const lostReply of [true,false]) {
		const {plugin,operation} = makeControllerHarness();
		plugin.recoveryReservations = new Map();
		plugin.platformTree.resolveTargetInstance = () => ({id:2,instance:{}});
		plugin.createOperationRecord = async () => operation;
		plugin.controller = {sendTo: async () => {
			await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
				operationId:operation.transferId,instanceId:2,platformName:"fixture",success:succeeds,
				error:succeeds?null:"rejected",validation:succeeds?PASSING_VERDICT:GATE_VERDICT}));
			if (lostReply) throw Error("delayed request disconnect");
			return {success:true};
		}};
		const reply = await plugin.handleImportUploadedExportRequestMeasured({targetInstanceId:2,
			exportData:{platform:{force:"player"},entities:[]}});
		assert.equal(operation.status,succeeds?"completed":"failed");
		assert.equal(reply.success,succeeds);
	}
});

test("duplicate snapshot requests share one admission and retained identity prevents replay after restart", async () => {
	const {plugin} = makeControllerHarness();
	plugin.snapshotRequests = new Map();plugin.auditIndex = new Map();plugin.persistedTransactionLogs = [];
	let complete, calls = 0;
	plugin.observeUploadedImport = async () => {calls++; return new Promise(resolve => {complete = resolve;});};
	const request = {targetInstanceId: 2, restoreExportId: "1:old", restoreRequestId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", exportData: {}};
	const first = plugin.handleImportUploadedExportRequest(request), second = plugin.handleImportUploadedExportRequest(request);
	assert.equal(calls, 1);complete({success: true});assert.deepEqual(await first, await second);
	plugin.auditIndex.set(`restore:${request.restoreRequestId}`, {targetInstanceId: 2, exportId: "1:old", status: "completed"});
	assert.equal((await plugin.handleImportUploadedExportRequest(request)).success, true);assert.equal(calls, 1);
	assert.equal((await plugin.handleImportUploadedExportRequest({...request, targetInstanceId: 3})).success, false);
});

test("destination hold failures retain their emitted stage in standalone operation details", async () => {
	const {plugin, operation} = makeControllerHarness();
	await plugin.handleImportOperationCompleteEvent({operationId: operation.transferId,
		instanceId: 2, success: false, failedStage: "destination_hold", error: "hold refused"});
	assert.equal(operation.failedStage, "destination_hold");
});

test("an ABSENT success key is a successful upload, not a failure", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		entity_count: 12,
		duration_ticks: 300,
	});

	assert.equal(sent.length, 1, "one ImportOperationCompleteEvent must be emitted");
	assert.equal(sent[0].success, true,
		"import-completion.lua emits `validation_result and validation_result.success == true`, and "
		+ "validation_result is nil for a successful non-transfer upload — the key is absent, not false");
	assert.equal(sent[0].error, null);
	assert.equal(sent[0].failedStage, null);
});

test("an explicit success=false is forwarded with the stage and reason the destination reported", async () => {
	const { plugin, sent, errors } = makeInstanceHarness();
	const reported = "belt side-restore reported 1 structural anomalies on a non-transfer import";

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		failed_stage: "belts",
		error: reported,
	});

	assert.equal(sent.length, 1);
	assert.equal(sent[0].success, false);
	assert.equal(sent[0].failedStage, "belts");
	assert.match(sent[0].error, /belts/);
	assert.ok(sent[0].error.includes(reported), "the destination's own reason must survive to the controller");
	assert.equal(errors.length, 1, "a refused import must be visible in the instance log too");
});

test("a failed discard is forwarded, so the operator learns a leftover platform exists", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		failed_stage: "items",
		error: "Item mismatches: copper-plate: loss - expected 5000, got 0",
		cleanup_failed: true,
		cleanup_error: "GameUtils.delete_platform failed: returned false",
	});

	assert.equal(sent[0].success, false);
	assert.equal(sent[0].cleanupFailed, true);
	assert.match(sent[0].error, /leftover platform remains/);
	assert.ok(sent[0].error.includes("GameUtils.delete_platform failed: returned false"),
		"the discard failure's own reason must survive, not just the flag");
});

test("a deliberately preserved destination is stated, and is not a failed discard", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		failed_stage: "items",
		error: "Item mismatches",
		destination_preserved: true,
	});

	assert.equal(sent[0].cleanupFailed, false);
	assert.equal(sent[0].destinationPreserved, true);
	assert.match(sent[0].error, /PRESERVED/);
});

test("success=false with no reason still fails, with a stated default", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
	});

	assert.equal(sent[0].success, false);
	assert.equal(sent[0].failedStage, null);
	assert.ok(typeof sent[0].error === "string" && sent[0].error.length > 0,
		"a failure with no reason must still carry an error string");
});

test("an explicit success=true stays successful", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: true,
	});

	assert.equal(sent[0].success, true);
	assert.equal(sent[0].error, null);
});

test("the controller marks the operation failed and keeps the stage the metric labels", async () => {
	const { plugin, operation, logged } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: false,
		error: "Import failed at belts: belt side-restore reported 1 structural anomalies",
		failedStage: "belts",
	}));

	assert.equal(operation.status, "failed");
	assert.match(operation.error, /belts/);
	assert.equal(operation.failedStage, "belts");
	assert.ok(logged.some(entry => entry.eventType === "import_failed"));
});

test("a failed discard promotes the row past plain failed, so retries and metrics see it", async () => {
	const { plugin, operation } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: false,
		error: "Import failed at items: …; destination discard FAILED — a leftover platform remains",
		failedStage: "items",
		cleanupFailed: true,
	}));

	assert.equal(operation.status, "cleanup_failed",
		"lib/metrics.ts maps cleanup_failed to its own result label, and the retry guards read the status");
	assert.equal(operation.failedStage, "items");
});

test("an unrecognised stage never reaches the operation record", async () => {
	const { plugin, operation } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: false,
		error: "Import failed at hub: something else",
		failedStage: "hub",
	}));

	assert.equal(operation.status, "failed");
	assert.ok(!operation.failedStage,
		"surface_export_operations_total's failure_stage label is a closed set — an unknown stage stays off "
		+ "the record instead of becoming a new label value");
});

test("a successful completion event still completes the operation", async () => {
	const { plugin, operation, logged } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: true,
	}));

	assert.equal(operation.status, "completed");
	assert.equal(operation.error, null);
	assert.ok(logged.some(entry => entry.eventType === "import_completed"));
});

test("the destination's real verdict rides the event, value for value", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		failed_stage: "items",
		error: GATE_VERDICT.mismatchDetails,
		validation: GATE_VERDICT,
	});

	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].validation, GATE_VERDICT,
		"the round-trip harness proves the field AGREES with the schema; only a value pin proves the "
		+ "expected/actual counts the drawer tabulates are the destination's own numbers");
	assert.equal(sent[0].validation.expectedItemCounts["copper-plate"], 5000);
	assert.equal(sent[0].validation.actualItemCounts["copper-plate"], undefined);
});

test("a verdict survives the wire encoding, not just the constructor", () => {
	const event = new messages.ImportOperationCompleteEvent({
		operationId: "import:upload-1",
		platformName: "uploaded platform",
		instanceId: 2,
		success: false,
		validation: GATE_VERDICT,
	});

	const overWire = messages.ImportOperationCompleteEvent.fromJSON(JSON.parse(JSON.stringify(event.toJSON())));

	assert.deepEqual(overWire.validation, GATE_VERDICT,
		"instance and controller are separate processes — the verdict has to survive JSON, not just a "
		+ "constructor call in one heap");
	assert.ok(!messages.ImportOperationCompleteEvent.jsonSchema.required.includes("validation"),
		"an old instance sends no validation key; making it required would reject every event it emits");
});

test("no verdict on the wire is no verdict on the event", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		entity_count: 12,
	});

	assert.equal(sent[0].validation, null,
		"a plain upload runs no exact gate — import-completion.lua attaches validation only under "
		+ "job.transfer_id, and a synthesized stand-in would render comparison tables that claim the "
		+ "destination was checked");
});

test("a verdict that is not an object is refused rather than forwarded", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		error: "Import failed",
		validation: [],
	});

	assert.equal(sent[0].validation, null,
		"an empty Lua table serialises to [], not {} — and an array does not satisfy the field's "
		+ "type: [object, null], so the controller's ajv check would reject the WHOLE completion "
		+ "event, not merely mis-render a table: the row would hang at awaiting_completion");
});

test("a verdict that is a string is refused rather than forwarded", async () => {
	const { plugin, sent } = makeInstanceHarness();

	await plugin.handleImportCompleteValidation({
		platform_name: "uploaded platform",
		operation_id: "import:upload-1",
		success: false,
		failed_stage: "items",
		error: "Import failed",
		validation: "items",
	});

	assert.equal(sent[0].validation, null,
		"a bare string passes a truthiness check but fails the field's type: [object, null] at the "
		+ "controller, dropping the whole completion event — the typeof guard, not the truthiness, "
		+ "is what prevents that");
});

test("the real verdict lands on the operation record the drawer reads", async () => {
	const { plugin, operation } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: false,
		error: `Import failed at items: ${GATE_VERDICT.mismatchDetails}`,
		failedStage: "items",
		validation: GATE_VERDICT,
	}));

	assert.deepEqual(operation.validationResult, GATE_VERDICT);

	const summary = makeSummaryHarness().buildDetailedTransferSummary(operation.transferId, operation);
	assert.deepEqual(summary.validation, GATE_VERDICT,
		"web/utils.ts buildDetailedLogSummary reads summary.validation, and TransactionLogsTab renders "
		+ "'Failure stage:' and the comparison tables from it");
	assert.equal(summary.validation.failedStage, "items");
	assert.deepEqual(summary.sourceVerification.itemCounts, GATE_VERDICT.expectedItemCounts,
		"the expected-counts column falls back to sourceVerification, which is derived from the verdict");
});

test("a PASSING verdict reaches the record too, and still completes the operation", async () => {
	const { plugin, operation } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: true,
		validation: PASSING_VERDICT,
	}));

	assert.equal(operation.status, "completed");
	assert.deepEqual(operation.validationResult, PASSING_VERDICT,
		"import-completion.lua attaches the verdict under job.transfer_id regardless of success, so a "
		+ "transfer-shaped upload that PASSES its gate carries one too — consuming it only on the "
		+ "failure path would leave the drawer empty for every successful gated upload");

	const summary = makeSummaryHarness().buildDetailedTransferSummary(operation.transferId, operation);
	assert.equal(summary.validation.itemCountMatch, true);
});

test("an operation with no verdict is given none", async () => {
	const { plugin, operation } = makeControllerHarness();

	await plugin.handleImportOperationCompleteEvent(new messages.ImportOperationCompleteEvent({
		operationId: operation.transferId,
		platformName: "uploaded platform",
		instanceId: 2,
		success: true,
	}));

	assert.ok(!operation.validationResult,
		"a plain upload has no gate; an empty verdict object would render empty comparison tables that "
		+ "read as 'checked and found nothing'");

	const summary = makeSummaryHarness().buildDetailedTransferSummary(operation.transferId, operation);
	assert.equal(summary.validation, null,
		"TransactionLogsTab gates on Boolean(validation) to show 'No validation data available yet'");
	assert.equal(summary.sourceVerification, null);
});

test("auto-pause admission requires a confirmed false value and a successful status request", async () => {
	const { plugin } = makeControllerHarness();
	for (const [reply, expected] of [
		[{ autoPause: true, tickPaused: false }, /has auto-pause on/],
		[{ autoPause: false, tickPaused: false }, null],
		[{ autoPause: null, tickPaused: false }, /unavailable auto-pause status/],
		[{}, /unavailable auto-pause status/],
		[{ error: "RCON unavailable", autoPause: false, tickPaused: false }, /Status request failed: RCON unavailable/],
		[{ autoPause: false, tickPaused: true }, /has its game paused \(game\.tick_paused\).*game\.tick_paused = false/],
		[{ autoPause: true, tickPaused: true }, /has auto-pause on/],
		[{ autoPause: false, tickPaused: null }, /did not report whether its game is paused/],
		[{ autoPause: false }, /did not report whether its game is paused/],
	]) {
		plugin.platformTree.requestInstancePlatforms = async () => ({ platforms: [], error: null, ...reply });
		const refusal = await plugin.autoPauseRefusal(2, "destination");
		if (expected) assert.match(refusal, expected, JSON.stringify(reply));
		else assert.equal(refusal, null);
	}
});

test("standalone export and import refuse an auto-paused or frozen instance before any record or dispatch", async () => {
	for (const kind of ["export", "import"]) for (const state of [true, null, undefined, "error", "frozen"]) {
		const { plugin } = makeControllerHarness();
		plugin.recoveryReservations = new Map();
		plugin.requireRecoveryReady = () => {};
		plugin.platformTree.requestInstancePlatforms = async () => ({ platforms: [], autoPause: state === "error" || state === "frozen" ? false : state,
			tickPaused: state === "frozen", error: state === "error" ? "RCON unavailable" : null });
		plugin.platformTree.resolveTargetInstance = () => ({ id: 2, instance: {} });
		let records = 0, sends = 0;
		plugin.createOperationRecord = async () => { records++; throw new Error("no operation may be recorded"); };
		plugin.controller = { instances: new Map([[1, { id: 1 }]]), sendTo: async () => { sends++; throw new Error("no dispatch"); } };
		const result = kind === "export"
			? await plugin.handleExportPlatformForDownloadRequestMeasured({ sourceInstanceId: 1, sourcePlatformIndex: 3 })
			: await plugin.handleImportUploadedExportRequestMeasured({ targetInstanceId: 2, exportData: { platform: { force: "player" }, entities: [] } });
		assert.equal(result.success, false, kind);
		assert.match(result.error, state === true ? /has auto-pause on/ : state === "frozen" ? /has its game paused/ : /unavailable auto-pause status/);
		assert.match(result.error, kind === "export" ? /Nothing was locked or exported/ : /No platform was imported/);
		assert.equal(records, 0, kind);
		assert.equal(sends, 0, kind);
	}
});

test("a starting instance is offline until its save recovery finishes", async () => {
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.recoveryReservations = new Map();
	plugin.startingInstances = new Set();
	plugin.lineageRegistry = {};
	plugin.orchestrator = { requestQueue: {} };
	plugin.pendingTransfers = new Map();
	plugin.activeTransfers = new Map();
	plugin.clusterPauseHoldsChanged = () => {};
	plugin.refreshGatewaysAfterRecovery = () => {};
	const instance = { status: "running", config: { get: key => key === "surface_export.load_plugin" ? true : key === "surface_export.platform_source_of_truth" ? "plugin_history" : 0 } };
	plugin.controller = { instances: new Map([[2, instance]]), hosts: new Map([[0, { connected: true }]]), config: instance.config };
	assert.equal(plugin.isInstanceOnline(2), true, "an instance seen running without a start stays online");
	plugin.trackStarting(2, "starting");
	plugin.trackStarting(2, "running");
	assert.equal(plugin.isInstanceOnline(2), false, "running before recovery begins");
	await plugin.handleRecoveryPolicyRequest({ instanceId: 2, epoch: "e1", action: "begin" }, { id: 2 });
	assert.equal(plugin.isInstanceOnline(2), false, "while recovery runs");
	await plugin.handleRecoveryPolicyRequest({ instanceId: 2, epoch: "e1", action: "finish", planets: ["nauvis"] }, { id: 2 });
	assert.equal(plugin.isInstanceOnline(2), true, "after recovery finishes");
	plugin.trackStarting(2, "starting");
	plugin.trackStarting(2, "stopped");
	instance.config = { get: key => key === "surface_export.load_plugin" ? false : 0 };
	plugin.trackStarting(2, "starting");
	plugin.trackStarting(2, "running");
	assert.equal(plugin.isInstanceOnline(2), true, "an instance that does not load the plugin never recovers and is not held offline");
});
