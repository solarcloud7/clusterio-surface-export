"use strict";

// What the transfer history says about an operation, in the list and in the opened operation.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { messages, sendFromGame, server, transferCluster, verdict } = require("./controller-harness.cjs");
const { startPage } = require("./page-harness.cjs");

let page;
before(async () => { page = await startPage(); });
after(() => page?.close());

/** Opens the history on the real controller. `look` draws what the page knows by then, it asks the controller for nothing. */
async function history(t, controller) {
	const plugin = await page.connect(t, controller);
	const shown = await page.open(t, "/web/TransactionLogsTab.tsx", { plugin, state: plugin.getState() });
	const part = test => shown.find((props, node) => test(props, node))?.textContent.replaceAll(/\s+/g, " ").trim() ?? "";
	return { ...shown, plugin, look: () => shown.update({ state: plugin.getState() }),
		row: id => part(props => props["data-transfer-id"] === id), detail: () => part(props => props["data-testid"] === "transfer-detail"),
		tone: () => shown.find(props => props["data-testid"] === "operation-outcome").props["data-type"] };
}
const tab = (row, detail = {}, state = {}) => ({ plugin: { loadTransactionLog: async () => {} }, state: { transferSummaries: [row], liveStatus: "live",
	logDetails: { [row.transferId]: { events: [], ...detail } }, tree: { hosts: [], unassignedInstances: [], fileProblems: [] }, ...state } });

const heat = { code: "heat", count: 1, text: "The heat of a heat pipe at [1, 2] could not be put back." };
const furnace = { code: "furnace_progress", count: 1, text: "The productivity bonus of a furnace at [5, 6] could not be put back. No items are missing." };
/** The game's report about a ship that arrived whole. */
const arrived = () => Object.assign(verdict(true), { validation: { itemCountMatch: true, fluidCountMatch: true, success: true } });
const report = (controller, warnings) => controller.request(new messages.ArrivalWarningsRequest({ transferId: "1:job", warnings }), server(2));

test("a warning that comes after the end appears in the list and in the opened transfer without a reload", async t => {
	const { start } = await transferCluster(t);
	const controller = await start();
	const shown = await history(t, controller);
	await sendFromGame(controller);
	await controller.request(arrived(), server(2));
	await shown.look();
	assert.match(shown.row("1:job"), /Completed/);
	assert.match(shown.detail(), /Arrived and verified/);
	assert.doesNotMatch(shown.text(), /warning|could not be put back/);
	assert.equal(shown.tone(), "success");

	await report(controller, [furnace]);
	await shown.look();
	assert.match(shown.row("1:job"), /Completed with a warning/, "the loss of an idle furnace is a warning like the others");
	assert.match(shown.detail(), /Completed with a warning.*could not be put back/);
	assert.ok(shown.detail().includes(furnace.text));
	assert.equal(shown.tone(), "warning");
	await report(controller, [heat]);
	await shown.look();
	for (const { text } of [furnace, heat]) assert.ok(shown.detail().includes(text), text);
});

test("a warning for a transfer that has already left the controller's memory appears without a reload, and stays after one", async t => {
	const { db, world, start } = await transferCluster(t);
	const first = await start();
	await sendFromGame(first);
	await first.request(arrived(), server(2));
	for (const name of ["surface_export_pending_transfers.json", "surface_export_transaction_logs.json"]) await db.written(name);
	await world.controller.stop();
	const controller = await start();
	assert.equal(controller.plugin.activeTransfers.has("1:job"), false);
	const shown = await history(t, controller);
	assert.doesNotMatch(shown.text(), /warning/);
	await report(controller, [heat]);
	await shown.look();
	const again = await history(t, controller);
	for (const view of [shown, again]) {
		assert.match(view.row("1:job"), /Completed with a warning/);
		assert.ok(view.detail().includes(heat.text));
	}
});

test("warnings stay visible when the details have expired, and only a completed transfer is called completed with one", async t => {
	const row = { transferId: "1:job", platformName: "ship 3", operationType: "transfer", status: "completed", arrivalWarnings: [heat] };
	const shown = await page.open(t, "/web/TransactionLogsTab.tsx", tab(row, { detailRetained: false }));
	assert.match(shown.text(), /Completed with a warning/);
	assert.ok(shown.text().includes(heat.text));
	for (const status of ["awaiting_validation", "cleanup_failed"]) {
		await shown.update(tab({ ...row, status }));
		assert.doesNotMatch(shown.text(), /Completed with a warning/);
		assert.ok(shown.text().includes(heat.text), `a warning of a transfer that is ${status} is hidden`);
	}
});
