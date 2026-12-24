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

test("activation replies include the destination name, including replay", async () => {
	const {InstancePlugin} = require("../dist/node/instance.js");
	const instance = Object.create(InstancePlugin.prototype);
	instance.withTiming = (_id, _job, _label, fn) => fn();
	instance.lua = {destinationTransferGate: async () => JSON.stringify({
		success: true, result: {platform_name: "Odyssey #1", warnings: [{code: "heat", count: 1, text: "Heat changed."}]},
	})};
	const reply = await instance.handleDestinationTransferGate({transferId: "1:job", action: "go_live"});
	assert.deepEqual(reply, {success: true, arrivalName: "Odyssey #1", warnings: [{code: "heat", count: 1, text: "Heat changed."}]});
});

function arrival(t) {
	const fixture = setup(t);
	const {plugin, fields, source} = fixture;
	fields["instance.name"] = "Nauvis";
	const target = {id: 2, status: "running", config: {get: key => key === "instance.name" ? "Gleba" : fields[key]}};
	plugin.controller.instances.set(2, target);
	plugin.pendingTransfersPath = path.join(path.dirname(plugin.storagePath), "pending.json");
	const id = "1:job";
	plugin.pendingTransfers = new Map([[id, {transferId: id, sourceInstanceId: source.id, targetInstanceId: 2}]]);
	const seen = [];
	const event = plugin.chatRelay.events.platform_transfer_complete;
	event.subscribe((instance, data) => seen.push([instance, data]));
	return {...fixture, target, id, seen, notice: event};
}

test("announce one confirmed arrival to the destination after durable cleanup", async t => {
	const {plugin, target, event, src, seen, id, notice} = arrival(t);
	assert.equal(plugin.chatRelayV1, undefined);
	assert.deepEqual(Object.keys(plugin.chatRelay.events), ["platform_transfer_complete"]);
	assert.equal(notice.defaults.enabled, true);
	assert.equal(notice.template, "`{ship_name}` arrived at {destination_instance}");
	await Promise.all([plugin.receivePlatformExport(event, src), plugin.receivePlatformExport(event, src)]);
	assert.deepEqual(seen, []);
	await plugin.removePendingTransfer(id, "Odyssey #1");
	await plugin.removePendingTransfer(id, "Odyssey #1");
	assert.deepEqual(JSON.parse(fs.readFileSync(plugin.pendingTransfersPath, "utf8")), []);
	assert.deepEqual(seen, [[target, {ship_name: "Odyssey #1", destination_instance: "Gleba", source_instance: "Nauvis"}]]);
	assert.equal(notice.variables.source_instance(seen[0][1]), "Nauvis");
});

test("rollback, missing names, unsafe names, failed persistence and inactive destinations stay silent", async t => {
	for (const prepare of [
		() => undefined,
		() => "https://example.invalid",
		() => "[color=red][/color]",
		() => "[co[color]lor=red]",
		() => "[co\u200Blor=red]",
		() => "\u200d",
		({plugin}) => {plugin.pendingTransfersPath = path.dirname(plugin.storagePath); return "Ship";},
		({target}) => {target.status = "stopped"; return "Ship";},
		({fields}) => {fields["instance.is_template"] = true; return "Ship";},
		({fields}) => {fields["surface_export.load_plugin"] = false; return "Ship";},
		({plugin}) => {plugin.controller.hosts.get(7).connected = false; return "Ship";},
	]) {
		const fixture = arrival(t);
		await fixture.plugin.removePendingTransfer(fixture.id, prepare(fixture));
		assert.deepEqual(fixture.seen, [], String(prepare));
	}
});

test("a stale unsubscribe or a failed relay cannot break transfer cleanup", async t => {
	const {plugin, notice, id, log} = arrival(t);
	const stale = notice.subscribe(() => {});
	notice.subscribe(() => {throw new Error("private");});
	stale();
	await plugin.removePendingTransfer(id, "Odyssey");
	assert.equal(plugin.pendingTransfers.size, 0);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(log.warnings.length, 1);
	assert.doesNotMatch(JSON.stringify(log.warnings), /private/);
});

test("a forged source cannot seed the canonical slot or publish", async t => {
	const {plugin, event, src} = setup(t);
	const seen = [];
	plugin.chatRelay.events.platform_transfer_complete.subscribe((...args) => seen.push(args));
	for (const address of [new Address(Address.host, 1), new Address(Address.instance, 2)]) {
		await plugin.receivePlatformExport(event, address);
	}
	assert.equal(plugin.platformStorage.size, 0);
	assert.equal(seen.length, 0);
	await plugin.receivePlatformExport(event, src);
	assert.equal(seen.length, 0);
	assert.equal(plugin.platformStorage.size, 1);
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
		plugin.chatRelay.events.platform_transfer_complete.subscribe((...args) => seen.push(args));
		await plugin.receivePlatformExport(event, src);
		assert.equal(seen.length, 0, String(prepare));
	}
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
	plugin.chatRelay.events.platform_transfer_complete.subscribe(async (...args) => {seen.push(args);});
	await plugin.receivePlatformExport(event, src);
	await plugin.receivePlatformExport({...event, exportId: "second", timestamp: 2}, src);
	assert.equal(plugin.platformStorage.has("1:job"), false);
	await orchestrator.recoverExportArtifact(transfer, "E");
	assert.equal(plugin.platformStorage.has("1:job"), true);
	assert.equal(seen.length, 0);
});

test("a replaced or reassigned destination never receives an earlier arrival", async t => {
	for (const replace of [false, true]) {
		const {plugin, target, id, fields, seen} = arrival(t);
		const pending = plugin.removePendingTransfer(id, "Odyssey");
		if (replace) {
			plugin.controller.instances.set(2, {...target});
		} else {
			fields["instance.assigned_host"] = 8;
			plugin.controller.hosts.set(8, {connected: true});
		}
		await pending;
		assert.deepEqual(seen, []);
	}
});
