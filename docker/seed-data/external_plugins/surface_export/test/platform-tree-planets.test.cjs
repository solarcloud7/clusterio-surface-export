"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { PlatformTree } = require(path.join(__dirname, "..", "dist", "node", "lib", "platform-tree.js"));

function makeTree({ instances, controllerConfig = {}, warnings = [] }) {
	const plugin = {
		controller: {
			hosts: new Map([[1, { id: 1, name: "host-1", connected: true, isDeleted: false }]]),
			instances: new Map(instances.map(([id, config]) => [id, {
				id,
				isDeleted: false,
				status: "stopped",
				gamePort: null,
				config: { get: key => key === "instance.name" ? `instance-${id}` : key === "instance.assigned_host" ? 1 : config[key] },
			}])),
			config: { get: key => controllerConfig[key] },
			async sendTo() { throw new Error("stopped instances are not polled"); },
		},
		activeTransfers: new Map(),
		logger: { info() {}, verbose() {}, warn: message => warnings.push(message) },
	};
	return new PlatformTree(plugin, { InstanceListPlatformsRequest: class {} });
}

async function nodes(tree) {
	return (await tree.buildPlatformTree("player")).hosts[0].instances;
}

test("each server carries the planets its game applied, not its configuration, and none before it reports", async () => {
	const tree = makeTree({ instances: [
		[1, { "surface_export.planets": "vulcanus" }],
		[2, { "surface_export.planets": "gleba,aquilo" }],
		[3, {}],
	] });
	const applied = new Map([[1, ["fulgora"]], [3, ["nauvis", "gleba"]]]);
	tree.plugin.gatewayConfig = { appliedPlanetsOf: id => applied.get(id) ?? null };
	assert.deepEqual((await nodes(tree)).map(node => node.planets), [["fulgora"], null, ["nauvis", "gleba"]]);
	assert.equal(Object.hasOwn((await nodes(tree))[0], "defaultPlanet"), false, "no planet field is derived from the configuration");
	tree.plugin.gatewayConfig = undefined;
	assert.deepEqual((await nodes(tree)).map(node => node.planets), [null, null, null]);
});

test("each server carries the mod pack its instance config names, so its card draws icons from that pack", async () => {
	const tree = makeTree({ instances: [
		[1, { "factorio.mod_pack_id": 1435814603 }],
		[2, { "factorio.mod_pack_id": "1435814603" }],
		[3, {}],
	] });
	assert.deepEqual((await nodes(tree)).map(node => node.modPackId), [1435814603, null, null]);
});

test("a controller without gateway config still builds the tree", async () => {
	const tree = makeTree({ instances: [[1, {}]] });
	assert.equal((await nodes(tree))[0].planets, null);
});
