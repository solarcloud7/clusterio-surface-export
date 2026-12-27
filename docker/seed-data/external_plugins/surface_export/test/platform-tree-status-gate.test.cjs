"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { PlatformTree } = require(path.join(__dirname, "..", "dist", "node", "lib", "gateways", "platform-tree.js"));

class StubListPlatformsRequest {
	constructor(json) {
		this.forceName = json.forceName;
	}
}

function makeInstance(id, hostId, status, debugMode) {
	return {
		id,
		isDeleted: false,
		status,
		gamePort: 34100,
		startedAtMs: status === "running" ? 1_700_000_000_000 : 0,
		config: {
			get(key) {
				if (key === "instance.name") { return `instance-${id}`; }
				if (key === "instance.assigned_host") { return hostId; }
				if (key === "surface_export.debug_mode") { return debugMode; }
				return undefined;
			},
		},
	};
}

function makeTree(statuses, appliedDebug = new Map(), appliedAutoPause = new Map(), tickPaused = new Map()) {
	const polled = [];
	const hosts = new Map([[1, { id: 1, name: "host-1", connected: true, isDeleted: false }]]);
	const instances = new Map(statuses.map(([id, status, debugMode]) => [id, makeInstance(id, 1, status, debugMode)]));
	const plugin = {
		controller: {
			hosts,
			instances,
			async sendTo(target) {
				polled.push(target.instanceId);
				return { platforms: [], debugMode: appliedDebug.get(target.instanceId), autoPause: appliedAutoPause.get(target.instanceId),
					tickPaused: tickPaused.get(target.instanceId) };
			},
		},
		activeTransfers: new Map(),
		logger: { info() {}, warn() {}, verbose() {} },
	};
	const tree = new PlatformTree(plugin, { InstanceListPlatformsRequest: StubListPlatformsRequest });
	return { tree, polled };
}

test("an instance that is not running is never polled for platforms", async () => {
	const { tree, polled } = makeTree([[10, "init"], [11, "stopped"], [12, "running"]]);
	const result = await tree.buildPlatformTree("player");
	assert.deepEqual(polled, [12],
		"only the running instance may receive InstanceListPlatformsRequest — polling an instance in "
		+ "init/stopped errors with 'Expected state running,stopping but state is init' on every cluster boot");
	const nodes = result.hosts[0].instances;
	const initNode = nodes.find(node => node.instanceId === 10);
	assert.deepEqual(initNode.platforms, []);
	assert.equal(initNode.platformError, null,
		"a not-yet-running instance is not an error condition — the tree already carries its status");
	assert.equal(initNode.startedAtMs, null, "a stopped instance reported a start time");
	assert.equal(nodes.find(node => node.instanceId === 12).startedAtMs, 1_700_000_000_000, "a running instance lost its start time");
});

test("the web tree exposes applied debug state rather than settings awaiting restart", async () => {
	const { tree } = makeTree([[1, "running", true], [2, "running", false], [3, "stopped", true], [4, "running", true]],
		new Map([[1, false], [2, true], [3, true]]));
	const result = await tree.buildPlatformTree("player");
	assert.deepEqual(result.hosts[0].instances.map(instance => instance.debugMode), [false, true, false, null], "a running server that does not report it is unknown");
});

test("the web tree marks auto-pause only for a running server that reports it", async () => {
	const { tree } = makeTree([[1, "running"], [2, "running"], [3, "stopped"], [4, "running"]], new Map(),
		new Map([[1, true], [2, false], [3, true], [4, null]]));
	const result = await tree.buildPlatformTree("player");
	assert.deepEqual(result.hosts[0].instances.map(instance => instance.autoPause), [true, false, false, false]);
});

test("tree status joins the selected copy rather than a matching name or index", () => {
	const { tree } = makeTree([[20, "running"]]);
	tree.plugin.activeTransfers.set("20:job", {transferId: "20:job", sourceInstanceId: 20,
		platformIndex: 3, platformUid: "original", platformName: "same", forceName: "player", status: "preparing"});
	const result = tree.applyActiveTransferState([
		{platformIndex: 3, platformUid: "original", platformName: "renamed", forceName: "player"},
		{platformIndex: 4, platformUid: "other", platformName: "same", forceName: "player"},
		{platformIndex: 3, platformUid: "replacement", platformName: "same", forceName: "player"},
		{platformIndex: 3, platformUid: "original", platformName: "same", forceName: "other-force"},
	], 20);
	assert.deepEqual(result.map(p => p.transferId), ["20:job", null, null, null]);
});

test("a target server is found by its own id only", () => {
	const { tree } = makeTree([[10, "running"], [11, "running"]]);
	assert.deepEqual(tree.resolveTargetInstance(10), { id: 10, instance: tree.plugin.controller.instances.get(10) });
	assert.equal(tree.resolveTargetInstance(1), null, "1 is the host of both servers, not a server");
	assert.equal(tree.resolveTargetInstance("instance-10"), null);
	tree.plugin.controller.instances.get(11).isDeleted = true;
	assert.equal(tree.resolveTargetInstance(11), null);
});

test("source UID survives request serialization and a delayed admission", async () => {
	const messages = require(path.join(__dirname, "..", "dist", "node", "messages.js"));
	const overWire = message => message.constructor.fromJSON(JSON.parse(JSON.stringify(message)));
	for (const Message of [messages.StartPlatformTransferRequest, messages.ExportPlatformForDownloadRequest]) {
		const message = new Message({sourceInstanceId: 20, sourcePlatformIndex: 3, sourcePlatformUid: "selected", targetInstanceId: 21});
		assert.equal(overWire(message).sourcePlatformUid, "selected");
	}
	const message = new messages.ExportPlatformRequest({platformIndex: 3, platformUid: "selected"});
	assert.equal(overWire(message).platformUid, "selected");
	const { tree, polled } = makeTree([[20, "running"]]);
	assert.equal(await tree.resolvePlatformUid(20, 3, "player", "selected"), "selected");
	assert.deepEqual(polled, [], "a stale selection must not silently adopt the latest UID");
	await assert.rejects(tree.resolvePlatformUid(20, 3, "player"), /identity is unavailable/);
});

test("platform status preserves unknown auto-pause rather than confirming it off", async () => {
	const { tree } = makeTree([[1, "running"], [2, "running"], [3, "running"], [4, "running"]], new Map(),
		new Map([[1, true], [2, false], [3, null]]));
	for (const [id, expected] of [[1, true], [2, false], [3, null], [4, null]]) {
		assert.equal((await tree.requestInstancePlatforms(id)).autoPause, expected);
	}
});

test("platform status passes the paused game state through and keeps an unknown one unknown", async () => {
	const { tree } = makeTree([[1, "running"], [2, "running"], [3, "running"], [4, "running"]], new Map(), new Map(),
		new Map([[1, true], [2, false], [3, "yes"]]));
	for (const [id, expected] of [[1, true], [2, false], [3, null], [4, null]]) {
		assert.equal((await tree.requestInstancePlatforms(id)).tickPaused, expected);
	}
});
