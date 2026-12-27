"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { InstancePlugin } = require("../dist/node/instance.js");
const { LuaInterface } = require("../dist/node/lib/game/lua-interface.js");
const { PlatformTree } = require("../dist/node/lib/gateways/platform-tree.js");
const source = fs.readFileSync(path.join(__dirname, "../web/gateway/gateway-graph.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const graph = {};
const sharedModules = {
	"../../shared/dto": "../dist/node/shared/dto",
	"../../shared/edge-geometry": "../dist/node/shared/edge-geometry",
};
new Function("require", "exports", compiled.outputText)(id => {
	const specifier = id.replace(/\.js$/, "");
	assert.ok(Object.hasOwn(sharedModules, specifier), `unexpected import ${id}`);
	return require(sharedModules[specifier]);
}, graph);

test("refreshing gateway data retains measured dimensions and placement without retaining stale data", () => {
	const previous = [{ id: "one", position: { x: -200, y: 50 }, selected: true,
		measured: { width: 150, height: 150 }, data: { online: false } }];
	const next = [
		{ id: "one", position: { x: 0, y: 0 }, data: { online: true } },
		{ id: "two", position: { x: 300, y: 0 }, data: { online: true } },
	];
	const refreshed = graph.preservePositions(previous, next);
	assert.deepEqual(refreshed[0].measured, { width: 150, height: 150 });
	assert.deepEqual(refreshed[0].position, { x: -200, y: 50 });
	assert.equal(refreshed[0].selected, true);
	assert.equal(refreshed[0].data.online, true);
	assert.strictEqual(refreshed[1], next[1]);
	assert.equal(refreshed[1].measured, undefined);
	assert.equal(next[0].measured, undefined);
});

test("the graph carries a reported auto-pause state into gateway node data", () => {
	const tree = { hosts: [{ hostId: 1, hostName: "host", connected: true, instances: [
		{ instanceId: 1, instanceName: "paused", status: "running", connected: true, autoPause: true },
		{ instanceId: 2, instanceName: "running", status: "running", connected: true },
	] }] };
	const { nodes } = graph.buildGraph(tree);
	assert.deepEqual(nodes.map(node => [node.data.instanceName, node.data.autoPause]), [["paused", true], ["running", false]]);
});

test("a platform list that cannot be read reaches the server card as an error and keeps the rest of the reply", async () => {
	let raw;
	const plugin = Object.assign(Object.create(InstancePlugin.prototype), {
		instance: { id: 7, config: { get: () => "fact7" } }, logger: { error() {} },
		lua: new LuaInterface({ sendRcon: async () => raw }, {}),
		recoveryStatus: { state: "blocked" }, appliedAutoPause: false, readTickPaused: async () => ({ paused: false }),
	});
	const tree = new PlatformTree({
		activeTransfers: new Map(),
		controller: {
			hosts: new Map([[1, { id: 1, name: "host", connected: true }]]),
			instances: new Map([[7, { id: 7, status: "running", config: { get: key => key === "instance.assigned_host" ? 1 : "fact7" } }]]),
			sendTo: async () => plugin.handleInstanceListPlatformsRequest({}),
		},
	}, { InstanceListPlatformsRequest: class {} });
	for (const [reply, reason] of [["Cannot execute command", /JSON/], ["{}", /not a list/], ["[]", null]]) {
		raw = reply;
		const built = await tree.buildPlatformTree();
		const card = graph.buildGraph(built).nodes[0].data;
		assert.deepEqual(card.platforms, []);
		assert.deepEqual(built.hosts[0].instances[0].recovery, { state: "blocked" });
		const { autoPause, tickPaused, error } = await tree.requestInstancePlatforms(7);
		assert.deepEqual({ autoPause, tickPaused, error }, { autoPause: false, tickPaused: false, error: null }, "auto-pause is read separately");
		if (reason) assert.match(card.platformError, reason);
		else assert.equal(card.platformError, null, "a server without ships is not a failed read");
		await assert.rejects(tree.resolvePlatformUid(7, 1, "player"), reason ?? /refresh before exporting/);
	}
});

test("gateway nodes carry each server's applied planets, and no planets before it reports", () => {
	const tree = { hosts: [{ hostId: 1, hostName: "host", connected: true, instances: [
		{ instanceId: 1, instanceName: "forge", planets: ["vulcanus", "fulgora"] },
		{ instanceId: 2, instanceName: "plain" },
	] }] };
	const { nodes } = graph.buildGraph(tree);
	assert.deepEqual(nodes.map(node => node.data.planets), [["vulcanus", "fulgora"], null]);
	assert.equal(graph.activePlanets, undefined, "the web map derives no planet list of its own");
});

test("a server card tells a server that has not reported apart from one that reported no planets", () => {
	assert.match(graph.planetFooterNote(null).text, /not reported/);
	assert.match(graph.planetFooterNote(undefined).title, /since the controller started/);
	assert.equal(graph.planetFooterNote([]).text, "no planets");
	assert.equal(graph.planetFooterNote(["gleba"]), null, "a reported list is drawn as icons");
});

test("transfers in flight are one line per pair of servers, with a direction per side", () => {
	const ships = [
		{ transferId: "x", sourceInstanceId: 11, targetInstanceId: 33 },
		{ transferId: "y", sourceInstanceId: 22, targetInstanceId: 11 },
		{ transferId: "z", sourceInstanceId: 11, targetInstanceId: 22 },
		{ transferId: "off-canvas", sourceInstanceId: 11, targetInstanceId: 44 },
	];
	const pairs = graph.groupTraffic(ships, new Set([11, 22, 33]));
	assert.deepEqual(pairs.map(pair => [pair.key, pair.sourceInstanceId, pair.targetInstanceId, pair.forward, pair.reverse,
		pair.ships.map(ship => ship.transferId)]), [
		["11|33", 11, 33, true, false, ["x"]],
		["11|22", 22, 11, true, true, ["y", "z"]],
	]);
	assert.deepEqual(graph.groupTraffic([], new Set([1, 2])), [], "without transfers there are no lines");
});
