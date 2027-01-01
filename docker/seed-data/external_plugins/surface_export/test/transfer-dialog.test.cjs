"use strict";

// The transfer dialog says why a transfer did not start, or that nobody knows, where the administrator can act on it.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { InternalServerError, PermissionError, SessionLost } = require("@clusterio/lib");
const { sendFromPage, transferCluster } = require("./controller-harness.cjs");
const { startPage } = require("./page-harness.cjs");

let page;
before(async () => { page = await startPage(); });
after(() => page?.close());

const START = "Start Transfer";
const ship = platformIndex => ({ instanceId: 1, instanceName: "server 1", platformIndex, platformUid: `boot:${platformIndex}`, platformName: `ship ${platformIndex}`, forceName: "player" });
const at = (instanceId, instanceName) => ({ instanceId, instanceName, connected: true, status: "running", platforms: [] });
const state = { canViewLogs: true, tree: { hosts: [], unassignedInstances: [at(1, "server 1"), at(2, "server 2")], fileProblems: [] } };
const words = node => (Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : node == null || node === false ? "" : String(node));

/** The dialog for ship 3 with server 2 as its destination. Like the map, it shows no platform any more once it is closed. */
async function dialog(t, plugin, source = ship(3)) {
	let shown, closed = 0, open = true;
	const props = { source, presetTargetInstanceId: 2, plugin, state, onClose: () => { closed++; open = false; } };
	shown = await page.open(t, "/web/shared/TransferModal.tsx", props);
	const choose = (label, value) => shown.settle(() => shown.find(entry => entry["aria-label"] === label).props.onChange(value));
	const show = next => shown.update({ source: next });
	const problem = () => {
		const found = shown.find(entry => entry["data-testid"] === "transfer-problem");
		return found && { type: found.props["data-type"], text: found.textContent.replaceAll(/\s+/g, " ").trim(), href: found.all().find(node => node.props.href)?.props.href };
	};
	return { ...shown, closed: () => closed, isOpen: () => open, choose, show, problem };
}
/** A plugin whose answer the test gives when it wants to. */
function waiting() {
	const answers = [];
	return { answers, startTransfer: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) };
}

test("a place that the destination has not unlocked is refused in the dialog, and another place can be chosen there", async t => {
	const { world, start } = await transferCluster(t);
	world.locations = [{ name: "solar-system-edge", unlocked: false, planet: false }];
	const controller = await start();
	const shown = await dialog(t, await page.connect(t, controller));
	await shown.choose("Destination location", "solar-system-edge");
	await shown.click(START);
	const { type, text } = shown.problem();
	assert.equal(type, "error");
	assert.match(text, /did not start.*"solar-system-edge" is not unlocked on server "server 2".*Choose another place.*Nothing was locked/);
	assert.equal(shown.isOpen(), true);
	assert.deepEqual(shown.said, []);

	await shown.choose("Destination location", "nauvis");
	assert.equal(shown.problem(), undefined, "the refusal of another place is still shown");
	await shown.click(START);
	assert.equal(shown.closed(), 1);
	assert.equal(controller.plugin.orchestrator.requestQueue.entries.size, 1);
	assert.deepEqual(shown.said, []);
});

test("a ship that may not leave is refused in the dialog with the reason of the game", async t => {
	const { world, start } = await transferCluster(t);
	world.refusal = "Platform 'ship 3' is flying. Wait until it has stopped.";
	const shown = await dialog(t, await page.connect(t, await start()));
	await shown.click(START);
	assert.match(shown.problem().text, /did not start.*is flying\. Wait until it has stopped/);
	assert.equal(shown.isOpen(), true);
	assert.equal(shown.button(START).props.disabled, false);
});

test("a lost answer says that the result is unknown and where to look, and a missing permission does not", async t => {
	for (const [error, type, text] of [[new SessionLost("Session Lost"), "warning", /unknown whether the transfer to server 2 started.*answer of the controller was lost.*Look on the map/],
		[new InternalServerError("Cannot read properties of undefined"), "warning", /unknown whether the transfer to server 2 started.*controller had a problem.*Look on the map/],
		[new PermissionError("Permission denied"), "error", /did not start.*Permission denied/]]) {
		const shown = await dialog(t, { startTransfer: async () => { throw error; } });
		await shown.click(START);
		const problem = shown.problem();
		assert.equal(problem.type, type);
		assert.match(problem.text, text);
		assert.doesNotMatch(problem.text, /Cannot read|Session/, "the raw error belongs in the log");
		assert.equal(problem.href, type === "warning" ? "/surface-export?tab=logs&platform=ship%203" : undefined);
	}
});

test("trying again after a lost answer does not send the platform twice", async t => {
	const { start } = await transferCluster(t);
	const controller = await start(), plugin = await page.connect(t, controller);
	let lost = true;
	const shown = await dialog(t, { startTransfer: async payload => {
		const answer = await plugin.startTransfer(payload);
		if (lost) { lost = false; throw new SessionLost("Session Lost"); }
		return answer;
	} });
	await shown.click(START);
	assert.match(shown.problem().text, /unknown/);
	await shown.click(START);
	assert.equal(shown.closed(), 1);
	assert.equal(controller.plugin.orchestrator.requestQueue.entries.size, 1);
	assert.equal([...controller.plugin.activeTransfers.values()].filter(operation => operation.platformIndex === 3).length, 1);
	await sendFromPage(controller, "1:job");
	assert.equal([...controller.plugin.activeTransfers.values()].filter(operation => operation.platformIndex === 3).length, 1);
});

test("an answer that comes after the dialog was closed is still told, and never in the dialog of another platform", async t => {
	const plugin = waiting();
	const shown = await dialog(t, plugin);
	const press = () => shown.settle(() => { void shown.button(START).props.onClick(); });
	await press();
	assert.match(shown.text(), /Starting transfer.*You can close this window/);
	assert.equal(shown.closed(), 0);
	await shown.show(null);
	await shown.show(ship(4));
	await shown.settle(() => plugin.answers[0].resolve({ success: false, error: "ship 3 is flying." }));
	assert.equal(shown.problem(), undefined, "ship 4 was called refused");
	assert.equal(shown.said.length, 1);
	assert.equal(shown.said[0].level, "error");
	assert.match(words(shown.said[0].content), /^ship 3: The transfer did not start\. ship 3 is flying\.$/);

	await press();
	await shown.show(ship(5));
	await shown.settle(() => plugin.answers[1].resolve({ success: true }));
	assert.equal(shown.closed(), 0, "the accepted transfer of ship 4 closed the dialog of ship 5");
});

test("an answer that comes after somebody left the page with the open dialog is still told", async t => {
	for (const [answer, level, text] of [[({ resolve }) => resolve({ success: false, error: "ship 3 is flying." }), "error", /^ship 3: The transfer did not start\. ship 3 is flying\.$/],
		[({ reject }) => reject(new SessionLost("Session Lost")), "warning", /^ship 3: It is unknown whether the transfer to server 2 started/]]) {
		const plugin = waiting();
		const shown = await dialog(t, plugin);
		await shown.settle(() => { void shown.button(START).props.onClick(); });
		await shown.leave();
		await shown.settle(() => answer(plugin.answers[0]));
		assert.equal(shown.said.length, 1, "nobody was told");
		assert.equal(shown.said[0].level, level);
		assert.match(words(shown.said[0].content), text);
	}
});

test("a second press on Start before the answer sends nothing more", async t => {
	const plugin = waiting();
	const shown = await dialog(t, plugin);
	const { onClick } = shown.button(START).props;
	await shown.settle(() => { void onClick(); void onClick(); });
	assert.equal(plugin.answers.length, 1);
	assert.ok(shown.button("Starting transfer…").props.disabled);
});

test("a platform that the page cannot identify is not sent and not called unknown", async t => {
	const plugin = waiting();
	const shown = await dialog(t, plugin, { ...ship(3), platformUid: null });
	await shown.click(START);
	assert.equal(plugin.answers.length, 0);
	assert.match(shown.problem().text, /did not start.*Reload the page/);
});
