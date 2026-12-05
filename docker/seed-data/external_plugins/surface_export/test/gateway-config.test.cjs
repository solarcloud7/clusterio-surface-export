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
		undefined, await everyPairLinked(logger, [1, 2, 3]));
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

test("a deleted server is no longer offered by the hub and frees its colour", async () => {
	const { plugin, controller } = await addressFixture();
	assert.equal((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways.length, 3);
	controller.instances.get(2).isDeleted = true;
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 1 });
	assert.deepEqual(view.gateways.map(gateway => [gateway.gatewayName, gateway.targets.map(entry => entry.instanceId)]), [
		[ONE_GATE_NAME, [3]],
		["surfexp_gateway_3", [3]],
	], "the remaining server keeps its colour");
	assert.equal(view.ownGatewayName, "surfexp_gateway_1");
	assert.deepEqual(view.activeGatewayNames, [ONE_GATE_NAME, "surfexp_gateway_3"], "a freed colour is locked");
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

async function portalFixture(names, slots) {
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
	return { controller, current, plugin: new GatewayConfig(controller, logger, context, slots, await everyPairLinked(logger, names.map((_name, index) => index + 1))) };
}

test("each other server's colour leads to that server's hub, the Gateway to every linked server, and a server's own colour is locked", async () => {
	const { plugin } = await portalFixture(["Delta", "Sigma", "Theta"]);
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 2 });
	assert.deepEqual(view.activeGatewayNames, [ONE_GATE_NAME, "surfexp_gateway_1", "surfexp_gateway_3"]);
	assert.equal(view.ownGatewayName, "surfexp_gateway_2");
	assert.deepEqual(view.gateways.map(gateway => [gateway.gatewayName, gateway.targets.map(entry => [entry.instanceId, entry.targetGateway])]), [
		[ONE_GATE_NAME, [[1, ONE_GATE_NAME], [3, ONE_GATE_NAME]]],
		["surfexp_gateway_1", [[1, ONE_GATE_NAME]]],
		["surfexp_gateway_3", [[3, ONE_GATE_NAME]]],
	]);
	assert.deepEqual(await plugin.handleGetGatewaysRequest({}), {
		portals: [
			{ slot: 1, colour: "blue", gatewayName: "surfexp_gateway_1", instanceId: 1, instanceName: "Delta" },
			{ slot: 2, colour: "green", gatewayName: "surfexp_gateway_2", instanceId: 2, instanceName: "Sigma" },
			{ slot: 3, colour: "orange", gatewayName: "surfexp_gateway_3", instanceId: 3, instanceName: "Theta" },
		],
		pluginOff: [],
		unassigned: [],
		retired: [],
		links: [[1, 2], [1, 3], [2, 3]],
	});
	assert.deepEqual(plugin.portalOf(3), { slot: 3, colour: "orange", label: "Theta" });
});

test("a lone server's Gateway and portals lead nowhere", async () => {
	const { plugin } = await portalFixture(["fact1"]);
	const view = await plugin.handleGetGatewayConfigRequest({ instanceId: 1 });
	assert.deepEqual(view.gateways, [{ gatewayName: ONE_GATE_NAME, targets: [] }]);
	assert.deepEqual(view.activeGatewayNames, [ONE_GATE_NAME]);
	assert.equal(view.ownGatewayName, "surfexp_gateway_1");
});

test("every live server is pushed its gateway config and failures are reported per server", async () => {
	const { plugin, controller } = await portalFixture(["fact1", "fact2", "fact3"]);
	controller.instances.get(3).isDeleted = true;
	const pushed = [];
	controller.sendTo = async (target, message) => {
		pushed.push([target.instanceId, message.gateways[0].targets.map(entry => entry.instanceId), message.toJSON().ownGatewayName]);
		return target.instanceId === 2 ? { success: false, error: "instance 2 unreachable" } : { success: true };
	};
	const results = await plugin.pushGatewayConfigToAllSources();
	assert.deepEqual(pushed, [[1, [2], "surfexp_gateway_1"], [2, [1], "surfexp_gateway_2"]]);
	assert.equal(results.get(1), null);
	assert.equal(results.get(2), "instance 2 unreachable");
	assert.equal(results.has(3), false);
});

test("names do not identify portals: shared, renamed or unusual names keep their colour", async () => {
	const { plugin, controller, current } = await portalFixture(["fact1", "fact1", "my server!"]);
	assert.deepEqual(plugin.activeGatewayNamesFor(1), [ONE_GATE_NAME, "surfexp_gateway_2", "surfexp_gateway_3"]);
	current[2] = "Renamed";
	assert.deepEqual(plugin.portalOf(3), { slot: 3, colour: "orange", label: "Renamed" }, "a rename keeps the colour and shows the new name");
	assert.equal((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways[2].targets[0].instanceName, "Renamed");
	controller.instances.get(3).isDeleted = true;
	assert.deepEqual(plugin.activeGatewayNamesFor(1), [ONE_GATE_NAME, "surfexp_gateway_2"], "a deleted server has no portal");
});

test("at most four servers hold a colour; a fifth is reported and does not take a colour freed by a deletion", async () => {
	const { plugin, controller } = await portalFixture(["a", "b", "c", "d", "e"]);
	assert.deepEqual(plugin.activeGatewayNamesFor(1), [ONE_GATE_NAME, "surfexp_gateway_2", "surfexp_gateway_3", "surfexp_gateway_4"],
		"no colour leads to the fifth server");
	const fifth = await plugin.handleGetGatewayConfigRequest({ instanceId: 5 });
	assert.equal(fifth.ownGatewayName, undefined);
	assert.deepEqual(fifth.activeGatewayNames, [ONE_GATE_NAME, "surfexp_gateway_1", "surfexp_gateway_2", "surfexp_gateway_3", "surfexp_gateway_4"],
		"the fifth server can still travel to the four others");
	assert.deepEqual(fifth.gateways[0].targets.map(entry => entry.instanceId), [1, 2, 3, 4]);
	assert.deepEqual((await plugin.handleGetGatewaysRequest({})).unassigned, [{ instanceId: 5, instanceName: "e" }]);
	assert.equal(plugin.portalOf(5), null);
	assert.deepEqual((await plugin.handleGetGatewayConfigRequest({ instanceId: 1 })).gateways[0].targets.map(entry => entry.instanceId), [2, 3, 4, 5],
		"the Gateway still reaches a server without a colour");
	controller.instances.delete(2);
	assert.equal(plugin.portalOf(5), null, "a colour freed by deleting its holder is retired, not reassigned");
	assert.deepEqual(plugin.portalOf(3), { slot: 3, colour: "orange", label: "c" }, "other servers keep their colours");
	const listing = await plugin.handleGetGatewaysRequest({});
	assert.deepEqual(listing.unassigned, [{ instanceId: 5, instanceName: "e" }], "the waiting server is still reported");
	assert.deepEqual(listing.retired, [{ slot: 2, colour: "green", gatewayName: "surfexp_gateway_2", formerInstanceId: 2, formerInstanceName: "b" }], "the retired colour names the server it last led to");
	assert.deepEqual(plugin.activeGatewayNamesFor(1), [ONE_GATE_NAME, "surfexp_gateway_3", "surfexp_gateway_4"], "a retired colour is locked everywhere");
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
