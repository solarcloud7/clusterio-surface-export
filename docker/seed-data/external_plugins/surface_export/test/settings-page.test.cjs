"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startPage } = require("./page-harness.cjs");
const { plugin } = require("../dist/node/index.js");
const { InstanceConfig, ControllerConfig } = require("@clusterio/lib");
let page;
before(async () => {
	page = await startPage();
	Object.assign(InstanceConfig.fieldDefinitions, plugin.instanceConfigFields);
	Object.assign(ControllerConfig.fieldDefinitions, plugin.controllerConfigFields);
});
after(() => page.close());

const field = "surface_export.profile_batches";
const defaults = defs => Object.fromEntries(Object.entries(defs).map(([key, def]) => [key, def.initialValue]));
const servers = [1, 2].map(instanceId => ({ instanceId, instanceName: "Dev", status: "running", connected: true,
	recovery: { epoch: "abc", mode: "plugin_history", state: "ready" } }));
const state = { liveStatus: "live", tree: { hosts: [{ instances: servers }], unassignedInstances: [] } };

async function open(t, may) {
	const saved = [defaults(plugin.controllerConfigFields), defaults(plugin.instanceConfigFields), defaults(plugin.instanceConfigFields)];
	const writes = [], reads = [];
	const control = { send: async request => {
		const id = request.instanceId ?? 0;
		if (request.constructor.name === "GetRunningSettingsRequest") {
			return { instanceId: id, epoch: "abc", values: { [field]: false } };
		}
		if (request.fields) {
			writes.push(id);
			if (id === 2) throw Error("write rejected");
			for (const [name, value] of Object.entries(request.fields)) saved[id][name] = JSON.parse(value);
			if (id === 1) throw Error("reply lost");
		} else reads.push(id);
		return { ...saved[id] };
	} };
	const view = await page.open(t, "/web/settings/SettingsTab.tsx", { active: true, state }, { control, may });
	const pick = async id => {
		const node = view.find((props, el) => el.nodeName === "BUTTON" && el.textContent.includes("Dev #" + id));
		assert.ok(node);
		await view.settle(() => node.props.onClick());
	};
	const change = async (label, v) => {
		const input = view.find(p => p["aria-label"] === label);
		assert.ok(input);
		await view.settle(() => input.props.onChange(v));
	};
	return { ...view, pick, change, writes, reads, saved };
}

test("review by ID, keep a rejected edit and never repeat a confirmed write", async t => {
	const view = await open(t);
	const { clusterFields, serverFields } = await page.load("/web/settings/settings-model.ts");
	assert.deepEqual(clusterFields.map(f => f.name).sort(), Object.keys(plugin.controllerConfigFields).sort());
	assert.deepEqual(serverFields.map(f => f.name).sort(), Object.keys(plugin.instanceConfigFields).sort());
	for (const f of clusterFields) assert.ok(view.text().includes(f.label), f.label + " missing from " + view.text());
	await view.change("Simultaneous transfers per server", 2);
	for (const id of [1, 2]) {
		await view.pick(id);
		for (const f of serverFields) assert.ok(view.text().includes(f.label), f.label);
		await view.change("Individual batch timings", true);
	}
	assert.match(view.text(), /3 unsaved · 3 targets/);
	await view.click("Review changes");
	assert.match(view.text(), /Off → On/);
	await view.click("Save changes");
	assert.deepEqual(view.writes.sort(), [0, 1, 2]);
	assert.equal(view.saved[1][field], true);
	assert.equal(view.saved[2][field], false);
	assert.match(view.text(), /1 unsaved · 1 target/);
	await view.pick(1);
	assert.match(view.text(), /Saved On Running Off Restart required/);
	await view.update({ state: { ...state, liveStatus: "offline" } });
	assert.match(view.text(), /Saved On Running Unknown/);
	await view.update({ state });
	await view.click("Review changes");
	await view.click("Save changes");
	assert.deepEqual(view.writes, [0, 1, 2, 2]);
	await view.pick(2);
	await view.click("Discard · Dev #2");
	assert.match(view.text(), /No unsaved changes/);
});

test("a number that begins with the saved one can be typed", async t => {
	const view = await open(t);
	const field = () => view.find(p => p["aria-label"] === "Detailed transfer records");
	const before = field(), reads = view.reads.length;
	assert.equal(before.props["data-value"], 100);
	for (const typed of [1, 10, 100]) await view.change("Detailed transfer records", typed);
	assert.match(view.text(), /No unsaved changes/);
	assert.equal(field() === before, true, "the field was replaced, so the next digit went nowhere");
	assert.equal(view.reads.length, reads, "the settings were read again although nobody asked");
	await view.change("Detailed transfer records", 1000);
	assert.match(view.text(), /1 unsaved · 1 target/);
});

test("Profiling settings moves to its switch once for each press", async t => {
	const view = await open(t);
	const profile = () => view.find(p => p["aria-label"] === "Individual batch timings");
	const jumps = [];
	view.find((props, el) => el.nodeName === "ARTICLE").querySelector = () => profile() && { focus: () => jumps.push(profile()) };
	await view.update({ profiling: 1 });
	assert.equal(jumps.length, 1);
	await view.pick(2);
	assert.equal(jumps.length, 1, "another server was chosen, not Profiling settings");
	await view.click("Refresh");
	assert.equal(jumps.length, 1, "the settings were read again, nobody pressed Profiling settings");
	// The settings of this server are known from before. They are read again, and that replaces the switch.
	await view.update({ active: false, profiling: 1 });
	await view.update({ profiling: 2 });
	assert.equal(jumps.length, 2, "the second press");
	assert.equal(jumps[1] === profile(), true, "it moved to a switch that is no longer on the page");
	assert.match(view.text(), /Server · #2/);
});

test("review stops on invalid values and lost permissions", async t => {
	let writable = true;
	const view = await open(t, p => writable || !p.includes("update"));
	await view.change("Detailed transfer records", 5);
	await view.click("Review changes");
	assert.equal(view.button("Save changes").props.disabled, true);
	await view.settle(() => view.button("Cancel").props.onClick());
	await view.change("Detailed transfer records", 55);
	writable = false;
	await view.update({ state });
	assert.match(view.text(), /Read only/);
	await view.click("Review changes");
	assert.equal(view.button("Save changes").props.disabled, true);
	assert.deepEqual(view.writes, []);
});

test("reconcile ambiguous outcomes before retrying, and leave concurrent changes alone", async () => {
	const { saveTarget, initial, edit } = await page.load("/web/settings/settings-model.ts");
	const snapshot = n => ({ saved: { limit: n }, writable: ["limit"] });
	const draft = edit(initial(snapshot(1)), "limit", 2);
	let reads = 0, writes = 0;
	const uncertain = await saveTarget(draft, async () => {
		if (++reads > 1) throw Error("disconnected");
		return snapshot(1);
	}, async () => { writes++; });
	assert.equal(uncertain.unconfirmed, true);
	const checked = await saveTarget(uncertain, async () => snapshot(2), async () => { writes++; });
	assert.deepEqual(checked.edits, {});
	assert.equal(writes, 1);
	const conflict = await saveTarget(draft, async () => snapshot(3), async () => { writes++; });
	assert.match(conflict.problem, /changed/);
	assert.equal(writes, 1);
});
