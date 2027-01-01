"use strict";

// A failure that repeats is one line in the log, and a transfer that cannot leave the queue says why.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { atomicOverwriteFile } = require("@clusterio/lib");
const { database, messages, pageRequest, server, startController, transferCluster } = require("./controller-harness.cjs");
const { TransferRequestQueue } = require("../dist/node/lib/transfers/transfer-request-queue.js");
const { startPage } = require("./page-harness.cjs");

const QUEUE = "surface_export_transfer_queue.json", EXPORTS = "surface_export_storage.json";
let page;
before(async () => { page = await startPage(); });
after(() => page?.close());

/** The error of a real failed write: it names a temporary file, and that name is new for every try. */
const failing = code => async file => {
	const temporary = file.replace(/\.json$/, `.${crypto.randomBytes(8).toString("hex")}.tmp.json`);
	throw Object.assign(new Error(`${code}: the disk said no, open '${temporary}'`), { code, syscall: "open" });
};
const entry = (id, source, target) => ({ id, request: { sourceInstanceId: source, targetInstanceId: target, sourcePlatformIndex: Number(id) },
	operation: { transferId: id, status: "queued", sourceInstanceId: source, targetInstanceId: target } });

/** A queue with its own clock: its timer stands still until a test moves it. `pump` is one of the ten looks per second. */
async function queueOnDisk(t, ends = async item => { item.operation.status = "awaiting_validation"; }) {
	const db = await database(t), started = [], errors = [], busy = new Set();
	const world = { now: 1000, tries: [], disk: atomicOverwriteFile };
	t.mock.method(performance, "now", () => world.now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const queue = new TransferRequestQueue({ run: item => { started.push(item.id); return ends(item); }, interrupted: async () => {},
		busyInstances: () => [...busy], capacity: () => 1, error: error => errors.push(String(error?.message ?? error)) });
	t.after(() => queue.stop());
	await queue.init(db.file(QUEUE));
	db.onWrite(QUEUE, (file, data) => { world.tries.push(world.now); return world.disk(file, data); });
	const pump = async (ms = 0) => {
		for (const end = world.now + ms; world.now <= end; world.now += 100) await queue.pump();
	};
	return { db, queue, world, started, errors, busy, pump, saved: async () => (await db.json(QUEUE)).entries.map(item => item.id) };
}

test("with a full disk the queue waits longer after each try and writes one line until the reason changes or it works again", async t => {
	const { queue, world, started, errors, pump } = await queueOnDisk(t);
	await queue.add(entry("1", 1, 2));
	world.disk = failing("ENOSPC");
	world.tries = [];
	await pump(10 * 60_000);
	const gaps = world.tries.slice(1).map((at, i) => at - world.tries[i]);
	assert.ok(world.tries.length < 40, `${world.tries.length} tries in ten minutes`);
	assert.deepEqual(gaps.slice(0, 4), [200, 400, 800, 1600]);
	assert.ok(gaps.every((gap, i) => !i || gap >= gaps[i - 1]), "a later try did not wait longer");
	assert.ok(Math.max(...gaps) <= 30_100, "after the disk has space again, the transfer would wait too long");
	assert.ok(world.now - world.tries.at(-1) <= 30_200, "the tries stopped");
	assert.equal(errors.length, 1, errors.join("\n"));
	assert.match(errors[0], /ENOSPC/);
	world.disk = failing("EACCES");
	await pump(60_000);
	assert.equal(errors.length, 2, "the new reason is missing");
	assert.match(errors[1], /EACCES/);
	assert.deepEqual(started, []);

	world.disk = atomicOverwriteFile;
	await pump(30_100);
	assert.deepEqual(started, ["1"], "the transfer did not start after the disk had space again");
	world.disk = failing("EACCES");
	await assert.rejects(queue.persist(), /EACCES/);
	await pump(1000);
	assert.equal(errors.length, 3, "a failure after it worked again is a new one");
});

test("a transfer that is free to go does not wait because another one failed", async t => {
	const { queue, world, started, busy, pump } = await queueOnDisk(t);
	await queue.add(entry("1", 1, 2));
	busy.add(3);
	await queue.add(entry("2", 3, 4));
	world.disk = failing("ENOSPC");
	await pump(20_000);
	world.disk = atomicOverwriteFile;
	busy.clear();
	await queue.pump();
	assert.deepEqual(started, ["2"], "the transfer waited for the next try of the other one");
	await queue.pump();
	assert.deepEqual(started, ["2", "1"], "the file can be saved again, so nothing has to wait for it");
});

test("one failed try does not keep the other free transfers from their own", async t => {
	const { queue, world, started } = await queueOnDisk(t);
	for (const item of [entry("1", 1, 2), entry("2", 3, 4)]) await queue.add(item);
	let failed = false;
	world.disk = (file, data) => { if (failed) return atomicOverwriteFile(file, data); failed = true; return failing("EBUSY")(file); };
	await queue.pump();
	assert.deepEqual(started, ["2"]);
});

test("a transfer behind a waiting one on the same server keeps its place", async t => {
	const { queue, world, started } = await queueOnDisk(t);
	for (const item of [entry("1", 1, 2), entry("2", 2, 3)]) await queue.add(item);
	world.disk = failing("ENOSPC");
	await queue.pump();
	world.disk = atomicOverwriteFile;
	await queue.pump();
	assert.deepEqual(started, [], "the second one went first, or the first one did not wait");
	world.now += 30_000;
	await queue.pump();
	assert.deepEqual(started, ["1"]);
});

test("a finished transfer leaves the file when the disk works again, also when nothing else waits", async t => {
	const { queue, world, errors, pump, saved } = await queueOnDisk(t);
	const only = entry("1", 1, 2);
	await queue.add(only);
	await queue.pump();
	only.operation.status = "completed";
	world.disk = failing("ENOSPC");
	await pump(5000);
	assert.equal(queue.entries.size, 0);
	assert.deepEqual(await saved(), ["1"]);
	let savedWrite;
	const persisted = new Promise(resolve => { savedWrite = resolve; });
	world.disk = (file, data) => atomicOverwriteFile(file, data).finally(savedWrite);
	world.now += 30_000;
	// Without another request only the timer of the queue looks again.
	t.mock.timers.tick(100);
	await persisted;
	assert.deepEqual(await saved(), [], "after a restart the finished transfer would be reported as interrupted");
	assert.equal(errors.length, 1);
});

test("transfers that end while the disk is full do not add lines for the same reason", async t => {
	const arrive = [], ends = [];
	// The orchestrator saves the queue at the end of each transfer.
	const { queue, world, started, errors, pump } = await queueOnDisk(t, item => {
		const end = new Promise(resolve => arrive.push(resolve)).then(() => { item.operation.status = "completed"; return queue.persist(); });
		ends.push(end);
		return end;
	});
	for (const item of [entry("1", 1, 2), entry("2", 3, 4), entry("3", 5, 6)]) await queue.add(item);
	await queue.pump();
	assert.equal(started.length, 3);
	world.disk = failing("ENOSPC");
	for (const end of arrive) end();
	for (const { reason } of await Promise.allSettled(ends)) assert.match(String(reason), /ENOSPC/);
	await pump(5000);
	assert.equal(queue.entries.size, 0);
	assert.equal(errors.length, 1, errors.join("\n"));
	assert.match(errors[0], /ENOSPC/);
	assert.doesNotMatch(errors[0], /\n\s+at /, "the text of a full disk says all");
});

test("an unexpected error in the queue is one line with its stack", async t => {
	const { queue, errors, busy } = await queueOnDisk(t);
	await queue.add(entry("1", 1, 2));
	let looks = 0;
	busy[Symbol.iterator] = () => { looks++; throw new TypeError("busy is broken"); };
	for (let i = 0; i < 5; i++) { t.mock.timers.tick(100); await new Promise(resolve => setImmediate(resolve)); }
	assert.equal(looks, 5, "the queue stopped looking");
	assert.equal(errors.length, 1);
	assert.match(errors[0], /TypeError: busy is broken\n\s+at /);
});

test("the page is told why a transfer cannot leave the queue, and the log has one line", async t => {
	const { db, start } = await transferCluster(t);
	const controller = await start();
	const { transferId } = await controller.request(pageRequest(3));
	// The disk is full for every file.
	const full = failing("ENOSPC");
	let broadcasts = 0, tries = 0;
	db.onWrite(QUEUE, file => { tries++; return full(file); }, full);
	controller.plugin.subscriptions.queueTreeBroadcast = () => { broadcasts++; };
	const problems = async () => (await controller.request(new messages.GetPlatformTreeRequest({}))).fileProblems;
	const transfer = controller.plugin.activeTransfers.get(transferId);
	// Until the queue has failed three times and both files are known, however long a try takes.
	const repeated = async () => tries >= 3 && transfer.status === "queued" && (await problems()).length === 2;
	for (const end = Date.now() + 10_000; Date.now() < end && !await repeated();) {
		await controller.plugin.orchestrator.requestQueue.pump();
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.ok(tries >= 3, `the queue tried ${tries} times`);
	assert.equal(transfer.status, "queued");
	const fileProblems = await problems();
	assert.deepEqual(fileProblems.map(problem => [problem.file, problem.stopsQueue]), [["surface_export_transaction_logs.json", undefined], [QUEUE, true]]);
	assert.equal(broadcasts, fileProblems.length, "the page is told once for each file, when the state changes");
	const lines = controller.log.filter(({ level }) => level === "warn" || level === "error").map(({ message }) => message);
	assert.equal(lines.length, fileProblems.length, lines.join("\n"));
	assert.equal(lines.filter(line => /^Transfer queue: The transfer queue cannot be saved.*keeps trying.*ENOSPC/.test(line)).length, 1);

	const row = { transferId, status: "queued", operationType: "transfer", platformName: "ship 3" };
	const shown = async (status, problems) => (await page.open(t, "/web/logs/TransactionLogsTab.tsx", { plugin: { loadTransactionLog: async () => {} },
		state: { transferSummaries: [{ ...row, status }], logDetails: {}, liveStatus: "live", tree: { fileProblems: problems } } })).text();
	assert.match(await shown("queued", fileProblems), /cannot leave the queue.*could not save surface_export_transfer_queue\.json.*free space/);
	assert.doesNotMatch(await shown("queued", []), /cannot leave the queue/);
	assert.doesNotMatch(await shown("completed", fileProblems), /cannot leave the queue/);
	assert.doesNotMatch(await shown("queued", [{ ...fileProblems[0], stopsQueue: undefined }]), /cannot leave the queue/);
});

const shipFromGame = id => new messages.PlatformExportEvent({ exportId: id, platformName: "ship", platformIndex: 3, instanceId: 1, timestamp: Date.now(), exportData: { platform: {} } });

test("a damaged file of stored exports is one line, however many ships arrive", async t => {
	const db = await database(t);
	await db.write(EXPORTS, "[{damaged");
	const controller = await startController(t, db.dir);
	for (const id of ["a", "b", "c"]) await controller.request(shipFromGame(id), server(1));
	const lines = controller.log.filter(({ level }) => level === "error").map(({ message }) => message);
	assert.equal(lines.length, 1, lines.join("\n"));
	assert.ok(lines[0].includes(path.join(db.dir, EXPORTS)));
	assert.equal(await db.text(EXPORTS), "[{damaged");
});

test("stored exports that cannot be saved are one line until the reason changes or it works again", async t => {
	const db = await database(t);
	const controller = await startController(t, db.dir);
	const lines = () => controller.log.filter(({ level }) => level === "error").map(({ message }) => message);
	let id = 0;
	const arrive = async code => { db.onWrite(EXPORTS, code ? failing(code) : atomicOverwriteFile); await controller.request(shipFromGame(`job-${++id}`), server(1)); };
	for (const code of ["ENOSPC", "ENOSPC", "EACCES", null, "EACCES"]) await arrive(code);
	assert.deepEqual(lines().map(line => /ENOSPC|EACCES/.exec(line)?.[0]), ["ENOSPC", "EACCES", "EACCES"], lines().join("\n"));
	assert.match(lines()[0], /restart/);
});

test("a server that does not take its settings is one line until the reason changes or it works again", async t => {
	const db = await database(t);
	let reply = { success: false, error: "the script is busy" };
	const controller = await startController(t, db.dir, async () => { if (reply instanceof Error) throw reply; return reply; });
	const refresh = () => controller.plugin.onControllerConfigFieldChanged("surface_export.passenger_carry_armor");
	const lines = () => controller.log.filter(({ level }) => level === "error" || level === "warn").map(({ message }) => message);
	await refresh();
	await refresh();
	assert.equal(lines().length, 2, "one line for each of the two servers");
	assert.match(lines()[0], /1.*the script is busy/);
	reply = new Error("Session Lost");
	await refresh();
	assert.equal(lines().length, 4);
	reply = { success: true };
	await refresh();
	reply = new Error("Session Lost");
	await refresh();
	assert.equal(lines().length, 6);
});

test("an unexpected error in the controller is logged with its stack, once while it repeats", async t => {
	const db = await database(t);
	const controller = await startController(t, db.dir);
	const { plugin } = controller;
	const lines = () => controller.log.filter(({ level }) => level === "error").map(({ message }) => message);
	plugin.txLogger.captureStoredTiming = () => { throw new TypeError("broken receipt"); };
	await controller.request(shipFromGame("job"), server(1));
	assert.match(lines()[0], /TypeError: broken receipt\n\s+at /);

	plugin.surfaceExportSubscriptions.set({ send() {} }, { tree: true });
	plugin.platformTree.buildPlatformTree = async () => { throw new TypeError("broken tree"); };
	for (let i = 0; i < 3; i++) {
		plugin.subscriptions.queueTreeBroadcast();
		await new Promise(resolve => setTimeout(resolve, 520));
	}
	assert.equal(lines().length, 2, lines().join("\n"));
	assert.match(lines()[1], /TypeError: broken tree\n\s+at /);
});

test("a recovery that breaks each time is one line with its stack", async t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const db = await database(t);
	const controller = await startController(t, db.dir);
	const { orchestrator } = controller.plugin;
	orchestrator.recoverPendingTransfers = async () => {};
	orchestrator.observeJobs = async () => { throw new TypeError("broken recovery"); };
	for (let i = 0; i < 5; i++) { t.mock.timers.tick(5000); await new Promise(resolve => setImmediate(resolve)); }
	const lines = controller.log.filter(({ level }) => level === "error").map(({ message }) => message);
	assert.equal(lines.length, 1, lines.join("\n"));
	assert.match(lines[0], /TypeError: broken recovery\n\s+at /);
});
