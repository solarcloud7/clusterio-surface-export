"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {Address} = require("@clusterio/lib");
const {ControllerPlugin} = require("../dist/node/controller.js");
const {makeTimingHarness} = require("./timing-harness.cjs");

function setup(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "export-notice-"));
	t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
	const fields = {"instance.assigned_host": 7, "instance.is_template": false, "surface_export.load_plugin": true};
	const source = {id: 1, status: "running", config: {get: key => fields[key]}};
	const controller = {instances: new Map([[1, source]]), hosts: new Map([[7, {connected: true}]]), config: {get: () => 100}};
	const log = {broadcasts: 0, errors: [], warnings: []};
	const plugin = new ControllerPlugin(controller, {
		info() {}, verbose() {}, error(msg) {log.errors.push(msg);}, warn(msg) {log.warnings.push(msg);},
	});
	plugin.txLogger = makeTimingHarness();
	plugin.platformStorage = new Map();
	plugin.storagePath = path.join(dir, "exports.json");
	plugin.storageLoadError = null;
	plugin.subscriptions = {queueTreeBroadcast() {log.broadcasts++;}};
	const event = {exportId: "job", platformName: "private/path", instanceId: 1, timestamp: 1,
		exportData: {url: "https://example.invalid", player: "secret"}};
	const src = new Address(Address.instance, 1);
	return {plugin, source, fields, log, event, src};
}

test("without a relay the first canonical snapshot persists once and a late duplicate cannot replace it", async t => {
	const {plugin, event, log} = setup(t);
	await plugin.handlePlatformExport(event);
	await plugin.handlePlatformExport({...event, exportData: {}});
	const stored = JSON.parse(fs.readFileSync(plugin.storagePath, "utf8"));
	assert.equal(stored.length, 1);
	assert.equal(stored[0].exportId, "1:job");
	assert.deepEqual(stored[0].exportData, event.exportData);
	assert.equal(log.broadcasts, 1);
	assert.deepEqual(log.errors, []);
});

test("a failed write preserves the in-memory snapshot and dashboard update", async t => {
	const {plugin, event, log} = setup(t);
	plugin.storagePath = path.dirname(plugin.storagePath);
	await plugin.handlePlatformExport(event);
	assert.equal(plugin.platformStorage.size, 1);
	assert.equal(log.broadcasts, 1);
	assert.equal(log.errors.length, 1);
});

test("one public notification follows durable storage, including a concurrent duplicate", async t => {
	const {plugin, event, src, source} = setup(t);
	const seen = [];
	assert.equal(plugin.chatRelayV1.events[0].name, "export_finished");
	const stop = plugin.chatRelayV1.subscribe((...args) => {
		seen.push([fs.existsSync(plugin.storagePath), ...args]);
		return new Promise(() => {});
	});
	await Promise.all([plugin.receivePlatformExport(event, src), plugin.receivePlatformExport(event, src)]);
	assert.deepEqual(seen, [[true, source, "export_finished", {}]]);
	stop();
	await plugin.receivePlatformExport({...event, exportId: "next"}, src);
	assert.equal(seen.length, 1);
});

test("a forged source cannot seed the canonical slot or publish", async t => {
	const {plugin, event, src} = setup(t);
	const seen = [];
	plugin.chatRelayV1.subscribe((...args) => seen.push(args));
	for (const address of [new Address(Address.host, 1), new Address(Address.instance, 2)]) {
		await plugin.receivePlatformExport(event, address);
	}
	assert.equal(plugin.platformStorage.size, 0);
	assert.equal(seen.length, 0);
	await plugin.receivePlatformExport(event, src);
	assert.equal(seen.length, 1);
});

test("failed or refused storage, eviction, stale assignments and inactive sources are silent", async t => {
	for (const prepare of [
		({plugin}) => {plugin.storagePath = path.dirname(plugin.storagePath);},
		({plugin}) => {plugin.storageLoadError = "degraded";},
		({plugin}) => {plugin.controller.config.get = () => 0;},
		({plugin}) => {plugin.controller.instances.clear();},
		({source}) => {source.status = "stopped";},
		({fields}) => {fields["instance.is_template"] = true;},
		({fields}) => {fields["surface_export.load_plugin"] = false;},
		({plugin}) => {plugin.controller.hosts.get(7).connected = false;},
		({plugin, fields}) => {
			const persist = plugin.persistStorage.bind(plugin);
			plugin.persistStorage = async () => {
				fields["instance.assigned_host"] = 8;
				plugin.controller.hosts.set(8, {connected: true});
				return persist();
			};
		},
	]) {
		const fixture = setup(t);
		prepare(fixture);
		const {plugin, event, src} = fixture;
		const seen = [];
		plugin.chatRelayV1.subscribe((...args) => seen.push(args));
		await plugin.receivePlatformExport(event, src);
		assert.equal(seen.length, 0, String(prepare));
	}
});

test("recovered exports and late pushes share one notification, relay failures do not affect storage", async t => {
	const {plugin, log, event, src} = setup(t);
	const stale = plugin.chatRelayV1.subscribe(() => {});
	let calls = 0;
	plugin.chatRelayV1.subscribe(() => {
		if (++calls === 1) throw new Error("private");
		return Promise.reject(new Error("private"));
	});
	stale();
	await plugin.handlePlatformExport(event);
	await plugin.receivePlatformExport(event, src);
	await plugin.receivePlatformExport({...event, exportId: "another"}, src);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(calls, 2);
	assert.deepEqual(log.errors, []);
	assert.equal(log.warnings.length, 2);
	assert.doesNotMatch(JSON.stringify(log.warnings), /private/);
	assert.equal(log.broadcasts, 2);
});

test("cache recovery after retention evicts a pending export does not announce it twice", async t => {
	const {TransferOrchestrator} = require("../dist/node/lib/transfer-orchestrator.js");
	const messages = require("../dist/node/messages.js");
	const {plugin, event, src} = setup(t);
	plugin.controller.config.get = () => 1;
	const transfer = {transferId: "1:job", sourceInstanceId: 1, sourceExportId: "job", status: "in_progress"};
	plugin.activeTransfers = new Map([[transfer.transferId, transfer]]);
	plugin.controller.sendTo = async () => ({success: true, exportId: "job", epoch: "E", exportData: event.exportData});
	const orchestrator = new TransferOrchestrator(plugin, messages);
	t.after(() => orchestrator.stop());
	const seen = [];
	plugin.chatRelayV1.subscribe(async (...args) => {seen.push(args);});
	await plugin.receivePlatformExport(event, src);
	await plugin.receivePlatformExport({...event, exportId: "second", timestamp: 2}, src);
	assert.equal(plugin.platformStorage.has("1:job"), false);
	await orchestrator.recoverExportArtifact(transfer, "E");
	assert.equal(plugin.platformStorage.has("1:job"), true);
	assert.equal(seen.length, 2);
});
