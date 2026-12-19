"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { ControllerPlugin } = require("../dist/node/controller");
const { DestinationTransferGateRequest, JobsStatusRequest } = require("../dist/node/messages");

const noop = () => {};
const intent = { transferId: "1:job", sourceInstanceId: 1, sourcePlatformIndex: 3, sourcePlatformName: "ship",
	forceName: "player", targetInstanceId: 2, startedAt: 100, exportId: "1:job", sourceExportId: "job" };

async function database(t) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "se-recovery-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "surface_export_pending_transfers.json");
	await fs.writeFile(file, JSON.stringify([intent]));
	return { dir, read: async () => JSON.parse(await fs.readFile(file, "utf8")) };
}

async function start(dir, sendTo) {
	const plugin = Object.create(ControllerPlugin.prototype);
	Object.assign(plugin, {
		logger: { info: noop, verbose: noop, warn: noop, error: noop },
		recoveryReservations: new Map(),
		controller: {
			config: { get: key => key === "controller.database_directory" ? dir : undefined },
			instances: new Map([1, 2].map(id => [id, { id, status: "running", config: {
				get: key => key === "instance.assigned_host" ? 1 : undefined,
			} }])),
			hosts: new Map([[1, { connected: true }]]),
			handle: noop, sendTo,
		},
	});
	await plugin.init();
	return plugin;
}

test("restarts retry destination verification without releasing the source or losing an old intent", { timeout: 5000 }, async t => {
	const db = await database(t);
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	const advance = async ms => {
		elapsed += ms;
		t.mock.timers.tick(ms);
		await new Promise(resolve => setImmediate(resolve));
	};
	for (let boot = 0; boot < 2; boot++) {
		const calls = [];
		const observations = [];
		let probe = Promise.withResolvers();
		const plugin = await start(db.dir, async ({ instanceId }, message) => {
			if (message instanceof JobsStatusRequest) {
				observations.push(instanceId);
				return { version: 1, epoch: "boot", observedTick: 100,
					jobs: message.jobs.map(job => ({ ...job, state: "unavailable" })) };
			}
			calls.push([instanceId, message.constructor, message.action, message.transferId]);
			if (message instanceof DestinationTransferGateRequest) probe.resolve();
			return { success: false, error: "No verified destination hold" };
		});
		try {
			assert.deepEqual(calls, []);
			await advance(5000);
			await probe.promise;
			const verify = [2, DestinationTransferGateRequest, "verify", intent.transferId];
			await advance(5000);
			assert.deepEqual(calls, [verify], "status polling must not retry ownership recovery early");
			probe = Promise.withResolvers();
			await advance(25000);
			await probe.promise;
			assert.deepEqual(calls, [verify, verify]);
			assert.ok(observations.includes(2), "unresolved imports should still be polled");
			assert.deepEqual(await db.read(), [intent]);
		} finally {
			await plugin.onShutdown();
		}
		const polls = observations.length;
		t.mock.timers.setTime(Date.now() + 365 * 86400000);
		await advance(60000);
		assert.equal(observations.length, polls, "shutdown must stop status polling");
		assert.equal(calls.length, 2, "shutdown must stop recovery");
	}
});

test("unrelated admissions and a missing required intent cannot erase unresolved recovery", async t => {
	const db = await database(t);
	const plugin = await start(db.dir, assert.fail);
	try {
		await assert.rejects(plugin.persistPendingTransfers("1:expired"), /Recovery intent unavailable for 1:expired/);
		assert.deepEqual(await db.read(), [intent]);
		const other = { ...intent, transferId: "1:new", sourceExportId: "new", exportId: "1:new", startedAt: Date.now() };
		plugin.persistPendingTransfer(other);
		await plugin.persistPendingTransfers(other.transferId);
		assert.deepEqual(await db.read(), [intent, other]);
		plugin.removePendingTransfer(intent.transferId);
		await plugin.persistPendingTransfers(other.transferId);
		assert.deepEqual(await db.read(), [other]);
	} finally {
		await plugin.onShutdown();
	}
});
