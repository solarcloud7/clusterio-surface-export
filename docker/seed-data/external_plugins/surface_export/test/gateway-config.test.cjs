"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { GatewayConfig } = require("../dist/node/lib/gateway-config");
const { GatewayLinks } = require("../dist/node/lib/gateway-links");
const { ONE_GATE_NAME } = require("../dist/node/messages");

async function everyPairLinked(logger, ids) {
	const links = new GatewayLinks(logger);
	await links.change({ link: ids.flatMap((a, index) => ids.slice(index + 1).map(b => [a, b])), unlink: [] });
	return links;
}

async function addressFixture(settings = {}) {
	const config = new Map(Object.entries(settings));
	const instance = (id, hostId, gamePort) => ({ id, gamePort, config: { get: key => key === "instance.assigned_host" ? hostId : undefined } });
	const sends = [];
	const controller = {
		config: { get: key => config.get(key) },
		instances: new Map([[1, instance(1, 10, 34197)], [2, instance(2, 10, 34198)], [3, instance(3, 11, 34199)]]),
		hosts: new Map([[10, { publicAddress: "game.example.net" }], [11, {}]]),
		async sendTo(target, message) {
			sends.push({ target, message });
			return { success: true };
		},
	};
	const logger = Object.fromEntries(["info", "warn", "error", "verbose"].map(level => [level, () => {}]));
	const plugin = new GatewayConfig(controller, logger, { isInstanceOnline: () => true, resolveInstanceName: id => `instance-${id}` },
		await everyPairLinked(logger, [1, 2, 3]));
	return { plugin, controller, config, sends };
}

test("resolved gateway targets carry the destination join address", async () => {
	const { plugin, sends } = await addressFixture();
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 1 });
	assert.equal(view.gateways[0].gatewayName, ONE_GATE_NAME);
	assert.deepEqual(view.gateways[0].targets.map(entry => entry.address), ["game.example.net:34198", "localhost:34199"]);
	assert.equal(await plugin.pushGatewayConfigToInstance(1), null);
	assert.deepEqual(sends[0].message.gateways, view.gateways);
});

test("a deleted server is no longer offered by the hub", async () => {
	const { plugin, controller } = await addressFixture();
	const offered = async () => (await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways
		.map(gateway => [gateway.gatewayName, gateway.targets.map(entry => entry.instanceId)]);
	assert.deepEqual(await offered(), [[ONE_GATE_NAME, [2, 3]]]);
	controller.instances.get(2).isDeleted = true;
	assert.deepEqual(await offered(), [[ONE_GATE_NAME, [3]]]);
});

test("gateway pushes and pulls carry passenger carry settings with defaults", async () => {
	const { plugin, config, sends } = await addressFixture();
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).passengerCarry, { armor: true, inventory: false });
	await plugin.pushGatewayConfigToInstance(1);
	assert.deepEqual(sends.at(-1).message.passengerCarry, { armor: true, inventory: false });
	assert.deepEqual(sends.at(-1).message.toJSON().passengerCarry, { armor: true, inventory: false });
	config.set("surface_export.passenger_carry_armor", false);
	config.set("surface_export.passenger_carry_inventory", true);
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).passengerCarry, { armor: false, inventory: true });
	await plugin.pushGatewayConfigToAllSources();
	assert.deepEqual(sends.at(-1).message.passengerCarry, { armor: false, inventory: true });
	assert.deepEqual(sends.map(send => send.target), [{ instanceId: 1 }, { instanceId: 1 }, { instanceId: 2 }, { instanceId: 3 }]);
	assert.ok(sends.slice(1).every(send => send.message.passengerCarry.inventory === true), "every server receives the changed setting");
});

async function namedFixture(names) {
	const logger = Object.fromEntries(["info", "warn", "error", "verbose"].map(level => [level, () => {}]));
	const instance = (id, name) => ({ id, gamePort: 34100 + id, config: { get: key => key === "instance.name" ? name : undefined } });
	const current = [...names];
	const controller = {
		config: { get: () => undefined },
		instances: new Map(names.map((name, index) => [index + 1, instance(index + 1, name)])),
		hosts: new Map(),
		async sendTo() { return { success: true }; },
	};
	const context = { isInstanceOnline: () => true, resolveInstanceName: id => current[id - 1] ?? null };
	return { controller, current, plugin: new GatewayConfig(controller, logger, context, await everyPairLinked(logger, names.map((_name, index) => index + 1))) };
}

test("the Gateway is the only stop that leads to another server, and it leads to every linked server", async () => {
	const { plugin } = await namedFixture(["Delta", "Sigma", "Theta"]);
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 2 });
	assert.deepEqual(view.activeGatewayNames, [ONE_GATE_NAME]);
	assert.deepEqual(view.gateways.map(gateway => [gateway.gatewayName, gateway.targets.map(entry => [entry.instanceId, entry.targetGateway])]), [
		[ONE_GATE_NAME, [[1, ONE_GATE_NAME], [3, ONE_GATE_NAME]]],
	]);
	assert.deepEqual(await plugin.handleGetGatewaysRequest({}), { links: [[1, 2], [1, 3], [2, 3]] });
});

test("a lone server's Gateway leads nowhere", async () => {
	const { plugin } = await namedFixture(["fact1"]);
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 1 });
	assert.deepEqual(view.gateways, [{ gatewayName: ONE_GATE_NAME, targets: [] }]);
	assert.deepEqual(view.activeGatewayNames, [ONE_GATE_NAME]);
});

test("every live server is pushed its gateway config and failures are reported per server", async () => {
	const { plugin, controller } = await namedFixture(["fact1", "fact2", "fact3"]);
	controller.instances.get(3).isDeleted = true;
	const pushed = [];
	controller.sendTo = async (target, message) => {
		pushed.push([target.instanceId, message.gateways[0].targets.map(entry => entry.instanceId)]);
		return target.instanceId === 2 ? { success: false, error: "instance 2 unreachable" } : { success: true };
	};
	const results = await plugin.pushGatewayConfigToAllSources();
	assert.deepEqual(pushed, [[1, [2]], [2, [1]]]);
	assert.equal(results.get(1), null);
	assert.equal(results.get(2), "instance 2 unreachable");
	assert.equal(results.has(3), false);
});

test("a renamed server is offered under its new name", async () => {
	const { plugin, current } = await namedFixture(["fact1", "fact1", "my server!"]);
	current[2] = "Renamed";
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways[0].targets.map(entry => [entry.instanceId, entry.instanceName]),
		[[2, "fact1"], [3, "Renamed"]]);
});

test("the Gateway reaches every linked server, however many there are", async () => {
	const { plugin } = await namedFixture(["a", "b", "c", "d", "e"]);
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 5 })).gateways[0].targets.map(entry => entry.instanceId), [1, 2, 3, 4]);
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways[0].targets.map(entry => entry.instanceId), [2, 3, 4, 5]);
});

test("the Discord invite rides the gateway push and pull, trimmed, and an unset invite is sent as empty", async () => {
	const { plugin, config, sends } = await addressFixture();
	assert.equal((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).discordInvite, "", "an unset invite hides the button");
	config.set("surface_export.discord_invite", "  https://discord.gg/example ");
	assert.equal((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).discordInvite, "https://discord.gg/example");
	await plugin.pushGatewayConfigToInstance(1);
	assert.equal(sends.at(-1).message.toJSON().discordInvite, "https://discord.gg/example");
});

test("a hub target lists the planets its server's game applied, nothing before it reports, and never its configuration", async () => {
	const { plugin, controller } = await addressFixture();
	const settings = { 2: { "surface_export.planets": "vulcanus,fulgora" }, 3: { "surface_export.planets": "gleba" } };
	for (const [id, values] of Object.entries(settings)) {
		const inst = controller.instances.get(Number(id));
		const assigned = inst.config.get("instance.assigned_host");
		inst.config = { get: key => key === "instance.assigned_host" ? assigned : values[key] };
	}
	const planetsSeenBy = async id => (await plugin.handleGetGatewayConfigRequest({ instanceId: id })).gateways[0].targets.map(entry => [entry.instanceId, entry.planets]);
	assert.deepEqual(await planetsSeenBy(1), [[2, []], [3, []]], "a configured but unreported list is not advertised");
	assert.equal(plugin.recordAppliedPlanets(2, ["fulgora", "vulcanus"]), true);
	assert.deepEqual(await planetsSeenBy(1), [[2, ["fulgora", "vulcanus"]], [3, []]]);
	assert.deepEqual(await planetsSeenBy(2), [[1, []], [3, []]]);
	assert.equal(plugin.recordAppliedPlanets(2, ["fulgora", "vulcanus"]), false, "an identical report is not a change");
	assert.equal(plugin.recordAppliedPlanets(2, ["vulcanus"]), true);
	assert.deepEqual(await planetsSeenBy(1), [[2, ["vulcanus"]], [3, []]]);
	const copy = plugin.appliedPlanetsOf(2);
	copy.push("changed");
	assert.deepEqual(plugin.appliedPlanetsOf(2), ["vulcanus"], "callers get a copy");
	assert.equal(plugin.appliedPlanetsOf(3), null);
	for (const invalid of [[], ["gleba", "gleba"], ["gleba", ""], "gleba", undefined]) {
		assert.throws(() => plugin.recordAppliedPlanets(3, invalid), /invalid applied planet list/);
	}
	assert.equal(plugin.appliedPlanetsOf(3), null, "a refused report records nothing");
	controller.instances.get(2).isDeleted = true;
	assert.deepEqual(await planetsSeenBy(1), [[3, []]]);
});

test("a gateway pull may report the requester's applied planets; a change re-pushes every server and tells the tree", async () => {
	const { plugin, sends } = await addressFixture();
	const changed = [];
	plugin.context.appliedPlanetsChanged = id => changed.push(id);
	await assert.rejects(plugin.handleGetGatewayConfigRequest({ instanceId: 2, planets: ["gleba"] }, { id: 3 }), /identity mismatch/);
	await assert.rejects(plugin.handleGetGatewayConfigRequest({ instanceId: 2, planets: ["gleba"] }), /identity mismatch/);
	await assert.rejects(plugin.handleGetGatewayConfigRequest({ instanceId: 2, planets: [] }, { id: 2 }), /invalid applied planet list/);
	assert.equal(plugin.appliedPlanetsOf(2), null);
	assert.deepEqual(changed, []);
	await plugin.handleGetGatewayConfigRequest({ instanceId: 2, planets: ["gleba", "aquilo"] }, { id: 2 });
	assert.deepEqual(plugin.appliedPlanetsOf(2), ["gleba", "aquilo"]);
	assert.deepEqual(changed, [2]);
	for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(sends.map(send => send.target), [{ instanceId: 1 }, { instanceId: 2 }, { instanceId: 3 }]);
	assert.deepEqual(sends[0].message.gateways[0].targets.find(entry => entry.instanceId === 2).planets, ["gleba", "aquilo"]);
	await plugin.handleGetGatewayConfigRequest({ instanceId: 2, planets: ["gleba", "aquilo"] }, { id: 2 });
	await plugin.handleGetGatewayConfigRequest({ instanceId: 2 }, { id: 2 });
	for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(changed, [2], "an identical report and a pull without planets change nothing");
	assert.equal(sends.length, 3);
	assert.deepEqual(plugin.appliedPlanetsOf(2), ["gleba", "aquilo"], "a pull without planets keeps the last report");
});
