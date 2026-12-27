"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { enqueueWrite, resetWriteQueuesForTest } = require(path.join(distNode, "lib", "storage", "persist-queue.js"));

async function racySafeOutputFile(file, data, openedBarrier) {
	const { dir, name, ext } = path.parse(file);
	const temporary = path.join(dir, `${name}.tmp${ext}`);
	const handle = await fsp.open(temporary, "w");
	if (openedBarrier) {
		await openedBarrier();
	}
	try {
		const chunkSize = Math.ceil(data.length / 8);
		for (let offset = 0; offset < data.length; offset += chunkSize) {
			await handle.write(data.slice(offset, offset + chunkSize));
			await new Promise(resolve => setImmediate(resolve));
		}
	} finally {
		await handle.close();
	}
	await fsp.rename(temporary, file);
}

function tempTarget(t, label) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `surface-export-${label}-`));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, "surface_export_storage.json");
}

function payloads() {
	return [JSON.stringify({ who: "A".repeat(4000) }), JSON.stringify({ who: "B".repeat(4000) })];
}

test("queued concurrent writes leave exactly one intact payload and no rejection", async t => {
	resetWriteQueuesForTest();
	const file = tempTarget(t, "queued");
	const [a, b] = payloads();

	const results = await Promise.allSettled([
		enqueueWrite(file, () => racySafeOutputFile(file, a)),
		enqueueWrite(file, () => racySafeOutputFile(file, b)),
	]);

	assert.deepEqual(results.map(r => r.status), ["fulfilled", "fulfilled"], "no write may fail");
	const onDisk = fs.readFileSync(file, "utf8");
	assert.ok(onDisk === a || onDisk === b, "target must hold one whole payload, never a mix");
	assert.equal(onDisk, b, "the later-enqueued snapshot must win");
});

test("a failed write does not poison the writes queued behind it", async t => {
	resetWriteQueuesForTest();
	const file = tempTarget(t, "poison");
	const failure = new Error("disk on fire");

	const first = enqueueWrite(file, async () => { throw failure; });
	const second = enqueueWrite(file, () => fsp.writeFile(file, "written anyway"));

	await assert.rejects(() => first, /disk on fire/, "the failing caller must see its own error");
	await second;
	assert.equal(fs.readFileSync(file, "utf8"), "written anyway");
});

test("every queued write runs — appends are never collapsed", async t => {
	resetWriteQueuesForTest();
	const file = tempTarget(t, "all-run");
	let runs = 0;

	await Promise.all([1, 2, 3, 4, 5].map(n => enqueueWrite(file, async () => {
		runs += 1;
		await fsp.writeFile(file, String(n));
	})));

	assert.equal(runs, 5);
	assert.equal(fs.readFileSync(file, "utf8"), "5");
});
