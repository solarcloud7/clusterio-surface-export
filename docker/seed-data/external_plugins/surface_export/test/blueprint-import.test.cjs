"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const zlib = require("node:zlib");

const distNode = path.join(__dirname, "..", "dist", "node");
const { ControllerPlugin } = require(path.join(distNode, "controller.js"));
const { InstancePlugin } = require(path.join(distNode, "instance.js"));
const messages = require(path.join(distNode, "messages.js"));
const { MAX_BLUEPRINT_JSON_BYTES, versionNumber } = require(path.join(distNode, "shared", "blueprint-import.js"));

const encode = json => "0" + zlib.deflateSync(Buffer.from(JSON.stringify(json), "utf8")).toString("base64");
const ship = { label: "Test ship", version: versionNumber([2, 1, 22, 1]),
	entities: [{ entity_number: 1, name: "space-platform-hub", position: { x: 0, y: 0 } }],
	tiles: [{ name: "space-platform-foundation", position: { x: 0, y: 0 } }] };
const platform = encode({ blueprint: ship });
const silent = { info() {}, warn() {}, error() {}, verbose() {} };

function makeController() {
	const plugin = Object.create(ControllerPlugin.prototype);
	const sent = [];
	plugin.logger = silent;
	plugin.recoveryReservations = new Map();
	plugin.platformTree = { resolveTargetInstance: id => (id === 2 || id === 3 ? { id, instance: {} } : null) };
	plugin.autoPauseRefusal = async () => null;
	plugin.isInstanceOnline = () => true;
	plugin.controller = { sendTo: async (target, message) => {
		sent.push({ target, message });
		return { success: true, report: { complete: true, entitiesBuilt: 1, entitiesExpected: 1 } };
	} };
	return { plugin, sent };
}

test("the blueprint import request carries the string, the target instance and the platform name under the upload permission", () => {
	assert.equal(messages.ImportBlueprintRequest.permission, messages.PERMISSIONS.TRANSFER_EXPORTS);
	assert.equal(messages.ImportBlueprintRequest.dst, "controller");
	assert.equal(messages.ImportBlueprintPlatformRequest.dst, "instance");
	const request = messages.ImportBlueprintRequest.fromJSON({ targetInstanceId: 2, blueprintString: platform });
	assert.deepEqual({ ...request }, { targetInstanceId: 2, blueprintString: platform, platformName: null, targetPlanet: null });
});

test("the controller refuses an invalid blueprint string without contacting any instance", async () => {
	const { plugin, sent } = makeController();
	for (const blueprintString of ["0not-a-blueprint", encode({ blueprint_book: { blueprints: [] } }), platform.slice(0, 40),
		encode({ blueprint: { version: versionNumber([2, 1, 22]), entities: [{ name: "beacon" }] } })]) {
		const response = await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString });
		assert.equal(response.success, false);
		assert.match(response.error, /refused/);
	}
	const huge = encode({ blueprint: { ...ship, description: " ".repeat(MAX_BLUEPRINT_JSON_BYTES) } });
	const unpacked = await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString: huge });
	assert.match(unpacked.error, /refused: the blueprint is too large/);
	const named = await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString: platform, platformName: "Ship\u0007" });
	assert.match(named.error, /control characters/);
	const planet = await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString: platform, targetPlanet: "nauvis\" x" });
	assert.match(planet.error, /planet prototype name/);
	const unknown = await plugin.handleImportBlueprintRequest({ targetInstanceId: 9, blueprintString: platform });
	assert.match(unknown.error, /Target instance not found/);
	plugin.isInstanceOnline = () => false;
	assert.match((await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString: platform })).error, /offline/);
	assert.equal(sent.length, 0);
});

test("the controller forwards a valid blueprint to the chosen instance and returns its report", async () => {
	const { plugin, sent } = makeController();
	const response = await plugin.handleImportBlueprintRequest({ targetInstanceId: 3, blueprintString: platform, platformName: null, targetPlanet: null });
	assert.equal(response.success, true);
	assert.equal(response.targetInstanceId, 3);
	assert.equal(response.platformName, "Test ship");
	assert.deepEqual(response.report, { complete: true, entitiesBuilt: 1, entitiesExpected: 1 });
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].target, { instanceId: 3 });
	assert.ok(sent[0].message instanceof messages.ImportBlueprintPlatformRequest);
	assert.deepEqual({ ...sent[0].message }, { blueprintString: platform, platformName: "Test ship", targetPlanet: "nauvis" });

	await plugin.handleImportBlueprintRequest({ targetInstanceId: 2, blueprintString: platform, platformName: " Other ", targetPlanet: "vulcanus" });
	assert.deepEqual({ ...sent[1].message }, { blueprintString: platform, platformName: "Other", targetPlanet: "vulcanus" });
});

function makeInstance(reply) {
	const plugin = Object.create(InstancePlugin.prototype);
	const calls = [];
	plugin.logger = silent;
	plugin.instance = { sendRcon: async (command, expectEmpty, pluginName) => {
		calls.push({ command, expectEmpty, pluginName });
		return reply(command);
	} };
	return { plugin, calls };
}

test("the instance runs the blueprint procedure over its own RCON and refuses a second run while one is in flight", async () => {
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const { plugin, calls } = makeInstance(async () => { await gate; return JSON.stringify({ success: false, error: "no base mod" }); });
	const request = { blueprintString: platform, platformName: "Test ship", targetPlanet: "nauvis" };
	const first = plugin.handleImportBlueprintPlatformRequest(request);
	const second = await plugin.handleImportBlueprintPlatformRequest(request);
	assert.equal(second.success, false);
	assert.match(second.error, /Another blueprint import is running/);
	release();
	const result = await first;
	assert.equal(result.success, false);
	assert.equal(result.failedStep, "version");
	assert.match(result.error, /no base mod/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].expectEmpty, false);
	assert.equal(calls[0].pluginName, "surface_export");
	assert.equal((await plugin.handleImportBlueprintPlatformRequest(request)).failedStep, "version");
});
