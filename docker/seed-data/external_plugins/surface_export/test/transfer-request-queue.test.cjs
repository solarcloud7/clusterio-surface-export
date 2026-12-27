const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { TransferRequestQueue } = require("../dist/node/lib/transfers/transfer-request-queue");
const { TransferOrchestrator } = require("../dist/node/lib/transfers/transfer-orchestrator");
const { shipPhaseFor, groupEdgeShips } = require("../dist/node/shared/transfer-status");
const messages = require("../dist/node/messages");
const flush = () => new Promise(resolve => setImmediate(resolve));

test("unreadable or interrupted queue recovery disables admission without erasing evidence", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-queue-invalid-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	for (const content of ["{broken", JSON.stringify([entry("1")])]) {
		const file = path.join(dir, "queue.json");
		await fs.writeFile(file, content);
		const errors = [];
		const queue = new TransferRequestQueue({ run: async () => assert.fail("unsafe admission"),
			interrupted: async () => { throw new Error("audit persistence unavailable"); },
			busyInstances: () => [], error: error => errors.push(error) });
		t.after(() => queue.stop());
		await queue.init(file);
		assert.equal(errors.length, 1);
		await assert.rejects(queue.add(entry("2")), /repair its journal/);
		await assert.rejects(queue.persist(), /repair its journal/);
		await queue.pump();
		assert.equal(await fs.readFile(file, "utf8"), content);
	}
});
function entry(id, source = 1, target = 2) {
	return { id, request: { sourceInstanceId: source, targetInstanceId: target, sourcePlatformIndex: Number(id) },
		operation: { transferId: id, status: "queued", sourceInstanceId: source, targetInstanceId: target } };
}

test("a failed admission cannot run or reappear when the scheduler and another write overlap it", async t => {
	const { setOutputFileWriterForTest } = require("../dist/node/lib/storage/persist-queue");
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-admit-"));
	const file = path.join(dir, "queue.json");
	const ran = [], restored = [];
	const create = () => new TransferRequestQueue({
		run: async e => { ran.push(e.id); },
		interrupted: async e => { restored.push(e.id); },
		busyInstances: () => [], error: assert.fail,
	});
	const queue = create(), restart = create();
	t.after(async () => {
		queue.stop();
		restart.stop();
		setOutputFileWriterForTest(null);
		await fs.rm(dir, { recursive: true, force: true });
	});
	await queue.init(file);
	const started = Promise.withResolvers(), write = Promise.withResolvers();
	setOutputFileWriterForTest(async () => {
		setOutputFileWriterForTest(null);
		started.resolve();
		await write.promise;
	});
	const rejected = assert.rejects(queue.add(entry("1")), /disk refused/);
	await started.promise;
	const tick = queue.pump();
	const accepted = queue.add(entry("2", 3, 4));
	write.reject(new Error("disk refused"));
	await Promise.all([rejected, tick, accepted]);
	queue.stop();
	await restart.init(file);
	assert.ok(!ran.includes("1"), "a rejected request started work");
	assert.deepEqual(restored, ["2"]);
});

for (const action of ["claim", "cancel"]) {
	test(`a failed handoff ${action} cannot leak into an overlapping journal write`, async t => {
		const { setOutputFileWriterForTest, enqueueWrite } = require("../dist/node/lib/storage/persist-queue");
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-handoff-order-"));
		const file = path.join(dir, "queue.json");
		const recovered = [];
		const create = () => new TransferRequestQueue({ run: assert.fail, busyInstances: () => [3, 4],
			interrupted: async item => { recovered.push(item.id); }, error: assert.fail });
		const queue = create(), restarted = create();
		t.after(async () => {
			queue.stop();
			restarted.stop();
			setOutputFileWriterForTest(null);
			await fs.rm(dir, {recursive: true, force: true});
		});
		await queue.init(file);
		if (action === "cancel") await queue.claimHandoff("1:job", 2);
		const barrier = Promise.withResolvers();
		const held = enqueueWrite(file, () => barrier.promise);
		let writes = 0;
		setOutputFileWriterForTest(async (target, data) => {
			if (++writes === 2) throw Error("handoff write failed");
			await fs.writeFile(target, data);
		});
		const before = queue.add(entry("1", 3, 4));
		const change = action === "claim" ? queue.claimHandoff("1:job", 2) : queue.cancelHandoff("1:job", 2, "1:job");
		const rejected = assert.rejects(change, /handoff write failed/);
		const after = queue.persist().catch(() => {});
		barrier.resolve();
		await Promise.all([held, before, rejected, after]);
		queue.stop();
		setOutputFileWriterForTest(null);
		await restarted.init(file);
		assert.deepEqual(recovered, ["1"]);
		if (action === "claim") await restarted.claimHandoff("1:job", 2, "request:cleanup");
		else assert.deepEqual(restarted.handoffs.get("1:job"), {destination: 2});
	});
}

test("shutdown during dispatch preparation leaves the entire unsent batch queued for restart", async t => {
	const { setOutputFileWriterForTest } = require("../dist/node/lib/storage/persist-queue");
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-stopping-"));
	const file = path.join(dir, "queue.json");
	const sent = [], recovered = [];
	const create = () => new TransferRequestQueue({ run: async item => { sent.push(item.id); },
		busyInstances: () => [], capacity: () => 2, error: assert.fail,
		interrupted: async item => { recovered.push([item.id, item.operation.status]); } });
	const queue = create(), restarted = create();
	t.after(async () => {
		queue.stop();
		restarted.stop();
		setOutputFileWriterForTest(null);
		await fs.rm(dir, { recursive: true, force: true });
	});
	await queue.init(file);
	await queue.add(entry("1"));
	await queue.add(entry("2"));
	setOutputFileWriterForTest(async (target, data) => {
		setOutputFileWriterForTest(null);
		queue.stop();
		await fs.writeFile(target, data);
	});
	await queue.pump();
	await restarted.init(file);
	assert.deepEqual(sent, []);
	assert.deepEqual(recovered, [["1", "queued"], ["2", "queued"]]);
});

test("handoff claims survive queue removal, migration, restart and failed persistence", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-handoff-"));
	t.after(() => fs.rm(dir, {recursive: true, force: true}));
	const file = path.join(dir, "queue.json");
	const create = () => {
		const queue = new TransferRequestQueue({run: async () => {}, interrupted: async () => {}, busyInstances: () => [], error: () => {}});
		t.after(() => queue.stop()); return queue;
	};
	await fs.writeFile(file, "[]");
	const first = create(); await first.init(file, ["1:legacy-snapshot"]);
	assert.equal(first.handoffs.get("1:legacy-snapshot").destination, null);
	await first.claimHandoff("1:captured", 2);
	await assert.rejects(first.claimHandoff("1:captured", 3), /already belongs/);
	first.entries.clear(); await first.persist(); first.stop();
	const second = create(); await second.init(file);
	await assert.rejects(second.claimHandoff("1:captured", 3), /already belongs/);
	await assert.rejects(second.claimHandoff("1:legacy-snapshot", 2), /already belongs/);
	assert.equal(second.handoffs.size, 2);
	const { setOutputFileWriterForTest } = require("../dist/node/lib/storage/persist-queue");
	t.after(() => setOutputFileWriterForTest(null));
	setOutputFileWriterForTest(async () => {throw Error("disk refused");});
	await assert.rejects(second.claimHandoff("1:unsent", 2), /could not be persisted/);
	assert.ok(second.handoffs.has("1:unsent"));
	await assert.rejects(second.claimHandoff("1:another", 2), /could not be persisted/);
});

test("malformed handoff metadata is preserved and blocks admission", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-handoff-invalid-"));
	t.after(() => fs.rm(dir, {recursive: true, force: true}));
	const file = path.join(dir, "queue.json");
	for (const handoffs of [[ ["1:a", {destination: -1}] ], [["bad", {destination: 2}]],
		[["1:a", {destination: 2}], ["1:a", {destination: 3}]], [["1:a", {destination: 2, cancelledBy: 4}]]]) {
		const raw = JSON.stringify({v: 2, entries: [], handoffs}); await fs.writeFile(file, raw);
		const queue = new TransferRequestQueue({run: async () => {}, interrupted: async () => {}, busyInstances: () => [], error: () => {}});
		t.after(() => queue.stop()); await queue.init(file);
		await assert.rejects(queue.claimHandoff("1:fresh", 2), /repair its journal/);
		assert.equal(await fs.readFile(file, "utf8"), raw);
	}
});

// A transfer that has to wait tells the page why.
const page = { platformTree: { resolveInstanceName: () => null }, subscriptions: { emitTransferUpdate() {}, queueTreeBroadcast() {} } };

test("bounded overlapping transfers retain ownership and stop admission during recovery", async t => {
	const started = [];
	const plugin = { ...page, controller: { config: { get: () => 2 } }, activeTransfers: new Map(), pendingTransfers: new Map() };
	const orchestrator = new TransferOrchestrator(plugin, messages);
	t.after(() => orchestrator.requestQueue.stop());
	orchestrator.runQueuedRequest = async item => { started.push(item.id); item.operation.status = "awaiting_validation"; };
	const first = entry("1"), second = entry("2", 2, 1), third = entry("3");
	for (const item of [first, second, third]) {
		plugin.activeTransfers.set(item.id, item.operation);
		await orchestrator.requestQueue.add(item);
	}
	await orchestrator.requestQueue.pump(); await flush();
	assert.deepEqual(started, ["1", "2"], "combined capacity must include both directions");
	plugin.pendingTransfers.set(first.id, { sourceInstanceId: 1, targetInstanceId: 2 });
	first.operation.status = "failed"; first.operation.timingPendingRecovery = true;
	await orchestrator.requestQueue.pump(); assert.deepEqual(started, ["1", "2"]);
	first.operation.timingPendingRecovery = false;
	await orchestrator.requestQueue.pump(); assert.deepEqual(started, ["1", "2"], "unresolved retained intent must block admission");
	plugin.pendingTransfers.delete(first.id);
	await orchestrator.requestQueue.pump(); await flush(); assert.deepEqual(started, ["1", "2", "3"]);
});

test("controller caps new admissions and drains existing work without cancelling it", async t => {
	let limit = 4;
	const plugin = { ...page, controller: { config: { get: () => limit } }, activeTransfers: new Map(), pendingTransfers: new Map() };
	const orchestrator = new TransferOrchestrator(plugin, messages);
	const queue = orchestrator.requestQueue;
	t.after(() => queue.stop());
	const started = [];
	orchestrator.runQueuedRequest = async item => { started.push(item.id); item.operation.status = "awaiting_validation"; };
	const items = [entry("1"), entry("2", 2, 1), entry("3"), entry("4", 3, 4)];
	for (const item of items) {
		plugin.activeTransfers.set(item.id, item.operation);
		await queue.add(item);
	}
	await queue.pump(); await flush();
	assert.deepEqual(started, ["1", "4"]);
	limit = 2;
	await queue.pump(); await flush();
	assert.deepEqual(started, ["1", "4", "2"]);
	limit = 1;
	items[0].operation.status = "completed";
	await queue.pump(); await flush();
	assert.equal(items[1].operation.status, "awaiting_validation");
	assert.deepEqual(started, ["1", "4", "2"]);
	items[1].operation.status = "completed";
	await queue.pump(); await flush();
	assert.deepEqual(started, ["1", "4", "2", "3"]);
});

test("an isolated queue can exercise four active slots and hold the fifth", async t => {
	const started = [];
	const queue = new TransferRequestQueue({ capacity: () => 4, busyInstances: () => [],
		run: async item => { started.push(item.id); }, interrupted: async () => {}, error: assert.fail });
	t.after(() => queue.stop());
	for (let i = 1; i <= 5; i++) await queue.add(entry(String(i)));
	await queue.pump(); await flush();
	assert.deepEqual(started, ["1", "2", "3", "4"]);
});

test("pipeline capacity never bypasses an orphan recovery or an invalid limit", async t => {
	for (const capacity of [2, 4, 0, 5, NaN, 1.5]) {
		const started = [];
		const queue = new TransferRequestQueue({ capacity: () => capacity, busyInstances: () => [1],
			run: async item => started.push(item.id), interrupted: async () => {}, error: error => { throw error; } });
		t.after(() => queue.stop());
		await queue.add(entry("1")); await queue.add(entry("2", 3, 4)); await queue.add(entry("3", 4, 3));
		await queue.pump(); await flush();
		assert.deepEqual(started, capacity === 2 || capacity === 4 ? ["2", "3"] : ["2"]);
	}
});

test("orphan recovery authority reserves both instances even without an active timing record", async t => {
	const plugin = { ...page, activeTransfers: new Map(), pendingTransfers: new Map([["1:old", {
		sourceInstanceId: 1, targetInstanceId: 2,
	}]]) };
	const orchestrator = new TransferOrchestrator(plugin, messages);
	t.after(() => orchestrator.requestQueue.stop());
	const started = [];
	orchestrator.runQueuedRequest = async item => { started.push(item.id); };
	await orchestrator.requestQueue.add(entry("1"));
	await orchestrator.requestQueue.add(entry("2", 3, 4));
	await orchestrator.requestQueue.pump(); await flush();
	assert.deepEqual(started, ["2"], "retained authority must block only the affected instances");
	plugin.pendingTransfers.clear(); // Models acknowledged recovery, not age-based expiry.
	await orchestrator.requestQueue.pump(); await flush();
	assert.deepEqual(started, ["2", "1"]);
});
test("three requests sharing instances serialize through terminal recovery; unrelated routes can run", async t => {
	const started = [], errors = [];
	const queue = new TransferRequestQueue({ run: async item => { started.push(item.id); item.operation.status = "awaiting_validation"; },
		interrupted: async () => {}, busyInstances: () => [], error: error => errors.push(error) });
	t.after(() => queue.stop());
	const first = entry("1"), second = entry("2"), reverse = entry("3", 2, 1), independent = entry("4", 3, 4);
	for (const item of [first, second, reverse, independent]) await queue.add(item);
	await queue.pump(); await flush();
	assert.deepEqual(started, ["1", "4"]);
	first.operation.status = "failed"; first.operation.timingPendingRecovery = true;
	await queue.pump(); assert.deepEqual(started, ["1", "4"], "A failed verdict alone must not release admission");
	first.operation.timingPendingRecovery = false;
	await queue.pump(); await flush(); assert.deepEqual(started, ["1", "4", "2"]);
	second.operation.status = "completed";
	await queue.pump(); await flush(); assert.deepEqual(started, ["1", "4", "2", "3"]);
	assert.deepEqual(errors, []);
});
test("durable queued requests are reported interrupted after restart, never automatically exported", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-queue-")), file = path.join(dir, "queue.json");
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const interrupted = [], started = [];
	const hooks = { run: async item => started.push(item.id), interrupted: async item => interrupted.push(item),
		busyInstances: () => [1], error: error => { throw error; } };
	const before = new TransferRequestQueue(hooks); await before.init(file); await before.add(entry("1")); before.stop();
	assert.equal(JSON.parse(await fs.readFile(file, "utf8")).entries.length, 1);
	const after = new TransferRequestQueue(hooks); t.after(() => after.stop()); await after.init(file);
	await after.pump(); assert.deepEqual(started, []); assert.equal(interrupted[0].operation.status, "queued");
	assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).entries, []);
});
test("queued markers stay at the source in both directions, without suggesting validation", () => {
	const phase = shipPhaseFor("queued"); assert.equal(phase.distance, 0); assert.equal(phase.label, "queued");
	assert.equal(phase.terminal, false);
	const ships = [{ status: "queued", platformName: "one" }, { status: "queued", platformName: "two" }];
	const forward = groupEdgeShips(ships, () => false), reverse = groupEdgeShips(ships, () => true);
	assert.equal(forward.markers[0].count, 2); assert.equal(forward.markers[0].distance, 0);
	assert.equal(reverse.markers[0].distance, 1); assert.equal(reverse.markers[0].label, "queued");
});
const request = { sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2 };

function admission(t) {
	const noop = () => {};
	const paused = new Set(), sent = [], updates = [], rejected = [], warnings = [];
	const route = { linked: true, online: true };
	const plugin = {
		gatewayConfig: { transferRefusal: (source, target) => route.linked ? null : `Instance ${source} is not linked to ${target}.` },
		logger: { info: noop, warn: value => warnings.push(value), error: noop },
		activeTransfers: new Map(), transactionLogs: new Map(), persistedTransactionLogs: [],
		platformStorage: new Map(), pendingTransfers: new Map(),
		controller: {
			instances: new Map([1, 2, 3].map(id => [id, { id }])),
			async sendTo(target, message) {
				sent.push({ target, message });
				return { success: false, error: "Source declined the export" };
			},
		},
		isInstanceOnline: () => route.online,
		autoPauseRefusal: async (id, role) => paused.has(id) ? `${role} instance-${id} has auto-pause on` : null,
		platformTree: {
			requestInstancePlatforms: async () => ({ platforms: [] }),
			resolvePlatformUid: async (_id, index) => `fixture:${index}`,
			resolveInstanceName: id => `instance-${id}`,
			resolveTargetInstance: id => ({ id, instance: {} }),
		},
		subscriptions: {
			emitTransferUpdate: ({ transferId, status, error }) => updates.push({ transferId, status, error }),
			queueTreeBroadcast: noop,
		},
		txLogger: { ...require("./timing-harness.cjs").makeTimingHarness(), logTransactionEvent: noop,
			persistTransactionLog: async () => {}, rejectObservation: async (...args) => rejected.push(args) },
	};
	const orchestrator = new TransferOrchestrator(plugin, messages);
	t.after(() => orchestrator.stop());
	return { paused, sent, updates, rejected, warnings, route, txLogger: plugin.txLogger,
		start: (changes = {}) => orchestrator.handleStartPlatformTransferRequest({ ...request, ...changes }),
		run: async () => { await orchestrator.requestQueue.pump(); await flush(); },
	};
}

test("duplicate admissions share one source export and a competing destination cannot redirect it", async t => {
	const { start, run, sent, updates } = admission(t);
	const [first, duplicate] = await Promise.all([start(), start()]);
	assert.ok(first.success && duplicate.success && first.transferId);
	assert.equal(duplicate.transferId, first.transferId);
	const competing = await start({ targetInstanceId: 3 });
	assert.equal(competing.success, false);
	assert.match(competing.error, /another destination/);
	await run();
	assert.equal(sent.length, 1);
	const [{ target, message }] = sent;
	assert.deepEqual(target, { instanceId: 1 });
	assert.ok(message instanceof messages.ExportPlatformRequest);
	assert.equal(message.operationId, first.transferId);
	assert.equal(message.targetInstanceId, 2);
	assert.equal(message.platformUid, "fixture:5");
	assert.equal(updates.at(-1).error, "Source declined the export");
});

test("offline admission records the rejection and stays closed if profiling fails", async t => {
	const { route, start, run, sent, txLogger, rejected, warnings } = admission(t);
	route.online = false;
	const result = await start();
	assert.equal(result.success, false);
	assert.equal(rejected.length, 1);
	assert.match(rejected[0][0], /^request:/);
	assert.deepEqual(rejected[0][1], request);
	assert.equal(rejected[0][2], result.error);
	txLogger.rejectObservation = async () => { throw new Error("Telemetry unavailable"); };
	assert.equal((await start()).success, false);
	assert.match(warnings[0], /Telemetry unavailable/);
	await run();
	assert.deepEqual(sent, []);
});

for (const [condition, block, reason] of [
	["source auto-pause", f => f.paused.add(1), /source instance-1 has auto-pause on/],
	["destination auto-pause", f => f.paused.add(2), /destination instance-2 has auto-pause on/],
	["gateway unlink", f => { f.route.linked = false; }, /Instance 1 is not linked to 2/],
]) {
	test(`${condition} blocks new requests and stops already queued exports`, async t => {
		const fixture = admission(t);
		const queued = await fixture.start();
		assert.equal(queued.success, true);
		block(fixture);
		const refused = await fixture.start({ sourcePlatformIndex: 6 });
		assert.equal(refused.success, false);
		assert.match(refused.error, reason);
		await fixture.run();
		assert.deepEqual(fixture.sent, []);
		const final = fixture.updates.findLast(update => update.transferId === queued.transferId);
		assert.equal(final.status, "failed");
		assert.match(final.error, reason);
	});
}
