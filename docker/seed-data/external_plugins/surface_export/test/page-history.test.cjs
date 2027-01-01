"use strict";

// What the transfer history says about an operation, in the list and in the opened operation.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { InternalServerError, PermissionError, SessionLost } = require("@clusterio/lib");
const { messages, pageRequest, sendFromGame, sendFromPage, server, transferCluster, verdict } = require("./controller-harness.cjs");
const { startPage } = require("./page-harness.cjs");

let page;
before(async () => { page = await startPage(); });
after(() => page?.close());

/** Opens the history on the real controller. `look` draws what the page knows by then, it asks the controller for nothing. */
async function history(t, controller) {
	const plugin = await page.connect(t, controller);
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", { plugin, state: plugin.getState() });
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

async function filterOutcome(shown, value) {
	await shown.settle(() => shown.find(props => props["aria-label"] === "Outcome filter").props.onChange(value));
}

async function checkOutcome(shown, id, label, attention) {
	assert.match(shown.row(id), label);
	assert.match(shown.detail(), label);
	await filterOutcome(shown, "attention");
	assert.equal(Boolean(shown.row(id)), attention);
	await filterOutcome(shown, "completed");
	assert.match(shown.row(id), label);
	await filterOutcome(shown, "all");
}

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
	await checkOutcome(shown, "1:job", /Completed with a warning/, true);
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
		await checkOutcome(view, "1:job", /Completed with a warning/, true);
		assert.ok(view.detail().includes(heat.text));
	}
});

test("warnings stay visible when the details have expired, and only a completed transfer is called completed with one", async t => {
	const row = { transferId: "1:job", platformName: "ship 3", operationType: "transfer", status: "completed", arrivalWarnings: [heat] };
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", tab(row, { detailRetained: false }));
	assert.match(shown.text(), /Completed with a warning/);
	assert.ok(shown.text().includes(heat.text));
	await filterOutcome(shown, "attention");
	assert.ok(Boolean(shown.find(props => props["data-transfer-id"] === "1:job")));
	await filterOutcome(shown, "all");
	for (const status of ["awaiting_validation", "cleanup_failed"]) {
		await shown.update(tab({ ...row, status }));
		assert.doesNotMatch(shown.text(), /Completed with a warning/);
		assert.ok(shown.text().includes(heat.text), `a warning of a transfer that is ${status} is hidden`);
	}
});

const CLOSE = "Close without a result";
/** An upload that server 2 knows nothing about, as after the loss of its result. */
async function lostUpload(controller) {
	const { operationId } = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2,
		exportData: { platform_name: "Hauler", platform: { force: "player" }, entities: [] } }));
	const { orchestrator } = controller.plugin;
	orchestrator.observationDue.set(operationId, 0);
	await orchestrator.observeJobs();
	return operationId;
}
const words = node => (Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : node == null || node === false ? "" : String(node));

test("an administrator closes an upload whose result is gone, and it is over without being called completed or failed", async t => {
	const { start } = await transferCluster(t);
	const controller = await start();
	const id = await lostUpload(controller);
	const shown = await history(t, controller);
	assert.match(shown.detail(), /Finishing Status unavailable.*Elapsed/);

	await shown.click(CLOSE);
	assert.equal(controller.plugin.activeTransfers.get(id).status, "awaiting_completion", "it was closed before the administrator confirmed");
	assert.match(words(shown.questions[0].content), /Look at the platforms of server 2 first.*Hauler/);
	await shown.settle(() => shown.questions[0].onOk());
	await shown.look();
	assert.equal(shown.said.at(-1).level, "success");
	const again = await history(t, controller);
	for (const view of [shown, again]) {
		assert.match(view.row(id), /Result unknown.*Duration unavailable/);
		assert.match(view.detail(), /Result unknown.*unknown whether the ship arrived.*Duration : Not recorded/);
		assert.doesNotMatch(view.detail(), /Elapsed|Status unavailable|completed|failed/i);
		assert.equal(view.tone(), "info");
		assert.ok(!view.button(CLOSE), "the button is offered");
	}
	const filter = value => shown.settle(() => shown.find(props => props["aria-label"] === "Outcome filter").props.onChange(value));
	for (const [value, listed] of [["active", false], ["completed", false], ["attention", true]]) {
		await filter(value);
		assert.equal(shown.row(id) !== "", listed, value);
	}

	await controller.request(new messages.ImportOperationCompleteEvent({ operationId: id, platformName: "Hauler", instanceId: 2, success: true, error: null,
		failedStage: null, cleanupFailed: false, durationTicks: 300, entityCount: 1, metrics: null, validation: null }), server(2));
	await filter("all");
	await shown.look();
	assert.match(shown.row(id), /Completed/, "a result that comes late after all is shown");
	assert.doesNotMatch(shown.detail(), /unknown/i);
});

test("a refusal to close an upload is shown, and the upload stays open", async t => {
	const { start } = await transferCluster(t);
	const controller = await start();
	await lostUpload(controller);
	const shown = await history(t, controller);
	controller.plugin.controller.instances.get(2).status = "stopped";
	await shown.click(CLOSE);
	await shown.settle(() => shown.questions[0].onOk());
	await shown.look();
	const { level, content } = shown.said.at(-1);
	assert.equal(level, "error");
	assert.match(content, /not closed.*could not be asked for the result\. Start the server/);
	assert.match(shown.detail(), /Finishing/);
	assert.ok(shown.button(CLOSE), "the button is gone");
});

const open = { transferId: "import_1", platformName: "Hauler", operationType: "import", status: "awaiting_completion", targetInstanceId: 2, targetInstanceName: "Vulcanus",
	jobObservation: { state: "unavailable", message: "Status unavailable" } };

test("a lost answer to the closing of an upload says that the result is unknown and where to look", async t => {
	for (const [error, level, text] of [[new SessionLost("Session Lost"), "warning", /no reply.*Look at the import/], [new InternalServerError("Cannot read"), "warning", /controller had a problem.*Look at the import/],
		[new PermissionError("Permission denied"), "error", /refused.*Permission denied/]]) {
		const props = tab(open);
		props.plugin.closeUnknownUpload = async () => { throw error; };
		const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", props);
		await shown.click(CLOSE);
		await shown.settle(() => shown.questions[0].onOk());
		assert.equal(shown.said.length, 1);
		assert.equal(shown.said[0].level, level);
		assert.match(shown.said[0].content, text);
		assert.doesNotMatch(shown.said[0].content, /Cannot read/, "the raw error belongs in the log");
	}
});

test("closing is offered only for an upload whose result cannot be found, and only with the permission", async t => {
	const offered = async (row, options) => (await page.open(t, "/web/logs/TransactionLogsTab.tsx", tab({ ...open, ...row }), options)).button(CLOSE) !== undefined;
	assert.equal(await offered({}), true);
	assert.equal(await offered({ operationType: "transfer" }), false, "a transfer is offered to be closed");
	assert.equal(await offered({ operationType: "transfer", status: "awaiting_validation" }), false, "a transfer stays protected until its result is known");
	assert.equal(await offered({ jobObservation: { state: "running", message: "Lua job running" } }), false);
	assert.equal(await offered({ jobObservation: undefined }), false);
	assert.equal(await offered({ status: "completed" }), false);
	assert.equal(await offered({}, { may: permission => permission !== messages.PERMISSIONS.RECOVERY_RESOLVE }), false);
});

test("the time of a closed upload does not run on", async () => {
	const { duration } = await page.load("/web/logs/evidence.ts");
	const row = { transferId: "import_1", startedAt: 1000, lastEventAt: 3000 };
	for (const now of [5000, 900000]) assert.equal(duration({ ...row, status: "unknown" }, now), 2000);
	assert.equal(duration({ ...row, status: "awaiting_completion" }, 5000), 4000);
});

/** Ends an upload with what the game reports about a restored platform, and opens it on the page. */
async function restored(t, restoreReport, { counts = true, ...result } = {}) {
	const { start, db, world } = await transferCluster(t);
	const controller = await start();
	const id = await lostUpload(controller);
	const shown = await history(t, controller);
	await controller.request(new messages.ImportOperationCompleteEvent({ operationId: id, platformName: "Hauler", instanceId: 2, success: true, error: null,
		failedStage: null, cleanupFailed: false, durationTicks: 300, entityCount: 1, metrics: null,
		validation: { success: true, itemCountMatch: counts, fluidCountMatch: true, restoreReport }, ...result }), server(2));
	await shown.look();
	return { ...shown, id, start, db, world, comparison: () => shown.find(props => props["data-testid"] === "restore-comparison")?.textContent.replaceAll(/\s+/g, " ").trim() };
}
const NOTE = "Not in the file, so not compared: the flight schedule.";

test("a complete comparison confirms only the recorded checks and stays out of Needs attention", async t => {
	const shown = await restored(t, { differences: 0 });
	assert.equal(shown.comparison(), "No differences found in the recorded checks.");
	assert.match(shown.detail(), /Imported and verified/);
	assert.equal(shown.tone(), "success");
	await filterOutcome(shown, "attention");
	assert.equal(shown.row(shown.id), "");
	assert.equal(shown.detail(), "");
	await filterOutcome(shown, "completed");
	assert.match(shown.row(shown.id), /Completed/);
});

test("a restored platform that could not be compared completely is not called the same", async t => {
	const shown = await restored(t, { differences: 0, notes: [NOTE] });
	assert.equal(shown.comparison(), `No difference was found, but not everything could be compared. ${NOTE}`);
	await checkOutcome(shown, shown.id, /Completed with an incomplete comparison/, true);
	assert.equal(shown.tone(), "warning");
	assert.doesNotMatch(shown.detail(), /verified|same as its stored copy/);
});

test("a missing difference count never stands for zero differences", async t => {
	const shown = await restored(t, { notes: ["Could not read the machines."] });
	await checkOutcome(shown, shown.id, /Completed with an incomplete comparison/, true);
	assert.match(shown.comparison(), /no usable difference count.*Could not read the machines/);
	assert.doesNotMatch(shown.detail(), /verified|No difference/);
});

test("a restored platform that differs is called kept, and every difference and every gap is listed", async t => {
	const lines = [...Array.from({ length: 20 }, (_, i) => `lab at (${i}, 2) is missing`), "and 3 more"];
	for (const counts of [true, false]) {
		const shown = await restored(t, { differences: 23, lines, notes: [NOTE] }, { counts });
		assert.equal(shown.comparison(), ["The restored platform differs from its stored copy in 23 places. It was kept.", ...lines, NOTE].join(" "));
		assert.match(shown.detail(), /Completed with differences/);
		await checkOutcome(shown, shown.id, /Completed with differences/, true);
		assert.doesNotMatch(shown.detail(), /verified|failure/);
		assert.equal(shown.tone(), "warning");
	}
	assert.match((await restored(t, { differences: 1, lines: ["lab at (1, 2) is missing"] })).comparison(), /in 1 place\. It was kept\. lab at \(1, 2\) is missing$/);
});

for (const [report, label] of [
	[{ differences: 0, notes: [NOTE] }, /Completed with an incomplete comparison/],
	[{ differences: 1, lines: ["lab missing"], notes: [NOTE] }, /Completed with differences/],
]) {
	test(`the list knows ${label.source} before opening the report, even after restart and detail expiry`, async t => {
		const { id, db, world, start } = await restored(t, report);
		const details = "surface_export_transaction_logs.json", ledger = "surface_export_transaction_audit.jsonl";
		for (const name of [details, ledger, "surface_export_pending_transfers.json"]) await db.written(name);
		await world.controller.stop();
		const logs = await db.json(details), audit = await db.text(ledger);
		const saved = logs.find(entry => entry.transferId === id);
		assert.deepEqual(saved.summary.validation.restoreReport, report);
		// Older records have the comparison only in the detail. No summary flag can be assumed.
		delete saved.transferInfo.restoreIssue;
		await db.write(details, logs);
		await db.write(ledger, audit.trim().split("\n").map(line => {
			const row = JSON.parse(line);
			delete row.restoreIssue;
			return JSON.stringify(row) + "\n";
		}).join(""));
		for (const expired of [false, true]) {
			if (expired) {
				await db.write(details, []);
				await db.write(ledger, audit);
			}
			const controller = await start();
			const list = await controller.request(new messages.ListTransactionLogsRequest({ limit: 100 }));
			const row = list.find(entry => entry.transferId === id);
			assert.equal(row.status, "completed");
			const { statusLabel, matchesOutcome } = await page.load("/web/logs/evidence.ts");
			assert.match(statusLabel(row), label);
			assert.equal(matchesOutcome(row, "attention"), true);
			const shown = await history(t, controller);
			await shown.look();
			assert.equal(shown.plugin.getState().logDetails[id].detailRetained === false, expired);
			await checkOutcome(shown, id, label, true);
			assert.equal(shown.tone(), "warning");
			assert.doesNotMatch(shown.detail(), /verified/);
			if (expired) assert.match(shown.detail(), /expired/);
			await world.controller.stop();
		}
	});
}

test("a restored platform that could not be prepared still lists what differs, and one without a report claims nothing", async t => {
	const error = "The restored platform could not be prepared. It was kept, hidden and paused. Look at the server log.";
	const kept = await restored(t, { differences: 1, lines: ["lab at (1, 2) is missing"] }, { success: false, cleanupFailed: true, error });
	assert.match(kept.detail(), /It was kept, hidden and paused.*lab at \(1, 2\) is missing/);
	assert.equal(kept.tone(), "error");
	const shown = await restored(t, undefined);
	assert.equal(shown.comparison(), undefined);
	assert.doesNotMatch(shown.detail(), /stored copy/);
	assert.doesNotMatch(shown.detail(), /Imported and verified/);
});

test("a waiting transfer names what it waits for in the list and in the opened transfer, until it waits no more", async t => {
	const { start } = await transferCluster(t);
	const controller = await start(), { requestQueue } = controller.plugin.orchestrator;
	const shown = await history(t, controller);
	await sendFromPage(controller, "1:job");
	const { transferId } = await controller.request(pageRequest(4));
	await requestQueue.pump();
	await shown.look();
	await shown.settle(() => shown.find(props => props["data-transfer-id"] === transferId).props.onClick());
	for (const text of [shown.row(transferId), shown.detail()]) assert.match(text, /Queued.*Server "server 1" is busy with "ship 3"\./);
	assert.doesNotMatch(shown.row("1:job"), /is busy with/);

	const row = shown.plugin.getState().transferSummaries.find(entry => entry.transferId === transferId);
	const again = await page.open(t, "/web/logs/TransactionLogsTab.tsx", tab({ ...row, status: "preparing" }));
	assert.doesNotMatch(again.text(), /is busy with/, "the page keeps the last reason, so it must not show it any more");
	await again.update(tab({ ...row, queueReason: null }));
	assert.match(again.text(), /Queued/);
	assert.doesNotMatch(again.text(), /is busy with|null/);
});

// Scalar profiler readings from seed-505/before-shared-seeds-20261219193819,
// surface_export_transaction_logs.json entries 60 and 28. The clocks have different origins.
const inventories = {
	owner: "destination-lua", stage: "inventories", kind: "execution", status: "completed", id: "inventories",
	instanceId: 469330732, ticksElapsed: 10, workTicks: 11, batchCount: 11,
	clockId: "selected", startMs: 1464.332936, endMs: 1631.624311, executionMs: 11.940260,
};
const prior = { ...inventories, clockId: "prior", startMs: 1429.268175, endMs: 1516.779425, executionMs: 11.665525 };
function pair(current = inventories, previous = [prior]) {
	const row = { transferId: "selected", operationType: "transfer", status: "completed", startedAt: 2000 };
	const measured = records => ({ events: [], summary: { timing: { v: 1, records } } });
	return tab(row, {}, {
		transferSummaries: [row, { ...row, transferId: "prior", startedAt: 1000 }],
		logDetails: { selected: measured([current]), prior: measured(previous) },
	});
}
const openReport = (shown, label) => shown.settle(() => shown.button(label).props.onClick());
const compare = shown => shown.settle(() => shown.find(props => props["aria-label"] === "Compare with").props.onChange("prior"));

test("the same 11 batches in 10 tick intervals have distinct measured durations and execution times", async t => {
	const props = pair();
	const loaded = [];
	props.plugin.loadTransactionLog = async id => loaded.push(id);
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", props);
	assert.deepEqual(loaded, ["selected"]);
	await openReport(shown, "Timing");
	await compare(shown);
	assert.deepEqual(loaded, ["selected", "prior"]);
	assert.match(shown.text(), /87\.511 ms elapsed.*11\.666 ms execution.*167\.291 ms elapsed.*11\.94 ms execution/);
	assert.equal(shown.text().match(/Tick intervals 10 Ticks with work 11 Batches 11/g)?.length, 2);
	assert.match(shown.text(), /\+79\.78 ms elapsed.*\+0\.275 ms execution/);
	assert.match(shown.text(), /cause is unknown/);
	await shown.settle(() => shown.find(props => props["data-transfer-id"] === "prior").props.onClick());
	assert.match(shown.text(), /Preservation checks/);
	await openReport(shown, "Timing");
	assert.doesNotMatch(shown.text(), /Change from baseline|167\.291 ms/);
});

test("zero tick intervals retain measured work, and missing, ambiguous or unrelated stages yield no delta", async t => {
	const current = { ...inventories, startMs: 2, endMs: 8, ticksElapsed: 0, executionMs: 5, workTicks: 1, batchCount: 1 };
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", pair(current, []));
	await openReport(shown, "Timing");
	await compare(shown);
	assert.match(shown.text(), /6 ms elapsed.*5 ms execution.*Tick intervals 0/);
	for (const patch of [{ instanceId: 2 }, { owner: "source-lua" }, { stage: "other" }, { batch: 1 },
		{ status: "running" }, { executionMs: null }, { endMs: 0 }]) {
		await shown.update(pair(current, [{ ...prior, ...patch }]));
		assert.match(shown.text(), /No comparable measurement/);
		assert.doesNotMatch(shown.text(), /Change from baseline/);
	}
	await shown.update(pair(current, [prior, { ...prior, clockId: "retry" }]));
	assert.match(shown.text(), /Several stages match/);
	assert.doesNotMatch(shown.text(), /Change from baseline/);
	await shown.update(pair({ ...current, executionMs: undefined }));
	assert.doesNotMatch(shown.text(), /Stage performance|Change from baseline/);
});

test("a comparison chosen while disconnected says it has not loaded, then loads when the connection returns", async t => {
	const props = pair();
	const loaded = [];
	props.plugin.loadTransactionLog = async id => loaded.push(id);
	const offline = { ...props.state, liveStatus: "reconnecting", logDetails: { selected: props.state.logDetails.selected } };
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", { ...props, state: offline });
	await openReport(shown, "Timing");
	await compare(shown);
	assert.deepEqual(loaded, []);
	assert.match(shown.text(), /has not loaded/);
	assert.doesNotMatch(shown.text(), /No comparable measurement/);
	await shown.update({ state: { ...offline, liveStatus: "live" } });
	assert.deepEqual(loaded.sort(), ["prior", "selected"]);
	await shown.update({ state: props.state });
	assert.match(shown.text(), /Change from baseline/);
	// A report that was already loaded can still be compared while disconnected.
	await shown.update({ state: { ...props.state, liveStatus: "reconnecting" } });
	assert.match(shown.text(), /Change from baseline/);
});

test("cargo, ownership and the ability to restore each need their own evidence", async t => {
	const row = { transferId: "ship", status: "completed", operationType: "transfer", observedDurationMs: 0 };
	const summary = { validation: { success: true, itemCountMatch: true, fluidCountMatch: true, entityCount: 10, entityTypeBreakdown: { belt: 10 } },
		timingBoundary: "Controller observation begins after the source export was stored." };
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", tab(row, { summary }), { may: () => false });
	assert.match(shown.text(), /verified against recorded cargo checks.*Duration : 0ms.*Controller.*after the source export.*Partial evidence/);
	assert.doesNotMatch(shown.text(), /confirmed source deletion/);
	await shown.update(tab(row, { summary, events: [{ eventType: "transfer_completed" }] }));
	assert.match(shown.text(), /confirmed source deletion and destination activation/);
	await openReport(shown, "Files & recovery");
	assert.equal(shown.button("Download platform").props.disabled, true);
	assert.equal(shown.button("Restore from snapshot").props.disabled, true);
	assert.equal(shown.button("Download diagnostic report").props.disabled, false);
	await shown.update(tab({ ...row, downloadable: true, restorable: true, exportId: "snapshot" }, { detailRetained: false }));
	assert.equal(shown.button("Download platform").props.disabled, false);
	assert.equal(shown.button("Restore from snapshot").props.disabled, true);
	assert.match(shown.text(), /Only the available summary/);
	assert.doesNotMatch(shown.text(), /confirmed source deletion|verified against/);
});

test("new arrivals leave the chosen report open and import uses the existing permission and dialog", async t => {
	let opened = 0;
	const props = { ...pair(), onOpenImport: () => { opened++; } };
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", props, { may: permission => permission === messages.PERMISSIONS.TRANSFER_EXPORTS });
	await shown.click("Import file or blueprint");
	assert.equal(opened, 1);
	await openReport(shown, "Timing");
	const incoming = { ...props.state.transferSummaries[0], startedAt: 3000, transferId: "incoming" };
	await shown.update({ state: { ...props.state, transferSummaries: [incoming, ...props.state.transferSummaries] } });
	assert.match(shown.text(), /167\.291 ms elapsed/);
	await shown.settle(() => shown.find(p => p["aria-label"] === "Search loaded operations").props.onChange({ target: { value: "prior" } }));
	await openReport(shown, "Timing");
	assert.match(shown.text(), /87\.511 ms elapsed/);
	assert.doesNotMatch(shown.text(), /167\.291 ms elapsed/);
	const restricted = await page.open(t, "/web/logs/TransactionLogsTab.tsx", props, { may: () => false });
	assert.equal(Boolean(restricted.button("Import file or blueprint")), false);
});

const performancePage = (t, props) => page.open(t, "/web/performance/PerformanceTab.tsx", { active: true, ...props });
const selectMeasure = (view, label, value) => view.settle(() => view.find(p => p["aria-label"] === label).props.onChange(value));

test("an open report stays when its operation finishes and no longer matches the filter", async t => {
	const row = { transferId: "watched", platformName: "Hauler", operationType: "transfer", status: "awaiting_validation", startedAt: 1000 };
	const other = { ...row, transferId: "other", platformName: "Miner", startedAt: 2000 };
	const rows = (...transferSummaries) => tab(row, {}, { transferSummaries });
	const shown = await page.open(t, "/web/logs/TransactionLogsTab.tsx", rows(row, other));
	const listed = id => Boolean(shown.find(props => props["data-transfer-id"] === id));
	const report = () => shown.find(props => props["data-testid"] === "transfer-detail")?.textContent ?? "";
	await filterOutcome(shown, "active");
	await shown.settle(() => shown.find(props => props["data-transfer-id"] === "watched").props.onClick());
	assert.match(report(), /Hauler.*Validating/);

	await shown.update(rows({ ...row, status: "completed", completedAt: 3000 }, other));
	assert.deepEqual([listed("watched"), listed("other")], [false, true], "the list follows the filter");
	assert.match(report(), /Hauler.*Completed/);
	assert.doesNotMatch(shown.text(), /outside the loaded results/);

	await filterOutcome(shown, "active");
	assert.match(report(), /Miner/, "a new choice of filter opens an operation that matches it");
	await shown.settle(() => shown.find(props => props["data-transfer-id"] === "other").props.onClick());
	await shown.update(rows(row));
	assert.equal(report(), "", "an operation that left the history must not be replaced by another ship");
	assert.match(shown.text(), /outside the loaded results/);
});

test("Performance compares the retained pair before rounding, and reversing it reverses the differences", async t => {
	const props = pair();
	const loaded = [];
	props.plugin.loadTransactionLog = async id => loaded.push(id);
	props.state.transferSummaries.push({ transferId: "earlier", status: "completed", startedAt: 300 });
	const view = await performancePage(t, { ...props, active: false });
	assert.deepEqual(loaded, []);
	await view.update({ active: true });
	assert.deepEqual(loaded.sort(), ["prior", "selected"]);
	assert.match(view.text(), /Inventory restoration.*Elapsed change \+79\.78 ms.*Execution change \+0\.275 ms.*Other elapsed change \+79\.505 ms.*Tick difference 0/);
	assert.match(view.text(), /Same tick count, different elapsed time.*99\.7%.*outside measured execution.*cause is unknown/);
	assert.equal(view.text().match(/Tick intervals 10 Ticks with work 11 Batches 11/g)?.length, 2);
	assert.match(view.text(), /No individual batch samples recorded/);
	await view.click("Swap records");
	assert.match(view.text(), /Elapsed change -79\.78 ms.*Execution change -0\.275 ms.*Other elapsed change -79\.505 ms/);
	await view.click("Reset");
	assert.match(view.text(), /Elapsed change \+79\.78 ms/);
});

test("Performance ranks the longest stage and equal-tick changes separately and preserves zero", async t => {
	const props = pair();
	const slow = { ...inventories, stage: "serialization", id: "serialization", owner: "source-lua", startMs: 0, endMs: 500, executionMs: 400, ticksElapsed: 0 };
	props.state.logDetails.selected.summary.timing.records.push(slow);
	props.state.logDetails.prior.summary.timing.records.push({ ...slow, clockId: "prior", endMs: 900, ticksElapsed: 1 });
	const view = await performancePage(t, props);
	const top = () => view.find(p => p.className === "se-rank-grid");
	assert.match(view.text(), /Inventory restoration/);
	assert.match(top().textContent, /serialization/);
	await view.settle(() => top().props.onClick());
	assert.match(view.text(), /Serialization.*Tick intervals 0.*Different tick counts/);
	await selectMeasure(view, "Rank stages by", "equal");
	assert.match(top().textContent, /inventories/);
	await view.settle(() => top().props.onClick());
	assert.match(view.text(), /Inventory restoration.*Same tick count/);
});

test("no comparison from a different instance, ambiguous stage, failed fetch, expired detail or unknown clock", async t => {
	const props = pair();
	let failed = true;
	props.plugin.loadTransactionLog = async id => { if (id === "prior" && failed) throw Error("unreachable"); };
	const view = await performancePage(t, props);
	assert.match(view.text(), /unreachable/);
	assert.doesNotMatch(view.text(), /Elapsed change/);
	failed = false;
	await view.click("Retry A");
	assert.match(view.text(), /Elapsed change/);
	for (const [other, reason] of [
		[pair(inventories, [{ ...prior, instanceId: 2 }]), /No matching baseline/],
		[pair(inventories, [prior, { ...prior, clockId: "retry" }]), /Several baseline stages/],
		[pair(inventories, [{ ...prior, endMs: null }]), /No completed Lua stages/],
	]) {
		await view.update({ state: other.state });
		assert.match(view.text(), reason);
		assert.doesNotMatch(view.text(), /Elapsed change|Same tick count/);
	}
	const expired = pair();
	expired.state.logDetails.prior.detailRetained = false;
	await view.update({ state: expired.state });
	assert.match(view.text(), /Detailed evidence expired/);
	assert.doesNotMatch(view.text(), /Elapsed change/);
	await view.update(pair({ ...inventories, ticksElapsed: undefined, batchCount: undefined, workTicks: undefined }));
	assert.match(view.text(), /Tick difference Unknown.*Tick intervals Unknown.*Tick comparison unavailable/);
	assert.doesNotMatch(view.text(), /Same tick count/);
});

test("batch gaps require complete same-clock samples and do not invent a reason for a pause", async t => {
	const stage = { ...inventories, startMs: 0, endMs: 10, executionMs: 4, batchCount: 2 };
	const sample = (batch, startMs) => ({ ...stage, id: "batch-" + batch, batch, startMs, endMs: startMs + 2, executionMs: 2 });
	const measured = extras => {
		const props = pair(stage);
		props.state.logDetails.selected.summary.timing.records.push(sample(1, 0), ...extras);
		return props;
	};
	const view = await performancePage(t, measured([{ ...sample(2, 8), clockId: "unrelated" }]));
	assert.match(view.text(), /Gaps unknown/);
	await view.update(measured([sample(2, 1)]));
	assert.match(view.text(), /Gaps unknown/);
	await view.update(measured([sample(2, 8)]));
	assert.match(view.text(), /6 ms between batches.*6 ms after batch 1/);
	assert.match(view.text(), /cause is unknown/);
});
