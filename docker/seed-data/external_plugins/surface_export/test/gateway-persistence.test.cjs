"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { GatewayConfig } = require("../dist/node/lib/gateway-config");
const { GatewayLinks, GATEWAY_LINKS_FILENAME } = require("../dist/node/lib/gateway-links");
const { setOutputFileWriterForTest } = require("../dist/node/lib/persist-queue");
const { mayReach } = require("../dist/node/shared/gateway-links");
const { ONE_GATE_NAME } = require("../dist/node/messages");

const target = (id, gateway = ONE_GATE_NAME) => ({ targetInstanceId: id, targetGateway: gateway });
const link = (...pairs) => ({ link: pairs, unlink: [] });
const unlink = (...pairs) => ({ link: [], unlink: pairs });

async function fixture(t, { bytes, instances = [1, 2, 3] } = {}) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-persistence-"));
	t.after(() => fs.rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, GATEWAY_LINKS_FILENAME);
	if (bytes !== undefined) await fs.writeFile(file, bytes);
	const logs = [];
	const logger = Object.fromEntries(["info", "warn", "error", "verbose"].map(level => [level, message => logs.push({ level, message })]));
	const links = new GatewayLinks(logger);
	await links.load(file);
	const instance = id => ({ id, config: { get: key => key === "instance.name" ? `fact${id}` : undefined } });
	const controller = {
		config: { get: () => undefined },
		instances: new Map(instances.map(id => [id, instance(id)])),
		hosts: new Map(),
		async sendTo() { return { success: true }; },
	};
	const plugin = new GatewayConfig(controller, logger, { isInstanceOnline: () => true, resolveInstanceName: id => `fact${id}` }, undefined, links);
	const pushes = [];
	plugin.pushGatewayConfigToInstance = async id => {
		pushes.push({ id, links: links.pairs() });
		return null;
	};
	return { plugin, links, file, logs, pushes, controller, logger };
}

async function hubTargets(plugin, instanceId) {
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId });
	return view.gateways.find(gateway => gateway.gatewayName === ONE_GATE_NAME).targets.map(entry => entry.instanceId);
}

function pauseNextWrite(t, failure = null) {
	let enter;
	let release;
	const entered = new Promise(resolve => { enter = resolve; });
	const released = new Promise(resolve => { release = resolve; });
	let first = true;
	setOutputFileWriterForTest(async (file, data) => {
		if (first) {
			first = false;
			enter();
			await released;
			if (failure) throw new Error(failure);
		}
		await fs.writeFile(file, data);
	});
	t.after(() => setOutputFileWriterForTest(null));
	return { entered, release };
}

const readFile = async file => JSON.parse(await fs.readFile(file, "utf8"));

test("a cluster without a link file has no links: no server is offered and a direct transfer is refused", async t => {
	const { plugin, links } = await fixture(t);
	assert.equal(links.loadError, null);
	assert.deepEqual(await hubTargets(plugin, 1), []);
	assert.equal(plugin.mayReach(1, 2), false);
	assert.match(plugin.transferRefusal(1, 2, null), /fact1 \(instance 1\) is not linked to fact2 \(instance 2\)/);
	assert.deepEqual((await plugin.handleGetGatewaysRequest({})).links, []);
});

test("one link works both ways, is written once and pushes the Gateway config to both servers", async t => {
	const { plugin, links, file, pushes } = await fixture(t);
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(link([2, 1])), { success: true });
	assert.equal(plugin.mayReach(1, 2), true);
	assert.equal(plugin.mayReach(2, 1), true, "linking 2 to 1 lets 1 reach 2 as well");
	assert.equal(plugin.transferRefusal(2, 1, null), null);
	assert.deepEqual(await hubTargets(plugin, 1), [2]);
	assert.deepEqual(await hubTargets(plugin, 2), [1]);
	assert.deepEqual(await hubTargets(plugin, 3), [], "an unlinked server is offered nothing");
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2]] });
	assert.deepEqual(pushes.map(push => push.id), [1, 2]);
	assert.deepEqual(pushes[0].links, [[1, 2]], "the push carries the saved link");
	assert.deepEqual((await plugin.handleGetGatewaysRequest({})).links, [[1, 2]]);
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(link([1, 2])), { success: true });
	assert.deepEqual(links.pairs(), [[1, 2]], "linking the same servers the other way round adds no second pair");
	assert.equal(pushes.length, 2, "an unchanged link pushes nothing");
});

test("unlinking removes both directions and pushes the Gateway config to both servers", async t => {
	const { plugin, file, pushes } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 2], [1, 3]));
	pushes.length = 0;
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(unlink([2, 1])), { success: true });
	assert.equal(plugin.mayReach(1, 2), false);
	assert.equal(plugin.mayReach(2, 1), false);
	assert.deepEqual(await hubTargets(plugin, 1), [3]);
	assert.deepEqual(await hubTargets(plugin, 2), []);
	assert.deepEqual(pushes.map(push => push.id), [1, 2]);
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 3]] });
});

test("a Gateway reaches only the servers it is linked to directly, never through another server", async t => {
	const { plugin } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 2], [2, 3]));
	assert.deepEqual(await hubTargets(plugin, 1), [2], "3 is linked to 2, not to 1, so 1 is not offered 3");
	assert.deepEqual(await hubTargets(plugin, 2), [1, 3]);
	assert.deepEqual(await hubTargets(plugin, 3), [2]);
	assert.equal(plugin.mayReach(1, 3), false);
	assert.match(plugin.transferRefusal(1, 3, null), /is not linked/);
	assert.equal(mayReach([[1, 2], [2, 3]], 1, 3), false);
});

test("the Gateway names the planets only unlinked servers have, so a route can say no linked server has them", async t => {
	const { plugin } = await fixture(t);
	plugin.recordAppliedPlanets(1, ["nauvis"]);
	plugin.recordAppliedPlanets(2, ["vulcanus"]);
	plugin.recordAppliedPlanets(3, ["gleba", "vulcanus"]);
	const hub = async id => (await plugin.handleGetGatewayConfigRequest({ instanceId: id })).gateways.find(gateway => gateway.gatewayName === ONE_GATE_NAME);
	assert.deepEqual((await hub(1)).unlinkedPlanets, ["gleba", "vulcanus"]);
	await plugin.handleSetGatewayLinkRequest(link([1, 2]));
	assert.deepEqual((await hub(1)).targets.map(target => target.instanceId), [2]);
	assert.deepEqual((await hub(1)).unlinkedPlanets, ["gleba", "vulcanus"], "a planet on a linked and an unlinked server is listed for both");
	assert.deepEqual((await hub(2)).unlinkedPlanets, ["gleba", "vulcanus"], "server 2 is not linked to 3, so 3's planets are listed");
	await plugin.handleSetGatewayLinkRequest(link([1, 3]));
	assert.equal((await hub(1)).unlinkedPlanets, undefined, "a server linked to every other has no unlinked planets");
});

for (const [label, request, pattern] of [
	["a self-link", link([2, 2]), /cannot be linked to itself/],
	["an unknown instance", link([1, 9]), /Unknown instance 9/],
	["an empty request", { link: [], unlink: [] }, /No links/],
	["a pair linked and unlinked at once", { link: [[1, 2]], unlink: [[2, 1]] }, /both linked and unlinked/],
	["a malformed pair", link([1, "x"]), /Invalid instance pair/],
]) {
	test(`${label} is refused and nothing is written or pushed`, async t => {
		const { plugin, links, file, pushes } = await fixture(t);
		const result = await plugin.handleSetGatewayLinkRequest(request);
		assert.equal(result.success, false);
		assert.match(result.error, pattern);
		assert.deepEqual(links.pairs(), []);
		assert.deepEqual(pushes, []);
		await assert.rejects(fs.readFile(file), { code: "ENOENT" });
	});
}

test("a failed write keeps the previous links in effect and pushes nothing", async t => {
	const { plugin, links, file, pushes } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 2]));
	pushes.length = 0;
	const paused = pauseNextWrite(t, "disk full");
	const saving = plugin.handleSetGatewayLinkRequest(link([1, 3]));
	await paused.entered;
	assert.deepEqual(links.pairs(), [[1, 2]], "a link is not in effect while its write is pending");
	paused.release();
	const result = await saving;
	assert.equal(result.success, false);
	assert.match(result.error, /could not be written to disk \(disk full\)/);
	assert.deepEqual(links.pairs(), [[1, 2]]);
	assert.deepEqual(pushes, []);
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2]] });
});

test("overlapping requests are applied in order and a failed one does not leak into the next", async t => {
	const { plugin, links, file, pushes } = await fixture(t);
	const paused = pauseNextWrite(t, "disk full");
	const first = plugin.handleSetGatewayLinkRequest(link([1, 2]));
	await paused.entered;
	const second = plugin.handleSetGatewayLinkRequest(link([2, 3]));
	paused.release();
	assert.equal((await first).success, false);
	assert.deepEqual(await second, { success: true });
	assert.deepEqual(links.pairs(), [[2, 3]]);
	assert.deepEqual(await readFile(file), { version: 2, links: [[2, 3]] });
	assert.deepEqual(pushes.map(push => push.id), [2, 3]);
});

test("overlapping successful requests both persist", async t => {
	const { plugin, links, file } = await fixture(t);
	const paused = pauseNextWrite(t);
	const first = plugin.handleSetGatewayLinkRequest(link([1, 2]));
	await paused.entered;
	const second = plugin.handleSetGatewayLinkRequest(link([1, 3]));
	paused.release();
	assert.deepEqual(await Promise.all([first, second]), [{ success: true }, { success: true }]);
	assert.deepEqual(links.pairs(), [[1, 2], [1, 3]]);
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2], [1, 3]] });
});

for (const [label, bytes] of [
	["invalid JSON", "{broken"],
	["wrong root shape", "{}"],
	["malformed one-way entry", JSON.stringify([[`1:${ONE_GATE_NAME}`, [target(2)]], null])],
	["invalid one-way target", JSON.stringify([[`1:${ONE_GATE_NAME}`, [null]]])],
	["a pair in the wrong order", JSON.stringify({ version: 2, links: [[2, 1]] })],
	["a pair listed twice", JSON.stringify({ version: 2, links: [[1, 2], [1, 2]] })],
	["an unknown version", JSON.stringify({ version: 3, links: [] })],
]) {
	test(`${label}: no Gateway reaches another server, links cannot change and the file is kept`, async t => {
		const { plugin, links, file, pushes } = await fixture(t, { bytes });
		assert.ok(links.loadError);
		assert.match(links.loadError, /coloured portals still lead to their servers/);
		assert.deepEqual(links.pairs(), []);
		assert.deepEqual(await hubTargets(plugin, 1), []);
		assert.match(plugin.transferRefusal(1, 2, null), /through its Gateway while the gateway links are unreadable; only the coloured portal that leads to a server still reaches it/);
		const portal = `surfexp_gateway_${plugin.portalOf(2).slot}`;
		assert.equal(plugin.transferRefusal(1, 2, portal), null, "the portal that leads to instance 2 still works, as the refusal says");
		assert.match(plugin.transferRefusal(1, 3, portal), /unreadable/, "a portal leads only to its own server");
		const listing = await plugin.handleGetGatewaysRequest({});
		assert.equal(listing.linkError, links.loadError);
		const result = await plugin.handleSetGatewayLinkRequest(link([1, 2]));
		assert.equal(result.success, false);
		assert.match(result.error, /unreadable/);
		assert.equal(await fs.readFile(file, "utf8"), bytes);
		assert.deepEqual(pushes, []);
	});
}

test("a file of one-way links is read as pairs without being rewritten, and unreadable entries survive the first change", async t => {
	const ignored = [
		[`1:surfexp_gateway_1`, [target(3, "surfexp_gateway_1")]],
		[ONE_GATE_NAME, [target(3)]],
		["surfexp_gateway_2", [target(2, "surfexp_gateway_2")]],
	];
	const bytes = JSON.stringify([
		[`1:${ONE_GATE_NAME}`, [target(2), target(3, "surfexp_gateway_2"), target(1)]],
		[`2:${ONE_GATE_NAME}`, [target(1)]],
		...ignored,
	]);
	const { plugin, links, file, logs, logger } = await fixture(t, { bytes });
	assert.equal(links.loadError, null);
	assert.deepEqual(links.pairs(), [[1, 2], [1, 3]], "each one-way Gateway link becomes a pair; a link to itself is dropped");
	assert.equal(plugin.mayReach(3, 1), true, "a one-way link now also works in reverse");
	assert.equal(await fs.readFile(file, "utf8"), bytes, "loading does not rewrite the file");
	assert.deepEqual(logs.filter(log => log.level === "warn").map(log => /'([^']+)'/.exec(log.message)[1]),
		["1:surfexp_gateway_1", ONE_GATE_NAME, "surfexp_gateway_2"], "each entry that is not one server's Gateway link is reported");
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(link([2, 3])), { success: true });
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2], [1, 3], [2, 3]], ignored });
	const reloaded = new GatewayLinks(logger);
	await reloaded.load(file);
	assert.deepEqual(reloaded.pairs(), [[1, 2], [1, 3], [2, 3]]);
	const again = new GatewayConfig(plugin.controller, logger, { isInstanceOnline: () => true, resolveInstanceName: () => null }, undefined, reloaded);
	again.pushGatewayConfigToInstance = async () => null;
	assert.deepEqual(await again.handleSetGatewayLinkRequest(unlink([1, 3])), { success: true });
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2], [2, 3]], ignored }, "unread entries are carried through every write");
});

test("a push failure reports the saved change and a later change still works", async t => {
	const { plugin, links } = await fixture(t);
	plugin.pushGatewayConfigToInstance = async id => id === 2 ? "instance disconnected" : null;
	const result = await plugin.handleSetGatewayLinkRequest(link([1, 2]));
	assert.equal(result.success, true);
	assert.match(result.error, /Saved, but still running the previous gateway config: instance 2 \(instance disconnected\)/);
	plugin.pushGatewayConfigToInstance = async () => null;
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(link([1, 3])), { success: true });
	assert.deepEqual(links.pairs(), [[1, 2], [1, 3]]);
});

test("deleting a server removes its links, so a server that reuses its id starts unlinked", async t => {
	const { plugin, links, file, controller, pushes } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 3], [2, 3], [1, 2]));
	pushes.length = 0;
	controller.instances.get(3).isDeleted = true;
	assert.deepEqual(await plugin.forgetDeletedInstance(3), [[1, 3], [2, 3]]);
	assert.deepEqual(links.pairs(), [[1, 2]]);
	assert.deepEqual(await readFile(file), { version: 2, links: [[1, 2]] });
	assert.deepEqual(await plugin.forgetDeletedInstance(3), [], "a second deletion signal changes nothing");
	controller.instances.get(3).isDeleted = false;
	assert.equal(plugin.mayReach(1, 3), false, "a reused id is not linked");
	assert.deepEqual(await hubTargets(plugin, 1), [2]);
});

test("a deleted server's links stay stored when the file cannot be written, and still offer nothing", async t => {
	const { plugin, links, controller, logs } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 3]));
	controller.instances.get(3).isDeleted = true;
	const paused = pauseNextWrite(t, "disk full");
	const forgetting = plugin.forgetDeletedInstance(3);
	await paused.entered;
	paused.release();
	assert.deepEqual(await forgetting, []);
	assert.deepEqual(links.pairs(), [[1, 3]]);
	assert.deepEqual(await hubTargets(plugin, 1), []);
	assert.ok(logs.some(log => log.level === "error" && /deleted instance 3 could not be removed/.test(log.message)));
});

test("a server whose plugin is off cannot be linked, with the message portals use", async t => {
	const { plugin, links, controller, pushes } = await fixture(t);
	const config = controller.instances.get(2).config;
	controller.instances.get(2).config = { get: key => key === "surface_export.load_plugin" ? false : config.get(key) };
	const result = await plugin.handleSetGatewayLinkRequest(link([1, 2]));
	assert.equal(result.success, false);
	assert.equal(result.error, "Instance '2' does not load the surface_export plugin, so it cannot be linked");
	assert.deepEqual(links.pairs(), []);
	assert.deepEqual(pushes, []);
	await assert.rejects(plugin.handleSetPortalRequest({ action: "assign", portal: "blue", instance: "2" }), /does not load the surface_export plugin, so it cannot hold a portal/);
});

test("a link to a deleted server stays stored but is not offered, and can still be removed", async t => {
	const { plugin, links, controller } = await fixture(t);
	await plugin.handleSetGatewayLinkRequest(link([1, 3]));
	controller.instances.get(3).isDeleted = true;
	assert.deepEqual(await hubTargets(plugin, 1), []);
	assert.deepEqual(links.pairs(), [[1, 3]]);
	assert.match((await plugin.handleSetGatewayLinkRequest(link([1, 3]))).error, /Unknown instance 3/, "a deleted server cannot be linked");
	assert.deepEqual(await plugin.handleSetGatewayLinkRequest(unlink([1, 3])), { success: true });
	assert.deepEqual(links.pairs(), []);
});

test("a transfer through the coloured portal that leads to a server needs no link; any other route does", async t => {
	const { plugin } = await fixture(t, { instances: [1, 2, 3, 4, 5] });
	await plugin.handleSetGatewayLinkRequest(link([1, 2]));
	assert.equal(plugin.transferRefusal(1, 2, null), null);
	const portal = `surfexp_gateway_${plugin.portalOf(3).slot}`;
	assert.equal(plugin.transferRefusal(1, 3, portal), null, "the portal that leads to instance 3");
	assert.match(plugin.transferRefusal(1, 3, null), /is not linked/, "a Gateway or command transfer needs a link");
	assert.match(plugin.transferRefusal(1, 3, `surfexp_gateway_${plugin.portalOf(4).slot}`), /is not linked/, "another server's portal does not lead to instance 3");
	assert.match(plugin.transferRefusal(1, 3, "vulcanus"), /is not linked/, "a planet route goes through the Gateway");
	assert.match(plugin.transferRefusal(3, 3, portal), /is not linked/, "a server's own portal leads nowhere");
	assert.equal(plugin.portalOf(5), null, "a fifth server holds no colour");
	assert.match(plugin.transferRefusal(1, 5, null), /fact1 \(instance 1\) is not linked to fact5 \(instance 5\)/);
	assert.deepEqual(await hubTargets(plugin, 1), [2], "portals do not add Gateway targets");
});
