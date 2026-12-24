"use strict";

// A copy of a platform is deleted only while the file of stored exports holds its snapshot.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { atomicOverwriteFile } = require("@clusterio/lib");
const { database, messages, startController } = require("./controller-harness.cjs");

const EXPORTS = "surface_export_storage.json", REGISTRY = "surface_export_lineage_registry.json";
const L = "lineage:boot-old:15", REQUEST = "req-00000001";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const diskFull = async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };

// The quarantined copy is on server 1. The recorded one is on server 2, or gone for stale_copy.
const ACTIONS = { stale_copy: 1, keep_other: 1, keep_this: 2 };

function servers(action) {
	const deleted = [], locked = new Set(), asked = [];
	const world = { deleted, locked, asked, deliver: null, jobState: "running", deleteReply: () => ({ success: true, passengers: [] }), restoreReply: null, beforeDelete: null };
	world.answer = async (instanceId, message) => {
		asked.push(`${instanceId}:${message.constructor.name}:${message.step ?? ""}`);
		if (message instanceof messages.InstanceListPlatformsRequest) return { platforms: [] };
		if (message instanceof messages.LineageCandidatesRequest) {
			return { success: true, epoch: `epoch-${instanceId}`, platforms: instanceId === 1 ? [{ platformIndex: 3, platformUid: "boot-old:15",
				hadIdentity: true, lineage: L, generation: 1, hubUnitNumber: 15, surfaceIndex: 8, platformName: "ship", forceName: "player",
				lockKind: "quarantine", state: "quarantine", passengers: 0 }] : [] };
		}
		if (message instanceof messages.LineagePresenceRequest) {
			return { success: true, lineages: message.lineages.map(lineage => ({ lineage, present: action !== "stale_copy",
				platformIndex: 9, platformUid: "h:9", platformName: "ship", forceName: "player", passengers: 0 })) };
		}
		if (message instanceof messages.JobsStatusRequest) {
			return { version: 1, epoch: "boot", observedTick: 1, jobs: message.jobs.map(job => ({ ...job, state: world.jobState })) };
		}
		if (message instanceof messages.DeleteSourcePlatformRequest) {
			await world.beforeDelete?.(instanceId, message);
			const reply = world.deleteReply(instanceId, message);
			if (reply.success) deleted.push(instanceId);
			return reply;
		}
		assert.ok(message instanceof messages.ApplyLineageResolutionRequest, message.constructor.name);
		if (message.step === "prepare_delete") {
			locked.add(instanceId);
			setImmediate(() => void world.deliver?.({ exportId: "job", platformName: "ship", platformIndex: message.platformIndex,
				instanceId, exportData: { platform: {}, entities: [] }, timestamp: Date.now() }));
			return { success: true, jobId: "job" };
		}
		if (message.step === "restore") {
			if (world.restoreReply) return world.restoreReply;
			locked.delete(instanceId);
			return { success: true, restored: true };
		}
		return { success: true, platformUid: message.platformUid };
	};
	return world;
}

async function cluster(t, action, config) {
	const db = await database(t);
	await db.write(REGISTRY, { version: 1, entries: [[L, { instanceId: 2, generation: 2, platformName: "ship", forceName: "player",
		lastExportId: "2:x", updatedAt: 1, source: "transfer" }]] });
	const world = servers(action);
	const start = async () => {
		const controller = await startController(t, db.dir, world.answer, config);
		world.deliver = event => controller.deliver(event);
		return {
			...controller,
			resolve: () => controller.request(new messages.ResolvePlatformLineageRequest({ instanceId: 1, platformIndex: 3,
				platformUid: "boot-old:15", action, requestId: REQUEST })),
			abandon: () => controller.request(new messages.AbandonPlatformResolutionRequest({ requestId: REQUEST })),
			shown: async () => (await controller.request(new messages.ListLineageConflictsRequest({}))).conflicts[0],
		};
	};
	return { db, world, start, holds: async id => (await db.json(EXPORTS)).some(stored => stored.exportId === id) };
}

for (const [action, server] of Object.entries(ACTIONS)) {
	test(`${action}: with a damaged file of stored exports nothing is deleted or locked, and the refusal names the file`, async t => {
		const { db, world, start } = await cluster(t, action);
		await db.write(EXPORTS, "[{damaged");
		const { resolve } = await start();
		const result = await resolve();
		assert.deepEqual(world.deleted, [], "a copy was deleted although its snapshot cannot be saved");
		assert.deepEqual([...world.locked], [], "the copy lost its earlier protection");
		assert.equal(result.success, false);
		assert.match(result.error, new RegExp(EXPORTS));
		assert.match(result.error, /restart the controller/);
		assert.equal(await db.text(EXPORTS), "[{damaged", "the damaged file was overwritten");
	});

	test(`${action}: when the snapshot cannot be written the copy is kept and gets its protection back`, async t => {
		const { db, world, start } = await cluster(t, action);
		const { resolve } = await start();
		db.onWrite(EXPORTS, diskFull);
		const result = await resolve();
		assert.deepEqual(world.deleted, [], "a copy was deleted although its snapshot is only in memory");
		assert.deepEqual([...world.locked], [], "the copy stayed under the lock of the resolution");
		assert.deepEqual([result.success, result.status], [false, "failed"]);
		assert.match(result.error, new RegExp(EXPORTS));
		assert.match(result.error, /free space/);
		assert.doesNotMatch(result.error, /ENOSPC/, "the raw error belongs in the log");
	});

	test(`${action}: a write that is still running delays the deletion until the file holds the snapshot`, async t => {
		const { db, world, start, holds } = await cluster(t, action);
		const { resolve } = await start();
		const started = Promise.withResolvers(), disk = Promise.withResolvers();
		db.onWrite(EXPORTS, async (file, data) => {
			started.resolve();
			await disk.promise;
			await atomicOverwriteFile(file, data);
		});
		world.beforeDelete = async instanceId => assert.ok(await holds(`${instanceId}:job`), "the snapshot was not on disk when the copy was deleted");
		const resolving = resolve();
		await started.promise;
		await wait(40);
		assert.deepEqual(world.deleted, [], "the copy was deleted while its snapshot was still being written");
		disk.resolve();
		const result = await resolving;
		assert.equal(result.status, "completed", result.error);
		assert.deepEqual(world.deleted, [server]);
	});

	test(`${action}: a deletion that continues after a restart waits until its snapshot can be read again`, async t => {
		const { db, world, start } = await cluster(t, action);
		let controller = await start();
		world.deleteReply = () => ({ success: false, error: "The server is busy" });
		assert.equal((await controller.resolve()).step, "delete");
		await controller.stop();
		world.deleteReply = () => ({ success: true, passengers: [] });
		const intact = await db.text(EXPORTS);
		await db.write(EXPORTS, intact.slice(0, -5));

		controller = await start();
		const waiting = await controller.resolve();
		assert.deepEqual(world.deleted, [], "the copy was deleted although its snapshot cannot be read");
		assert.equal(waiting.status, "in_progress");
		assert.match(waiting.error, new RegExp(EXPORTS));
		assert.match((await controller.shown()).resolution?.error ?? "", new RegExp(EXPORTS), "the page does not say why it waits");
		await controller.stop();

		await db.write(EXPORTS, intact);
		controller = await start();
		const finished = await controller.resolve();
		assert.equal(finished.status, "completed", finished.error);
		assert.deepEqual(world.deleted, [server]);
	});
}

test("a deletion that waits for a damaged file can be abandoned, and the copy gets its protection back", async t => {
	const { db, world, start } = await cluster(t, "keep_this");
	let controller = await start();
	world.deleteReply = () => ({ success: false, error: "The server is busy" });
	await controller.resolve();
	await controller.stop();
	await db.write(EXPORTS, "{damaged");
	controller = await start();
	assert.equal((await controller.resolve()).status, "in_progress");
	assert.deepEqual([...world.locked], [2]);
	const result = await controller.abandon();
	assert.equal(result.status, "failed");
	assert.deepEqual([...world.locked], []);
	assert.deepEqual(world.deleted, []);
});

test("a request that was waiting for its snapshot is not given up because the file is damaged", async t => {
	const { db, world, start } = await cluster(t, "keep_other");
	let controller = await start();
	const disk = Promise.withResolvers();
	db.onWrite(EXPORTS, async (file, data) => { await disk.promise; await atomicOverwriteFile(file, data); });
	const waiting = await controller.resolve();
	assert.deepEqual([waiting.status, waiting.step], ["in_progress", "snapshot"]);
	disk.resolve();
	await db.written(EXPORTS);
	await controller.stop();
	const intact = await db.text(EXPORTS);
	await db.write(EXPORTS, "{damaged");

	controller = await start();
	const result = await controller.resolve();
	assert.deepEqual([result.status, result.step], ["in_progress", "snapshot"], "the snapshot in the damaged file was treated as lost");
	assert.match(result.error, new RegExp(EXPORTS));
	await controller.stop();
	await db.write(EXPORTS, intact);
	controller = await start();
	assert.equal((await controller.resolve()).status, "completed");
	assert.deepEqual(world.deleted, [1]);
});

test("a retried deletion stops when the limit on stored exports has removed the snapshot", async t => {
	const { world, start } = await cluster(t, "keep_other", { "surface_export.max_storage_size": 1 });
	const controller = await start();
	world.deleteReply = () => ({ success: false, error: "The server is busy" });
	await controller.resolve();
	world.deleteReply = () => ({ success: true, passengers: [] });
	await controller.deliver({ exportId: "newer", platformName: "other", platformIndex: 5, instanceId: 2,
		exportData: { platform: {}, entities: [] }, timestamp: Date.now() + 1000 });
	const result = await controller.resolve();
	assert.deepEqual(world.deleted, [], "a copy without a snapshot was deleted");
	assert.deepEqual([...world.locked], []);
	assert.equal(result.status, "failed");
	assert.match(result.error, /snapshot of this copy is no longer/);
});

test("a deletion that the server has already begun is finished even when the snapshot has expired since", async t => {
	const { world, start } = await cluster(t, "keep_other", { "surface_export.max_storage_size": 1 });
	const controller = await start();
	world.deleteReply = () => { throw new Error("Session Closed"); };
	assert.equal((await controller.resolve()).step, "delete");
	world.deleteReply = () => ({ success: true, passengers: [] });
	world.restoreReply = { success: false, committed: true, error: "The deletion is already committed" };
	await controller.deliver({ exportId: "newer", platformName: "other", platformIndex: 5, instanceId: 2,
		exportData: { platform: {}, entities: [] }, timestamp: Date.now() + 1000 });
	const result = await controller.resolve();
	assert.equal(result.status, "completed", result.error);
	assert.deepEqual(world.deleted, [1]);
});

test("a disk that is full for every file leaves the copy protected and says what to do, and the same request ends it", async t => {
	const { db, world, start } = await cluster(t, "keep_this");
	const controller = await start();
	const { deliver } = world;
	world.deliver = event => { db.onWrite(EXPORTS, diskFull, diskFull); return deliver(event); };
	const result = await controller.resolve();
	assert.deepEqual(world.deleted, []);
	assert.equal(result.success, false);
	assert.match(result.error, new RegExp(REGISTRY));
	assert.match(result.error, /free space/);
	assert.match(result.error, /same request ID/);
	assert.doesNotMatch(result.error, /ENOSPC/, "the raw error belongs in the log");
	assert.ok(controller.log.some(({ message }) => message.includes("ENOSPC")), "the raw error is missing in the log");
	db.onWrite(EXPORTS, atomicOverwriteFile);
	assert.equal((await controller.resolve()).status, "failed");
	assert.deepEqual([...world.locked], [], "the ship on server 2 stayed locked after the repair");
	assert.deepEqual(world.deleted, []);
});

test("a deletion that the full disk refuses at the start changes nothing and names the file", async t => {
	const { db, world, start } = await cluster(t, "keep_this");
	const controller = await start();
	db.onWrite(REGISTRY, diskFull);
	const result = await controller.resolve();
	assert.match(result.error, new RegExp(REGISTRY));
	assert.doesNotMatch(result.error, /ENOSPC/);
	assert.deepEqual([world.deleted, [...world.locked]], [[], []]);
	db.onWrite(REGISTRY, atomicOverwriteFile);
	assert.equal((await controller.resolve()).status, "completed");
});

test("a finished snapshot that never reached the controller does not ask for retries without end", async t => {
	const { world, start } = await cluster(t, "keep_this");
	const controller = await start();
	world.deliver = null;
	world.jobState = "completed";
	const result = await controller.resolve();
	assert.deepEqual([result.status, result.step], ["in_progress", "snapshot"]);
	assert.match(result.error, /abandon/, "only an abandoned request gives the copy its protection back");
	assert.equal((await controller.abandon()).status, "failed");
	assert.deepEqual([world.deleted, [...world.locked]], [[], []]);
});
