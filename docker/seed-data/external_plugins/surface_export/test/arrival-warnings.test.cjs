"use strict";

// What could not be put back after the original was gone stays with the transfer, whenever the server reports it.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { Address } = require("@clusterio/lib");
const { messages, sendFromGame, server, startController, transferCluster, verdict } = require("./controller-harness.cjs");
const { InstancePlugin } = require("../dist/node/instance.js");

const DETAILS = "surface_export_transaction_logs.json", LIST = "surface_export_transaction_audit.jsonl";
const heat = { code: "heat", count: 1, text: "The heat of a heat pipe at [1, 2] could not be put back. Reactors and heat pipes warm up again while there is fuel." };
const pods = { code: "hub_deliveries", count: 1, text: "The deliveries of the ship's hub could not be switched on again. The server log gives the reason." };
const circuit = { code: "circuit_rules", count: 2, text: "A selector combinator at [3, 4] and 1 more machine cannot get their settings back." };
const furnace = { code: "furnace_progress", count: 1, text: "The progress of the craft of a furnace at [5, 6] could not be put back. No items are missing." };

const report = (controller, warnings, { transferId = "1:job", from = 2 } = {}) =>
	controller.request(new messages.ArrivalWarningsRequest({ transferId, warnings }), server(from));
const user = new Address(Address.control, 1);
/** What the page shows: the row of the list and the opened transfer. */
async function shown(controller, transferId = "1:job") {
	const row = (await controller.request(new messages.ListTransactionLogsRequest(), user)).find(entry => entry.transferId === transferId);
	const { transferInfo, summary, events } = await controller.request(new messages.GetTransactionLogRequest({ transferId }), user);
	return { status: row?.status, list: row?.arrivalWarnings, info: transferInfo?.arrivalWarnings, summary: summary?.arrivalWarnings,
		events: events.filter(event => event.eventType === "arrival_warning").map(event => event.message) };
}
const everywhere = (...warnings) => ({ status: "completed", list: warnings, info: warnings, summary: warnings, events: warnings.map(warning => warning.text) });

async function arrived(t, warnings = null) {
	const cluster = await transferCluster(t);
	cluster.world.warnings = warnings;
	const controller = await cluster.start();
	await sendFromGame(controller);
	return { ...cluster, controller, release: () => controller.request(verdict(true), server(2)),
		restart: async () => {
			for (const name of ["surface_export_pending_transfers.json", DETAILS]) await cluster.db.written(name);
			await cluster.world.controller.stop();
			return cluster.start();
		},
		lines: async () => (await cluster.db.text(LIST)).trim().split("\n").length };
}

test("the answer to the release names what could not be put back, and the history keeps it through a restart", async t => {
	const { controller, release, restart } = await arrived(t, [heat, pods]);
	await release();
	assert.deepEqual(await shown(controller), everywhere(heat, pods));
	assert.deepEqual(await shown(await restart()), everywhere(heat, pods));
});

test("a transfer that lost nothing has no warning", async t => {
	const { controller, release } = await arrived(t);
	await release();
	assert.deepEqual(await shown(controller), { status: "completed", list: undefined, info: undefined, summary: undefined, events: [] });
});

test("a report that comes before the answer, and before a restart of the controller, is kept with the answer", async t => {
	const { controller, release, restart } = await arrived(t, [heat]);
	assert.deepEqual(await report(controller, [circuit]), { success: true });
	assert.equal(controller.plugin.activeTransfers.get("1:job").status, "awaiting_validation");
	await release();
	assert.deepEqual(await shown(controller), everywhere(circuit, heat));
	assert.deepEqual(await shown(await restart()), everywhere(circuit, heat));
});

test("a restart between an early report and the release does not lose the report", async t => {
	const { controller, restart } = await arrived(t, [heat]);
	await report(controller, [circuit]);
	const after = await restart();
	await after.plugin.orchestrator.recoverPendingTransfers();
	await after.request(verdict(true), server(2));
	assert.equal(after.plugin.activeTransfers.get("1:job").error, null);
	assert.deepEqual(await shown(after), everywhere(circuit, heat));
});

test("reports after the end are added, and the same one twice is stored once", async t => {
	const { controller, release, restart, lines } = await arrived(t, [heat]);
	await release();
	const before = await lines();
	await report(controller, [circuit]);
	await report(controller, [furnace]);
	assert.deepEqual(await shown(controller), everywhere(heat, circuit, furnace));
	assert.equal(await lines(), before + 2);
	for (let i = 0; i < 5; i++) assert.deepEqual(await report(controller, [heat, circuit, furnace]), { success: true });
	assert.equal(await lines(), before + 2, "a repeated report made the history longer");
	const after = await restart();
	assert.deepEqual(await shown(after), everywhere(heat, circuit, furnace));
	assert.equal(after.plugin.activeTransfers.has("1:job"), false);
	const another = { ...circuit, count: 1, text: "Another combinator." };
	await report(after, [another]);
	await report(after, [another]);
	assert.deepEqual(await shown(after), everywhere(heat, circuit, furnace, another));
	assert.deepEqual(await shown(await restart()), everywhere(heat, circuit, furnace, another));
});

test("a transfer of which only the line in the list is left still gets its warning", async t => {
	const { controller, release, db, start } = await arrived(t, [heat]);
	await release();
	await controller.stop();
	await fs.rm(db.file(DETAILS));
	const check = async after => {
		const { status, list, info } = await shown(after);
		assert.deepEqual([status, list, info], ["completed", [heat, circuit], [heat, circuit]]);
	};
	const after = await start();
	assert.deepEqual((await shown(after)).list, [heat]);
	await report(after, [circuit]);
	await check(after);
	await after.stop();
	await check(await start());
});

test("an unknown transfer, an upload of the game, and a report of another server change nothing", async t => {
	const { controller, release, lines } = await arrived(t);
	await release();
	const before = await lines();
	assert.deepEqual(await report(controller, [heat], { transferId: "7:unknown" }), { success: true });
	assert.deepEqual(await report(controller, [heat], { from: 1 }), { success: true });
	assert.deepEqual((await shown(controller)).list, undefined);
	assert.equal(await lines(), before);
	assert.ok(controller.log.some(({ level, message }) => level === "warn" && /1:job/.test(message) && /another server/.test(message)));
});

test("a server is asked to report again when the history that could hold the transfer cannot be read", async t => {
	const { db } = await transferCluster(t);
	await db.write(DETAILS, "{ not json");
	const controller = await startController(t, db.dir);
	const answer = await report(controller, [heat], { transferId: "1:old" });
	assert.equal(answer.success, false);
	assert.match(answer.error, /surface_export_transaction_logs\.json/);
});

test("a ship that reports without end does not fill the history", async t => {
	const { controller, release, lines } = await arrived(t);
	await release();
	const before = await lines();
	for (let i = 0; i < 60; i++) await report(controller, [{ ...circuit, text: `Combinator ${i}` }]);
	assert.equal((await shown(controller)).list.length, 20);
	assert.equal(await lines(), before + 20);
	assert.equal(controller.log.filter(({ message }) => /more than 20/.test(message)).length, 1);
});

function instance(sendTo) {
	const plugin = Object.create(InstancePlugin.prototype);
	plugin.logged = [];
	plugin.logger = { info() {}, warn: message => plugin.logged.push(message), error: message => plugin.logged.push(message) };
	plugin.instance = { id: 2, sendTo };
	plugin.withTiming = (_id, _export, _name, work) => work();
	return plugin;
}

test("the server passes on what the release could not put back, and nothing that is not a warning", async () => {
	const plugin = instance();
	const answer = warnings => { plugin.lua = { destinationTransferGate: async () => JSON.stringify({ success: true, result: { transfer_id: "1:job", warnings } }) }; };
	const goLive = () => plugin.handleDestinationTransferGate({ transferId: "1:job", action: "go_live" });
	answer([heat, pods]);
	assert.deepEqual(messages.DestinationTransferGateRequest.Response.fromJSON(await goLive()), { success: true, warnings: [heat, pods] });
	for (const nothing of [undefined, null, {}, [], "text", [{ code: "heat" }], [null]]) {
		answer(nothing);
		assert.deepEqual(await goLive(), { success: true });
	}
	answer([{ ...heat, text: "x".repeat(5000) }]);
	assert.ok((await goLive()).warnings[0].text.length <= 512);
});

for (const [how, event] of [["comes back", "connect"], ["resumes", "resume"]]) {
	test(`a report that could not be sent is sent again when the connection ${how}, in order and once`, async () => {
		const sent = [];
		let online = false;
		const plugin = instance(async (target, message) => {
			assert.equal(target, "controller");
			if (!online) throw new Error("Session Lost");
			sent.push(message);
			return { success: true };
		});
		await plugin.handleArrivalWarnings({ transfer_id: "1:a", warnings: [circuit] });
		await plugin.handleArrivalWarnings({ transfer_id: "1:b", warnings: [furnace] });
		plugin.onControllerConnectionEvent("drop");
		assert.deepEqual(sent, []);
		assert.equal(plugin.logged.length, 1, "the same failure is one line");
		online = true;
		plugin.onControllerConnectionEvent(event);
		await plugin.sendingWarnings;
		assert.deepEqual(sent.map(message => message.transferId), ["1:a", "1:b"], "the connection returned and nothing was sent");
		await plugin.handleArrivalWarnings({ transfer_id: "1:c", warnings: [heat] });
		assert.ok(sent.every(message => message instanceof messages.ArrivalWarningsRequest));
		assert.deepEqual(sent.map(message => [message.transferId, message.warnings]), [["1:a", [circuit]], ["1:b", [furnace]], ["1:c", [heat]]]);
		plugin.onControllerConnectionEvent(event);
		await plugin.handleArrivalWarnings({ transfer_id: "1:d", warnings: "no list" });
		assert.equal(sent.length, 3);
	});
}

test("a report that a controller refuses is kept and does not hold back what comes later", async () => {
	const sent = [];
	let readable = false;
	const plugin = instance(async (_target, message) => { sent.push(message.transferId); return readable ? { success: true } : { success: false, error: "The file cannot be read." }; });
	await plugin.handleArrivalWarnings({ transfer_id: "1:a", warnings: [circuit] });
	assert.match(plugin.logged[0], /The file cannot be read/);
	readable = true;
	await plugin.handleArrivalWarnings({ transfer_id: "1:b", warnings: [heat] });
	assert.deepEqual(sent, ["1:a", "1:a", "1:b"]);
});
