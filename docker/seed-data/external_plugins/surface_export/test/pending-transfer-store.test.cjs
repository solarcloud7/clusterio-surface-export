"use strict";

// Characterization tests for PendingTransferStore: durable recording, rollback marking,
// rollback-on-write-failure, retirement, and corrupt-file preservation.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { PendingTransferStore } = require("../dist/node/lib/storage/pending-transfer-store.js");
const { setOutputFileWriterForTest } = require("../dist/node/lib/storage/persist-queue.js");

const SAMPLE = {
	transferId: "1:job-1",
	sourceExportId: "job-1",
	sourceInstanceId: 1,
	sourcePlatformIndex: 3,
	sourcePlatformName: "ship 3",
	forceName: "player",
	targetInstanceId: 2,
	startedAt: 100,
	exportId: "1:job-1",
	lineage: "lineage:boot:3",
	lineageGeneration: 0,
};

async function makeStore(t) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-pending-store-"));
	t.after(async () => {
		setOutputFileWriterForTest(null);
		await fs.rm(dir, { recursive: true, force: true });
	});
	let changes = 0;
	const logs = [];
	const host = {
		logger: {
			info: m => logs.push(["info", m]),
			warn: m => logs.push(["warn", m]),
			error: m => logs.push(["error", m]),
		},
		onPendingChanged: () => { changes += 1; },
	};
	const file = path.join(dir, "surface_export_pending_transfers.json");
	const store = new PendingTransferStore(host);
	await store.load(file);
	return { dir, file, host, store, logs, getChanges: () => changes };
}

test("recordAndPersist writes durably, notifies holds, and survives a fresh reload", async t => {
	const { file, store, getChanges } = await makeStore(t);
	await store.recordAndPersist({ ...SAMPLE });
	assert.equal(store.has(SAMPLE.transferId), true);
	assert.equal(getChanges(), 1);

	const reloaded = new PendingTransferStore({ logger: { info() {}, warn() {}, error() {} } });
	await reloaded.load(file);
	assert.deepEqual(reloaded.get(SAMPLE.transferId), SAMPLE);
});

test("recordAndPersist rolls back in-memory state and re-notifies holds if disk write fails", async t => {
	const { store, getChanges } = await makeStore(t);
	setOutputFileWriterForTest(async () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
	await assert.rejects(() => store.recordAndPersist({ ...SAMPLE }), /could not save/i);
	assert.equal(store.has(SAMPLE.transferId), false, "failed write must not leave unsaved intent in memory");
	assert.equal(getChanges(), 2, "hold listeners notified on both insert and rollback");
});

test("markRollback persists rollbackPending, reason, and validation details atomically", async t => {
	const { file, store } = await makeStore(t);
	await store.recordAndPersist({ ...SAMPLE });
	const updated = await store.markRollback(SAMPLE.transferId, {
		reason: "Transfer interrupted before import reached destination",
		validation: { itemCountMatch: false, fluidCountMatch: true, mismatchDetails: "missing plate" },
	});
	assert.equal(updated, true);
	assert.equal(await store.markRollback("1:nonexistent", { reason: "x" }), false);

	const saved = JSON.parse(await fs.readFile(file, "utf8"));
	assert.equal(saved.length, 1);
	assert.equal(saved[0].rollbackPending, true);
	assert.match(saved[0].rollbackReason, /interrupted before import/);
	assert.equal(saved[0].rollbackValidation.mismatchDetails, "missing plate");
});

test("retire removes intent, notifies holds, and clears disk once awaited", async t => {
	const { file, store, getChanges } = await makeStore(t);
	await store.recordAndPersist({ ...SAMPLE });
	const retired = store.retire(SAMPLE.transferId);
	assert.equal(retired.intent.transferId, SAMPLE.transferId);
	assert.equal(store.has(SAMPLE.transferId), false);
	assert.equal(getChanges(), 2);
	await retired.persisted;
	assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), []);
	assert.equal(store.retire(SAMPLE.transferId), null);
});

test("a corrupt pending transfers file sets loadError and is never overwritten", async t => {
	const { dir, logs } = await makeStore(t);
	const corruptFile = path.join(dir, "corrupt.json");
	await fs.writeFile(corruptFile, "{broken json");
	const store = new PendingTransferStore({
		logger: { info() {}, warn() {}, error: m => logs.push(["error", m]) },
	});
	await store.load(corruptFile);
	assert.ok(store.loadError);
	await assert.rejects(() => store.persist(SAMPLE.transferId), /could not read/i);
	assert.equal(await fs.readFile(corruptFile, "utf8"), "{broken json");
});
