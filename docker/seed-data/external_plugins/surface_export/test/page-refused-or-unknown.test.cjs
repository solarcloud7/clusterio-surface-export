"use strict";

// The page says "refused" only for a refusal. A lost answer and a problem of the controller have their own words and their own next step.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { InternalServerError, PermissionError, SessionLost } = require("@clusterio/lib");
const { startPage } = require("./page-harness.cjs");
const { resolutionActions } = require("../dist/node/shared/lineage-resolution.js");

let page;
before(async () => { page = await startPage(); });
after(() => page?.close());

const server = (instanceId, instanceName) => ({ instanceId, instanceName, connected: true, status: "running", platforms: [], planets: [] });
const tree = { forceName: "player", hosts: [{ hostId: 1, hostName: "host", connected: true, instances: [server(1, "Nauvis"), server(2, "Vulcanus"), server(3, "Gleba")] }],
	unassignedInstances: [], fileProblems: [], revision: 1, generatedAt: 1 };
const REQUEST = "11111111-2222-4333-8444-555555555555";
const copy = (extra = {}) => ({ instanceId: 1, platformIndex: 3, platformUid: "boot:15", platformName: "Iron hauler", forceName: "player", state: "quarantine",
	storedReason: "duplicate", liveVerdict: "duplicate", lineage: "lineage:e:1", generation: 1, holderInstanceId: 2, holderGeneration: 2, holderPassengers: 0,
	holderPresence: "present", holderPlatformName: "Iron hauler", holderLastTransferId: null, lastTransferId: null, ownerJobId: null, retiredExportId: null, passengers: 0,
	...resolutionActions("duplicate", "quarantine"), hints: {}, resolution: null, ...extra });
const resolving = copy({ actions: [], resolution: { requestId: REQUEST, action: "keep_other", step: "snapshot", status: "in_progress", error: null,
	instanceId: 1, platformIndex: 3, platformUid: "boot:15" } });

/** Opens the list of quarantined copies. `answer` is what the controller replies, or throws. */
async function quarantine(t, conflict, answer) {
	let reads = 0;
	const shown = await page.open(t, "/web/gateway/QuarantinedPlatforms.tsx", {
		plugin: { resolvePlatformLineage: answer, abandonPlatformResolution: answer }, state: { tree },
		view: { conflicts: [conflict], unavailable: [], error: null, busy: false, setBusy() {}, refresh: async () => { reads++; } },
	});
	return { ...shown, reads: () => reads, delete: async () => { await shown.click("Delete"); await shown.settle(() => shown.questions.at(-1).onOk()); } };
}
const only = said => { assert.equal(said.length, 1, JSON.stringify(said)); return said[0]; };

test("a refused deletion is called refused, with the reason", async t => {
	const shown = await quarantine(t, copy(), async () => ({ success: false, refused: true, error: "The other copy changed; refresh and choose again" }));
	await shown.delete();
	const { level, content } = only(shown.said);
	assert.equal(level, "error");
	assert.match(content, /Delete Nauvis's copy of Iron hauler: refused\. The other copy changed/);
	assert.equal(shown.reads(), 1, "the list was not read again");
});

test("a problem of the controller is not called refused, and its text about Retry is shown", async t => {
	const error = "The controller had a problem, and its log has the details. Retry continues the same step.";
	const shown = await quarantine(t, resolving, async () => ({ success: false, status: "in_progress", step: "snapshot", error }));
	await shown.click("Retry");
	const { level, content } = only(shown.said);
	assert.equal(level, "warning");
	assert.ok(content.includes(error));
	assert.doesNotMatch(content, /refused/i);
});

test("a deletion that failed is called failed", async t => {
	const shown = await quarantine(t, copy(), async () => ({ success: false, status: "failed", step: "failed", error: "The snapshot failed; nothing was deleted" }));
	await shown.delete();
	const { level, content } = only(shown.said);
	assert.equal(level, "error");
	assert.match(content, /: failed\. The snapshot failed/);
	assert.doesNotMatch(content, /refused/i);
});

for (const [what, button] of [["deletion", "Retry"], ["abandon", "Abandon"]]) {
	test(`${what}: a missing permission, a problem of the controller and a lost answer read differently`, async t => {
		const texts = [];
		for (const error of [new PermissionError("Permission denied"), new InternalServerError("Cannot read properties of undefined"), new SessionLost("Session Closed")]) {
			const shown = await quarantine(t, resolving, async () => { throw error; });
			await shown.click(button);
			texts.push(only(shown.said));
			assert.doesNotMatch(texts.at(-1).content, /Cannot read/, "the raw error belongs in the log");
		}
		const [denied, broken, lost] = texts;
		assert.match(denied.content, /refused.*Permission denied/);
		assert.equal(denied.level, "error");
		assert.match(broken.content, /controller had a problem/);
		assert.doesNotMatch(broken.content, /refused|no reply/i);
		assert.match(lost.content, /no reply/);
		assert.doesNotMatch(lost.content, /refused/i);
	});
}

const GATE = { sourceHandle: "s:surfexp_gateway_hub", targetHandle: "t:surfexp_gateway_hub" };
/** Opens the Gateways tab. `links` answers each reading of the links and `save` the saving. */
async function gateways(t, { links, save, state = {}, refreshSnapshots = async () => {} }) {
	const asked = { links: 0, snapshots: 0, saved: [] };
	const shown = await page.open(t, "/web/gateway/GatewayCanvas.tsx", {
		plugin: {
			getGatewayLinks: async () => links(++asked.links),
			setGatewayLinks: async change => { asked.saved.push(change); return save(change); },
			refreshSnapshots: async () => { asked.snapshots++; await refreshSnapshots(); },
		},
		state: { tree, transferSummaries: [], loadingTree: false, treeError: null, ...state }, onOpenImport() {},
	});
	return { ...shown, asked, lines: () => shown.canvas.edges.map(edge => edge.id).sort(),
		link: (a, b) => shown.settle(() => shown.canvas.onConnect({ source: `instance:${a}`, target: `instance:${b}`, ...GATE })) };
}

test("after a lost answer to a change of the links the page says that the result is unknown and reads the links again", async t => {
	let kept = [];
	const shown = await gateways(t, { links: async () => ({ links: kept }), save: async ({ link }) => { kept = link; throw new SessionLost("Session Lost"); } });
	await shown.link(1, 2);
	const before = shown.asked.links;
	await shown.click("Save 1 link change");
	const { level, content } = only(shown.said);
	assert.equal(level, "warning");
	assert.match(content, /unknown/);
	assert.doesNotMatch(content, /not saved|refused/i);
	assert.equal(shown.asked.links, before + 1, "the links were not read again");
	assert.ok(!shown.button("Save 1 link change"), "a change that was saved is still offered for saving");
	assert.deepEqual(shown.lines(), ["link:1|2"]);
});

test("a change that was lost before it was saved stays on the page and can be saved again", async t => {
	let attempts = 0;
	const shown = await gateways(t, { links: async () => ({ links: attempts > 1 ? [[1, 2]] : [] }), save: async () => {
		if (++attempts === 1) throw new SessionLost("Session Lost");
		return { success: true };
	} });
	await shown.link(1, 2);
	await shown.click("Save 1 link change");
	await shown.click("Save 1 link change");
	assert.deepEqual(shown.asked.saved, [{ link: [[1, 2]], unlink: [] }, { link: [[1, 2]], unlink: [] }]);
	assert.equal(shown.said.at(-1).level, "success");
});

test("an unexpected error while the links are saved is not called refused or not saved", async t => {
	const shown = await gateways(t, { links: async () => ({ links: [] }), save: async () => { throw new InternalServerError("Cannot read properties of undefined"); } });
	await shown.link(1, 2);
	const before = shown.asked.links;
	await shown.click("Save 1 link change");
	const { content } = only(shown.said);
	assert.match(content, /controller had a problem.*unknown/);
	assert.doesNotMatch(content, /Cannot read|not saved|refused/i);
	assert.equal(shown.asked.links, before + 1);
});

test("a refused change of the links is called not saved, with the reason", async t => {
	for (const save of [async () => ({ success: false, error: "Unknown instance 9" }), async () => { throw new PermissionError("Unknown instance 9"); }]) {
		const shown = await gateways(t, { links: async () => ({ links: [] }), save });
		await shown.link(1, 2);
		await shown.click("Save 1 link change");
		const { level, content } = only(shown.said);
		assert.equal(level, "error");
		assert.match(content, /were not saved.*Unknown instance 9/);
	}
});

test("links that cannot be loaded are not shown as no links, and Try again loads them", async t => {
	const shown = await gateways(t, { links: async reading => { if (reading === 1) throw new SessionLost("Session Lost"); return { links: [[1, 3]] }; } });
	assert.match(shown.text(), /links between the servers could not be loaded/);
	await shown.click("Try again");
	assert.doesNotMatch(shown.text(), /could not be loaded/);
	assert.deepEqual(shown.lines(), ["link:1|3"]);
	assert.equal(shown.asked.snapshots, 0);
});

test("servers that cannot be loaded are not shown as no servers, and Try again loads them", async t => {
	const shown = await gateways(t, { links: async () => ({ links: [] }), state: { tree: null, treeError: "Session Lost" } });
	assert.match(shown.text(), /servers could not be loaded/);
	assert.doesNotMatch(shown.text(), /No instances available/);
	await shown.click("Try again");
	assert.equal(shown.asked.snapshots, 1);
	await shown.update({ state: { tree, transferSummaries: [], loadingTree: false, treeError: null } });
	assert.doesNotMatch(shown.text(), /could not be loaded/);
	assert.deepEqual(shown.canvas.nodes.map(node => node.id).sort(), ["instance:1", "instance:2", "instance:3"]);
});

test("when servers cannot be loaded again, the last known ones stay and are called old", async t => {
	const shown = await gateways(t, { links: async () => ({ links: [[1, 2]] }), state: { treeError: "Session Lost" } });
	assert.match(shown.text(), /servers could not be loaded.*out of date/);
	assert.deepEqual(shown.lines(), ["link:1|2"]);
});

test("a server that waits for the controller is shown as waiting, not as blocked", async t => {
	const at = (instanceId, instanceName, recovery, extra) => ({ ...server(instanceId, instanceName), recovery: { epoch: "boot", notices: [], ...recovery }, ...extra });
	const shown = await page.open(t, "/web/shared/RecoveryWarnings.tsx", { state: { tree: { ...tree, hosts: [], unassignedInstances: [
		at(1, "Nauvis", { state: "reconciling", waitingForController: true }), at(2, "Vulcanus", { state: "blocked", error: "The file is damaged." }),
		at(3, "Gleba", { state: "reconciling" }), at(4, "Fulgora", { state: "reconciling", waitingForController: true }, { connected: false })] } } });
	const alerts = name => { const found = shown.find(props => props["data-testid"] === name); return [found.props["data-type"], found.textContent]; };
	const [type, text] = alerts("recovery-waiting");
	assert.equal(type, "info");
	assert.match(text, /Waiting for the controller · Nauvis.*that the controller has not confirmed stay locked.*by itself/);
	assert.doesNotMatch(text, /blocked|refused|Vulcanus|Gleba|Fulgora/);
	assert.deepEqual([alerts("recovery-blocked")[0], shown.text().match(/recovery blocked/g).length], ["error", 1]);
	assert.doesNotMatch(shown.text(), /Gleba|Fulgora/);
});

test("the settings say that a server waits for the controller", async () => {
	const { appliedMode } = await page.load("/web/settings/SettingsTab.tsx");
	const says = (recovery, extra) => appliedMode({ status: "running", connected: true, recovery, ...extra }, "save_game");
	assert.equal(says({ state: "reconciling", waitingForController: true }), "applied mode unverified · waiting for the controller");
	assert.equal(says({ mode: "plugin_history", state: "reconciling", waitingForController: true }), "Plugin history applied · restart required · waiting for the controller");
	assert.equal(says({ mode: "save_game", state: "blocked" }), "Save game applied · recovery not ready");
	assert.equal(says({ mode: "save_game", state: "ready" }), "Save game applied");
	assert.equal(says({ mode: "save_game", state: "ready" }, { connected: false }), "applied mode unverified");
});
