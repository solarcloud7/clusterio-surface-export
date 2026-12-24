"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Address } = require("@clusterio/lib");
const { ControllerPlugin } = require("../dist/node/controller");
const messages = require("../dist/node/messages");

async function fixture(t, prepare = async () => {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-handlers-"));
	await prepare(dir);
	const handlers = new Map(), warnings = [], sends = [];
	const config = new Map([["controller.database_directory", dir]]);
	const plugin = Object.create(ControllerPlugin.prototype);
	Object.assign(plugin, {
		logger: { info() {}, verbose() {}, audit() {}, warn: x => warnings.push(x), error: x => warnings.push(x) },
		recoveryReservations: new Map(),
		controller: {
			config: {get: key => config.get(key)},
			instances: new Map([1, 2].map(id => [id, {id, status: "running", config: {get: key => key === "instance.name" ? `fact${id}` : key.includes("planet") ? undefined : 1}}])),
			hosts: new Map([[1, {connected: true}]]),
			wsServer: {controlConnections: new Map()},
			handle: (type, handler) => handlers.set(type, handler),
			async sendTo(target, message) {
				assert.equal(this, plugin.controller);
				sends.push({target, message});
				return {success: true};
			},
		},
	});
	t.after(async () => {
		plugin.orchestrator?.stop();
		clearInterval(plugin.recoveryTimer);
		plugin.subscriptions?.treeBroadcastLimiter.cancel();
		await fs.rm(dir, {recursive: true, force: true});
	});
	await plugin.init();
	plugin.platformTree.resolveInstanceName = id => id === 2 ? "Destination" : null;
	return {plugin, config, warnings, sends, dir, call: (type, value) => handlers.get(type)(value, new Address(Address.control, 1))};
}

test("registered gateway handlers offer a linked server with recovery-aware availability", async t => {
	const {plugin, call} = await fixture(t);
	assert.deepEqual((await call(messages.GetGatewayConfigRequest, {instanceId: 1})).gateways[0],
		{gatewayName: messages.ONE_GATE_NAME, targets: []}, "an unlinked server is not offered");
	plugin.recoveryReservations.set(2, {});
	assert.deepEqual(await call(messages.SetGatewayLinkRequest, {link: [[1, 2]], unlink: []}), {success: true});
	const view = await call(messages.GetGatewayConfigRequest, {instanceId: 1});
	assert.deepEqual(view.gateways[0], {gatewayName: messages.ONE_GATE_NAME, targets: [{instanceId: 2, instanceName: "Destination",
		targetGateway: messages.ONE_GATE_NAME, online: false, address: "", planets: []}]}, "the hub offers the linked server, with no planets before it reports what its game applied");
	assert.equal(view.gateways.length, 1, "the Gateway is the only stop that leads to another server");
	assert.deepEqual(view.activeGatewayNames, [messages.ONE_GATE_NAME]);
	assert.deepEqual(view.passengerCarry, {armor: true, inventory: false});
	plugin.recoveryReservations.delete(2);
	const back = await call(messages.GetGatewayConfigRequest, {instanceId: 2});
	assert.deepEqual(back.gateways[0].targets.map(target => [target.instanceId, target.online]), [[1, true]]);
	assert.deepEqual(await call(messages.GetGatewaysRequest, {}), {links: [[1, 2]]});
});

test("a gateway link file left by an older version is read at startup as pairs and not rewritten", async t => {
	const bytes = JSON.stringify([[`1:${messages.ONE_GATE_NAME}`, []], [`2:${messages.ONE_GATE_NAME}`, [{targetInstanceId: 1, targetGateway: messages.ONE_GATE_NAME}]]]);
	const {dir, call} = await fixture(t, dir => fs.writeFile(path.join(dir, "surface_export_gateways.json"), bytes));
	const view = await call(messages.GetGatewayConfigRequest, {instanceId: 1});
	assert.deepEqual(view.gateways[0].targets.map(target => target.instanceId), [2], "the one-way link from 2 to 1 now works both ways");
	assert.deepEqual((await call(messages.GetGatewayConfigRequest, {instanceId: 2})).gateways[0].targets.map(target => target.instanceId), [1]);
	assert.equal(await fs.readFile(path.join(dir, "surface_export_gateways.json"), "utf8"), bytes);
});

test("a link change through the registered handler pushes both servers and rebroadcasts the tree", async t => {
	const {plugin, call, sends, dir} = await fixture(t);
	let broadcasts = 0;
	plugin.subscriptions.queueTreeBroadcast = () => { broadcasts += 1; };
	sends.length = 0;
	assert.deepEqual(await call(messages.SetGatewayLinkRequest, {link: [[2, 1]], unlink: []}), {success: true});
	const pushed = sends.filter(send => send.message instanceof messages.PushGatewayConfigRequest);
	assert.deepEqual(pushed.map(send => [send.target.instanceId, send.message.gateways[0].targets.map(target => target.instanceId)]), [[1, [2]], [2, [1]]]);
	assert.equal(broadcasts, 1);
	assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "surface_export_gateways.json"), "utf8")), {version: 2, links: [[1, 2]]});
	sends.length = 0;
	assert.deepEqual(await call(messages.SetGatewayLinkRequest, {link: [], unlink: [[1, 2]]}), {success: true});
	assert.deepEqual(sends.filter(send => send.message instanceof messages.PushGatewayConfigRequest)
		.map(send => [send.target.instanceId, send.message.gateways[0].targets.length]), [[1, 0], [2, 0]]);
	assert.equal(broadcasts, 2);
});

for (const reply of [new Error("connection lost")]) {
	test(`gateway push ${String(reply?.error || reply)} is reported per instance`, async t => {
		const {plugin} = await fixture(t);
		plugin.controller.sendTo = async () => { if (reply instanceof Error) throw reply; return reply; };
		const results = await plugin.gatewayConfig.pushGatewayConfigToAllSources();
		assert.deepEqual([...results.keys()], [1, 2]);
		for (const error of results.values()) assert.ok(error, "a failed push names its reason");
	});
}

test("shutdown stops an in-flight gateway broadcast and subsequent status changes", async t => {
	const {plugin, sends, warnings} = await fixture(t);
	plugin.startingInstances = new Set();
	plugin.controller.sendTo = async target => {
		sends.push(target.instanceId);
		await plugin.onShutdown();
		throw new Error("Session Closed");
	};
	sends.length = 0;
	warnings.length = 0;
	await plugin.gatewayConfig.pushGatewayConfigToAllSources();
	await plugin.onInstanceStatusChanged({id: 2, status: "unknown"});
	assert.deepEqual(sends, [1], "the broadcast stops at the host being disconnected");
	assert.deepEqual(warnings, []);
});

test("shutdown during a link edit preserves the link and warns about unconfirmed endpoints", async t => {
	const { plugin, call } = await fixture(t);
	const sent = [];
	plugin.controller.sendTo = async (target, message) => {
		if (message instanceof messages.PushGatewayConfigRequest) sent.push(target.instanceId);
		await plugin.onShutdown();
		throw new Error("Session Closed");
	};
	const result = await call(messages.SetGatewayLinkRequest, { link: [[1, 2]] });
	assert.deepEqual(sent, [1]);
	assert.equal(result.success, true);
	assert.match(result.error, /instance 1.*instance 2/i);
	assert.deepEqual((await call(messages.GetGatewaysRequest, {})).links, [[1, 2]]);
});

test("a deleted instance's links are removed when the controller reports it deleted, and only then", async t => {
	const {plugin, call, dir} = await fixture(t);
	plugin.controller.instances.set(3, {id: 3, status: "running", config: {get: key => key === "instance.name" ? "fact3" : key.includes("planet") ? undefined : 1}});
	assert.deepEqual(await call(messages.SetGatewayLinkRequest, {link: [[1, 2], [2, 3]], unlink: []}), {success: true});
	plugin.startingInstances = new Set();
	await plugin.onInstanceStatusChanged({id: 2, status: "stopped"});
	assert.deepEqual((await call(messages.GetGatewaysRequest, {})).links, [[1, 2], [2, 3]], "a stopped instance keeps its links");
	plugin.controller.instances.get(2).status = "deleted";
	await plugin.onInstanceStatusChanged({id: 2, status: "deleted"});
	assert.deepEqual((await call(messages.GetGatewaysRequest, {})).links, [], "both links of the deleted instance are gone");
	assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "surface_export_gateways.json"), "utf8")), {version: 2, links: []});
	plugin.controller.instances.get(2).status = "running";
	assert.deepEqual((await call(messages.GetGatewayConfigRequest, {instanceId: 1})).gateways[0].targets, [], "an instance that reuses the id starts unlinked");
});

test("passenger carry setting changes re-push gateway config; other fields do not", async t => {
	const {plugin, warnings} = await fixture(t);
	let pushes = 0;
	plugin.controller.sendTo = async ({instanceId}) => {
		if (instanceId === 1) { pushes++; return {success: true}; }
		throw new Error("instance 2 unreachable");
	};
	await plugin.onControllerConfigFieldChanged("surface_export.passenger_carry_armor", false, true);
	await plugin.onControllerConfigFieldChanged("surface_export.passenger_carry_inventory", true, false);
	await plugin.onControllerConfigFieldChanged("surface_export.platform_source_of_truth", "save_game", "plugin_history");
	assert.equal(pushes, 2);
	assert.equal(warnings.filter(warning => /instance 2 unreachable/.test(warning)).length, 1, "one line until the reason changes");
	assert.equal(warnings.some(warning => /instance 1 /.test(warning)), false);
});
