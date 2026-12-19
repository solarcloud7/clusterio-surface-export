"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const helpers = require(path.join(distNode, "helpers.js"));
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));
const { TransferOrchestrator } = require(path.join(distNode, "lib", "transfer-orchestrator.js"));
const messages = require(path.join(distNode, "messages.js"));

test("save restoration requires available recovery authority and reserves startup admission", async () => {
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.controller = { instances: new Map([[1, {}], [2, {}]]) };
	plugin.recoveryReservations = new Map();
	plugin.pendingTransfers = new Map(); plugin.activeTransfers = new Map();
	plugin.orchestrator = { requestQueue: {} };
	plugin.lineageRegistry = { loadError: null };
	let mode = "plugin_history";
	plugin.cfg = () => mode;
	const begin = epoch => plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch, action: "begin"}, {id: 1});
	await assert.rejects(plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "a", action: "begin"}), /identity mismatch/);
	assert.equal(plugin.recoveryReservations.size, 0, "an unauthenticated request reserved startup admission");
	assert.equal((await begin("a")).mode, "plugin_history");
	await assert.rejects(plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "a", action: "finish"}), /identity mismatch/);
	assert.equal(plugin.recoveryReservations.size, 1, "an unauthenticated request released startup admission");
	assert.throws(() => plugin.requireRecoveryReady(1), /reconciling/);
	mode = "save_game";
	assert.equal((await begin("a")).mode, "plugin_history", "configuration changed an active startup session");
	await assert.rejects(plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "a", action: "begin"}, {id: 2}), /identity mismatch/);
	for (const field of ["pendingTransfersLoadError", "transactionLogLoadError"]) {
		plugin[field] = "unreadable";
		await assert.rejects(begin("b"), /unavailable/); plugin[field] = null;
	}
	plugin.orchestrator.requestQueue.admissionError = "unreadable";
	await assert.rejects(begin("b"), /unavailable/);
	delete plugin.orchestrator.requestQueue.admissionError;
	plugin.lineageRegistry.loadError = "lineage registry unreadable";
	await assert.rejects(begin("b"), /unavailable/, "an unreadable lineage registry authorized startup recovery");
	plugin.lineageRegistry.loadError = null;
	plugin.pendingTransfers.set("old", {sourceInstanceId: 1, targetInstanceId: 2});
	assert.equal((await begin("b")).allowAdoption, false);
	plugin.pendingTransfers.clear();
	plugin.activeTransfers.set("old", {sourceInstanceId: 2, targetInstanceId: 1, status: "cleanup_failed"});
	assert.equal((await begin("c")).allowAdoption, false);
	plugin.activeTransfers.clear();
	assert.equal((await begin("d")).allowAdoption, true);
	let pushes = 0;
	const warnings = [];
	const forgotten = [];
	let held = false;
	plugin.logger = { warn: message => warnings.push(message), info() {}, error() {}, verbose() {} };
	plugin.subscriptions = { queueTreeBroadcast() {} };
	plugin.gatewayConfig = { pushGatewayConfigToAllSources: async () => { pushes += 1; return new Map(); },
		forgetAppliedPlanets: id => { forgotten.push(id); const had = held; held = false; return had; } };
	await assert.rejects(plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "c", action: "finish"}, {id: 1}), /session changed/);
	assert.throws(() => plugin.requireRecoveryReady(1), /reconciling/);
	assert.equal(pushes, 0, "a refused finish must not advertise the server as online");
	await plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "d", action: "finish"}, {id: 1});
	assert.doesNotThrow(() => plugin.requireRecoveryReady(1));
	assert.equal(pushes, 1, "finishing recovery re-pushes gateway config, so other servers stop seeing this one as offline");
	assert.deepEqual(forgotten, [1], "a finish without planets leaves the server unreported");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /Instance 1 finished startup without reporting its planets.*older Surface Export/);
	const recorded = [];
	let broadcasts = 0;
	plugin.subscriptions = { queueTreeBroadcast: () => { broadcasts += 1; } };
	plugin.gatewayConfig.recordAppliedPlanets = (id, planets) => {
		if (!Array.isArray(planets) || planets.length === 0) throw new Error("Instance 1 reported an invalid applied planet list");
		recorded.push([id, planets, pushes]);
		return recorded.length === 1;
	};
	assert.equal((await begin("e")).allowAdoption, true);
	await assert.rejects(plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "e", action: "finish", planets: []}, {id: 1}), /invalid applied planet list/);
	assert.throws(() => plugin.requireRecoveryReady(1), /reconciling/, "a refused planet report keeps the server reconciling");
	assert.equal(pushes, 1);
	await plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "e", action: "finish", planets: ["gleba"]}, {id: 1});
	assert.deepEqual(recorded, [[1, ["gleba"], 1]], "the applied list is recorded before the server is pushed as online");
	assert.equal(pushes, 2);
	assert.equal(broadcasts, 1, "a new applied list redraws the tree");
	assert.equal((await begin("f")).allowAdoption, true);
	await plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "f", action: "finish", planets: ["gleba"]}, {id: 1});
	assert.equal(broadcasts, 1, "an unchanged applied list does not redraw the tree");
	assert.equal((await begin("g")).allowAdoption, true);
	held = true;
	await plugin.handleRecoveryPolicyRequest({instanceId: 1, epoch: "g", action: "finish"}, {id: 1});
	assert.equal(recorded.length, 2, "a finish without planets records nothing");
	assert.deepEqual(forgotten, [1, 1], "an older host's finish forgets the list a newer build reported earlier");
	assert.equal(broadcasts, 2, "forgetting a reported list redraws the tree");
	assert.equal(warnings.length, 1, "the older-host warning is logged once per instance");
});

test("canonical transfer id helpers qualify by numeric source instance and parse by first colon", () => {
	assert.equal(helpers.makeCanonicalTransferId(1, "001_test"), "1:001_test");
	assert.deepEqual(helpers.parseCanonicalTransferId("12:001_alpha:debug"), {
		sourceInstanceId: 12,
		sourceJobId: "001_alpha:debug",
	});
	assert.equal(helpers.parseCanonicalTransferId("uploaded_123"), null);
	assert.equal(helpers.parseCanonicalTransferId("abc:001_test"), null);
});

function makeControllerHarness() {
	const calls = { persisted: 0, broadcasts: 0, warns: [] };
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.txLogger = require("./timing-harness.cjs").makeTimingHarness();
	plugin.platformStorage = new Map();
	plugin.logger = { info() {}, verbose() {}, error(msg) { throw new Error(msg); }, warn(msg) { calls.warns.push(msg); } };
	plugin.cfg = () => 100;
	plugin.persistStorage = async () => { calls.persisted++; };
	plugin.subscriptions = { queueTreeBroadcast: () => { calls.broadcasts++; } };
	return { plugin, calls };
}

test("controller stores source exports by canonical sourceInstanceId:sourceExportId key", async () => {
	const { plugin } = makeControllerHarness();

	await plugin.handlePlatformExport({
		exportId: "001_test",
		platformName: "test",
		platformIndex: 3,
		instanceId: 1,
		exportData: { platform: { force: "player" } },
		timestamp: 1000,
		exportMetrics: null,
	});
	await plugin.handlePlatformExport({
		exportId: "001_test",
		platformName: "test",
		platformIndex: 4,
		instanceId: 2,
		exportData: { platform: { force: "player" } },
		timestamp: 1001,
		exportMetrics: null,
	});

	assert.deepEqual([...plugin.platformStorage.keys()].sort(), ["1:001_test", "2:001_test"]);
	assert.equal(plugin.platformStorage.get("1:001_test").sourceExportId, "001_test");
	assert.equal(plugin.platformStorage.get("2:001_test").sourceExportId, "001_test");
	assert.equal(plugin.platformStorage.get("2:001_test").exportId, "2:001_test");
});

test("a late export push cannot replace an artifact already recovered by reading its cache", async () => {
	const {plugin, calls} = makeControllerHarness();
	const event = {exportId: "source-job", platformName: "fixture", platformIndex: 3, instanceId: 1,
		exportData: {platform: {force: "player"}}, timestamp: 1};
	await plugin.handlePlatformExport(event);
	const first = plugin.platformStorage.get("1:source-job");
	await plugin.handlePlatformExport({...event, platformIndex: 99, exportData: {different: true}, timestamp: 2});
	assert.equal(plugin.platformStorage.get("1:source-job"), first);
	assert.equal(calls.persisted, 1);
});

test("controller loadStorage migrates legacy raw source export ids without dropping unmigratable entries", async () => {
	const { plugin, calls } = makeControllerHarness();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surface-export-storage-"));
	plugin.storagePath = path.join(dir, "exports.json");
	fs.writeFileSync(plugin.storagePath, JSON.stringify([
		{ exportId: "001_test", platformName: "legacy", platformIndex: 1, instanceId: 7, exportData: {}, timestamp: 1, size: 2 },
		{ exportId: "8:002_done", sourceExportId: "002_done", platformName: "done", platformIndex: 2, instanceId: 8, exportData: {}, timestamp: 2, size: 2 },
		{ exportId: "orphan", platformName: "orphan", platformIndex: null, exportData: {}, timestamp: 3, size: 2 },
	]));

	await plugin.loadStorage();

	assert.ok(plugin.platformStorage.has("7:001_test"));
	assert.equal(plugin.platformStorage.get("7:001_test").sourceExportId, "001_test");
	assert.ok(plugin.platformStorage.has("8:002_done"));
	assert.ok(plugin.platformStorage.has("orphan"));
	assert.match(calls.warns.join("\n"), /Cannot canonicalize stored export/);
});

function makeTransferHarness() {
	const { LineageRegistry, withLineage, presenceOf } = require("./lineage-harness.cjs");
	const calls = { imports: [], sourceDeletes: [], storageDeletes: [] };
	const activeTransfers = new Map();
	const stored = {
		exportId: "1:001_test",
		sourceExportId: "001_test",
		exportData: withLineage({ platform: { force: "player" } }),
		exportMetrics: null,
		platformName: "test-platform",
		platformIndex: 3,
		instanceId: 1,
		size: 123,
	};
	const plugin = {
		gatewayConfig: { transferRefusal: () => null },
		logger: { error() {}, warn() {}, info() {}, verbose() {} },
		persistPendingTransfer: () => {},
		persistPendingTransfers: async () => {},
		removePendingTransfer: () => {},
		isInstanceOnline: () => true, autoPauseRefusal: async () => null,
		persistStorage: async () => {},
		lineageRegistry: new LineageRegistry(),
		lineagePresence: presenceOf(),
		platformStorage: {
			get: (id) => id === "1:001_test" ? stored : null,
			delete: (id) => { calls.storageDeletes.push(id); },
		},
		platformTree: {
			resolveInstanceName: (id) => "instance-" + id,
			resolveTargetInstance: (id) => ({ id }),
		},
		activeTransfers,
		recordTransferStarted: async () => { calls.startRows = (calls.startRows || 0) + 1; },
		retireQueueAuditRow: async (queueId, canonicalId) => { calls.retired = [...(calls.retired || []), [queueId, canonicalId]]; },
		txLogger: {
			...require("./timing-harness.cjs").makeTimingHarness(),
			logTransactionEvent() {},
			archiveRecycledTransferId() {},
			startPhase() {},
			endPhase: () => 0,
			persistTransactionLog: async () => {},
			buildPhaseSummary: () => ({}),
		},
		subscriptions: { emitTransferUpdate() {}, queueTreeBroadcast() {} },
		controller: {
			sendTo: async (_dst, msg) => {
				if (msg && msg.constructor && msg.constructor.name === "ImportPlatformRequest") {
					calls.imports.push(msg.toJSON());
					return { success: true };
				}
				if (msg && msg.constructor && msg.constructor.name === "DeleteSourcePlatformRequest") {
					calls.sourceDeletes.push(msg.toJSON());
					return { success: true };
				}
				return { success: true };
			},
		},
	};
	const { mirrorHold } = require("./lineage-harness.cjs");
	const send = plugin.controller.sendTo;
	plugin.controller.sendTo = (dst, msg) => mirrorHold(activeTransfers, msg, send(dst, msg));
	return { orch: new TransferOrchestrator(plugin, messages), activeTransfers, calls };
}

test("TransferPlatformRequest serializes canonical export id and raw source id", () => {
	const request = new messages.TransferPlatformRequest({
		exportId: "1:001_test",
		targetInstanceId: 2,
		sourceInstanceId: 1,
		sourceExportId: "001_test",
	});
	assert.deepEqual(request.toJSON(), {
		exportId: "1:001_test",
		targetInstanceId: 2,
		sourceInstanceId: 1,
		sourceExportId: "001_test",
	});
});

test("handleTransferPlatformRequest re-derives canonical id from source parts when request exportId is raw", async () => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const result = await orch.handleTransferPlatformRequest({
		exportId: "001_test",
		targetInstanceId: 2,
		sourceInstanceId: 1,
		sourceExportId: "001_test",
	});
	assert.equal(result.success, true);
	assert.equal(result.transferId, "1:001_test");
	assert.equal(calls.imports[0].exportId, "1:001_test");
	assert.equal(calls.imports[0].exportData._transferId, "1:001_test");
	for (const transfer of activeTransfers.values()) {
		if (transfer.validationTimeout) clearTimeout(transfer.validationTimeout);
	}
});

test("transferPlatform is idempotent for canonical replay and does not resend import", async () => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const first = await orch.transferPlatform("1:001_test", 2);
	const second = await orch.transferPlatform("1:001_test", 2);
	for (const transfer of activeTransfers.values()) {
		if (transfer.validationTimeout) clearTimeout(transfer.validationTimeout);
	}
	assert.equal(first.success, true);
	assert.equal(second.success, true);
	assert.equal(second.transferId, "1:001_test");
	assert.equal(calls.imports.length, 1, "replayed canonical transfer must not resend import");
	assert.equal(activeTransfers.size, 1, "replayed canonical transfer must not overwrite active transfer state");
});

function deferred() {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
}

test("concurrent replay shares initialization and one import without replacing transfer state", async t => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const archiving = deferred();
	const archiveEntered = deferred();
	const importing = deferred();
	const importEntered = deferred();
	let archives = 0;
	const records = [];
	orch.txLogger.archiveRecycledTransferId = async () => {
		archives++;
		archiveEntered.resolve();
		await archiving.promise;
	};
	orch.plugin.recordTransferStarted = async record => { records.push(record); };
	const send = orch.plugin.controller.sendTo;
	orch.plugin.controller.sendTo = async (...args) => {
		const result = await send(...args);
		if (args[1].constructor.name === "ImportPlatformRequest") {
			importEntered.resolve();
			await importing.promise;
		}
		return result;
	};
	t.after(() => {
		archiving.resolve();
		importing.resolve();
		for (const record of records) clearTimeout(record.validationTimeout);
	});
	const first = orch.transferPlatform("1:001_test", 2);
	await archiveEntered.promise;
	const replayDuringArchive = orch.transferPlatform("1:001_test", 2);
	archiving.resolve();
	await importEntered.promise;
	const registered = activeTransfers.get("1:001_test");
	const replayDuringImport = orch.transferPlatform("1:001_test", 2);
	importing.resolve();
	const results = await Promise.all([first, replayDuringArchive, replayDuringImport]);
	assert.ok(results.every(result => result.success));
	assert.equal(archives, 1);
	assert.equal(records.length, 1);
	assert.equal(calls.imports.length, 1);
	assert.strictEqual(activeTransfers.get("1:001_test"), registered);
	assert.strictEqual(results[0], results[1]);
	assert.strictEqual(results[0], results[2]);
});

test("concurrent initialization failures are shared and release the reservation for retry", async t => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const archiving = deferred();
	const entered = deferred();
	const failure = new Error("archive unavailable");
	let archives = 0;
	orch.txLogger.archiveRecycledTransferId = async () => {
		archives++;
		entered.resolve();
		await archiving.promise;
		throw failure;
	};
	t.after(() => {
		archiving.resolve();
		for (const record of activeTransfers.values()) clearTimeout(record.validationTimeout);
	});
	const first = orch.transferPlatform("1:001_test", 2);
	await entered.promise;
	const replay = orch.transferPlatform("1:001_test", 2);
	const settled = Promise.allSettled([first, replay]);
	archiving.resolve();
	const results = await settled;
	assert.ok(results.every(result => result.status === "rejected" && result.reason === failure));
	assert.equal(archives, 1);
	assert.equal(calls.imports.length, 0);
	assert.equal(activeTransfers.size, 0);
	orch.txLogger.archiveRecycledTransferId = async () => { archives++; };
	assert.equal((await orch.transferPlatform("1:001_test", 2)).success, true);
	assert.equal(calls.imports.length, 1);
	assert.equal(archives, 2);
});

test("a conflicting destination cannot reuse or unlock an initializing or active transfer", async t => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const archiving = deferred();
	const entered = deferred();
	orch.txLogger.archiveRecycledTransferId = async () => { entered.resolve(); await archiving.promise; };
	t.after(() => {
		archiving.resolve();
		for (const record of activeTransfers.values()) clearTimeout(record.validationTimeout);
	});
	const first = orch.transferPlatform("1:001_test", 2);
	await entered.promise;
	const conflict = await orch.transferPlatform("1:001_test", 3);
	archiving.resolve();
	await first;
	orch.plugin.isInstanceOnline = () => false;
	assert.equal((await orch.transferPlatform("1:001_test", 2)).success, true);
	const activeConflict = await orch.transferPlatform("1:001_test", 3);
	for (const result of [conflict, activeConflict]) {
		assert.equal(result.success, false);
		assert.equal(result.safeToUnlockSource, false);
		assert.match(result.error, /destination/);
	}
	assert.equal(calls.imports.length, 1);
	assert.equal(activeTransfers.get("1:001_test").targetInstanceId, 2);
});

test("a blocked transfer start does not serialize unrelated exports", async t => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const stored = orch.plugin.platformStorage.get("1:001_test");
	orch.plugin.platformStorage.get = id => ({ ...stored, exportId: id, sourceExportId: id.split(":")[1] });
	const blocked = deferred();
	const entered = deferred();
	orch.txLogger.archiveRecycledTransferId = async id => {
		if (id === "1:001_test") { entered.resolve(); await blocked.promise; }
	};
	t.after(() => {
		blocked.resolve();
		for (const record of activeTransfers.values()) clearTimeout(record.validationTimeout);
	});
	const first = orch.transferPlatform("1:001_test", 2);
	await entered.promise;
	const unrelated = await orch.transferPlatform("1:002_other", 2);
	assert.equal(unrelated.success, true);
	assert.equal(calls.imports.length, 1);
	assert.equal(calls.imports[0].exportId, "1:002_other");
	blocked.resolve();
	await first;
	assert.equal(calls.imports.length, 2);
});

test("a refused import returns the same failure to concurrent replays and requires a fresh export afterward", async t => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const importing = deferred();
	const entered = deferred();
	const send = orch.plugin.controller.sendTo;
	orch.plugin.controller.sendTo = async (...args) => {
		const response = await send(...args);
		if (args[1].constructor.name === "ImportPlatformRequest") {
			entered.resolve();
			await importing.promise;
			return { success: false, error: "destination refused import" };
		}
		return response;
	};
	t.after(() => {
		importing.resolve();
		for (const record of activeTransfers.values()) clearTimeout(record.validationTimeout);
	});
	const first = orch.transferPlatform("1:001_test", 2);
	await entered.promise;
	const replay = orch.transferPlatform("1:001_test", 2);
	importing.resolve();
	const [result, replayResult] = await Promise.all([first, replay]);
	assert.equal(result.success, false);
	assert.strictEqual(result, replayResult);
	assert.equal(calls.imports.length, 1);
	assert.equal(activeTransfers.get("1:001_test").status, "failed");
	orch.plugin.controller.sendTo = send;
	assert.equal((await orch.transferPlatform("1:001_test", 2)).success, false);
	assert.equal(calls.imports.length, 1);
});

test("transfer uses canonical id everywhere except raw source delete correlation", async () => {
	const { orch, activeTransfers, calls } = makeTransferHarness();
	const result = await orch.transferPlatform("1:001_test", 2);
	for (const transfer of activeTransfers.values()) {
		if (transfer.validationTimeout) clearTimeout(transfer.validationTimeout);
	}
	assert.equal(result.transferId, "1:001_test");
	const transfer = activeTransfers.get("1:001_test");
	assert.ok(transfer, "active transfer must be keyed by canonical id");
	assert.equal(transfer.sourceExportId, "001_test");
	assert.equal(calls.imports[0].exportId, "1:001_test");
	assert.equal(calls.imports[0].exportData._transferId, "1:001_test");

	await orch.handleTransferValidation({
		transferId: "1:001_test",
		success: true,
		platformName: "test-platform",
		sourceInstanceId: 1,
		validation: { itemCountMatch: true, fluidCountMatch: true },
	});
	assert.equal(calls.sourceDeletes[0].exportId, "001_test", "source delete must use raw source job id");
	assert.deepEqual(calls.storageDeletes, [], "completed snapshot should remain until normal retention evicts it");
});
