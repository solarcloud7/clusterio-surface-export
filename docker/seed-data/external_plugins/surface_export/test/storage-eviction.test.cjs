"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));

function makePlugin(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "surface-export-evict-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const plugin = Object.create(ControllerPlugin.prototype);
	plugin.storagePath = path.join(dir, "surface_export_storage.json");
	plugin.storageLoadError = null;
	plugin.consecutiveStorageWriteFailures = 0;
	plugin.platformStorage = new Map();
	plugin.logger = { error() {}, info() {}, verbose() {}, warn() {} };
	plugin.subscriptions = { queueTreeBroadcast() {} };
	return plugin;
}

function seed(plugin, count) {
	for (let i = 1; i <= count; i += 1) {
		const exportId = `1:${String(i).padStart(3, "0")}`;
		plugin.platformStorage.set(exportId, {
			exportId,
			sourceExportId: String(i).padStart(3, "0"),
			platformName: `platform-${i}`,
			platformIndex: i,
			instanceId: 1,
			exportData: { payload: `body-${i}` },
			exportMetrics: null,
			timestamp: 1000 + i,
			size: 10,
		});
	}
}

test("eviction drops the OLDEST exports and keeps the cap exactly", t => {
	const plugin = makePlugin(t);
	seed(plugin, 5);

	plugin.cleanupOldExports(3);

	assert.equal(plugin.platformStorage.size, 3);
	assert.deepEqual([...plugin.platformStorage.keys()].sort(), ["1:003", "1:004", "1:005"]);
	assert.ok(!plugin.platformStorage.has("1:001"), "oldest by timestamp must go first");
	assert.ok(!plugin.platformStorage.has("1:002"));
});

test("eviction is a no-op when the store is at or under the cap", t => {
	const plugin = makePlugin(t);
	seed(plugin, 3);

	plugin.cleanupOldExports(3);
	assert.equal(plugin.platformStorage.size, 3);

	plugin.cleanupOldExports(10);
	assert.equal(plugin.platformStorage.size, 3);
});
