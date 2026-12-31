"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const lib = require("@clusterio/lib");
const { User } = require("@clusterio/controller");
const { plugin } = require("../dist/node/index.js");
const messages = require("../dist/node/messages.js");
const { SubscriptionManager } = require("../dist/node/lib/connections/subscription-manager.js");

lib.registerPluginPermissions([plugin]);

const VIEW = "surface_export.ui.view";
const EXPORTS = "surface_export.exports.list";
const TRANSFER = "surface_export.exports.transfer";
const LOGS = "surface_export.logs.view";
const RECOVERY = "surface_export.recovery.resolve";

// What a user needs for each message that a user can send, as in docs/admins/commands.md.
// Write a new row by hand. A table made from the code would agree with every mistake in it.
const REQUIRED = {
	// Look at the page
	GetPlatformTreeRequest: VIEW,
	GetRunningSettingsRequest: {
		instance: [VIEW, "core.instance.get_config"],
		passengers: [VIEW, "core.controller.get_config"],
	},
	GetGatewaysRequest: VIEW,
	GetLocationIconRequest: VIEW,
	ListLineageConflictsRequest: VIEW,
	SetSurfaceExportSubscriptionRequest: VIEW, // live log details need LOGS as well, see below
	// Read a stored export
	ListExportsRequest: EXPORTS,
	GetStoredExportRequest: EXPORTS,
	// Move, create or export a ship, or decide where ships may go
	StartPlatformTransferRequest: TRANSFER,
	TransferPlatformRequest: TRANSFER,
	ImportUploadedExportRequest: TRANSFER,
	ImportBlueprintRequest: TRANSFER,
	ExportPlatformForDownloadRequest: TRANSFER,
	SetGatewayLinkRequest: TRANSFER,
	// Read the history
	ListTransactionLogsRequest: LOGS,
	GetTransactionLogRequest: LOGS,
	// Decide which copy of a ship stays
	ResolvePlatformLineageRequest: RECOVERY,
	AbandonPlatformResolutionRequest: RECOVERY,
	// Decide that nobody waits for the result of an upload any more
	CloseUnknownUploadRequest: RECOVERY,
};

const sentByUsers = registered => registered.filter(message => [message.src].flat().includes("control"));
function requirements(message) {
	if (typeof message.permission !== "function") return message.permission;
	const rules = {};
	for (const scope of ["instance", "passengers"]) {
		const requested = [];
		message.permission({ checkPermission: name => requested.push(name) }, { data: { scope } });
		rules[scope] = requested;
	}
	return rules;
}
const permissionsOf = registered => Object.fromEntries(sentByUsers(registered).map(message => [message.name, requirements(message)]));

test("every message that a user can send needs the permission that the table names", () => {
	assert.deepEqual(permissionsOf(plugin.messages), REQUIRED);
	const offered = [...plugin.permissions.map(permission => permission.name), "core.controller.get_config", "core.instance.get_config"];
	const required = Object.values(REQUIRED).flatMap(rule => typeof rule === "string" ? [rule] : Object.values(rule).flat());
	assert.deepEqual([...new Set(required)].filter(name => !offered.includes(name)), [], "a role can grant each of them");
});

test("the table notices any changed permission, a new message and a removed one", () => {
	const differs = registered => assert.notDeepEqual(permissionsOf(registered), REQUIRED);
	for (const message of sentByUsers(plugin.messages)) {
		const others = plugin.messages.filter(other => other !== message);
		const { name, src, permission } = message;
		differs(others);
		for (const changed of [null, undefined, permission === VIEW ? EXPORTS : VIEW]) differs([...others, { name, src, permission: changed }]);
	}
	differs([...plugin.messages, { name: "NewRequest", src: ["instance", "control"], permission: TRANSFER }]);
});

function subscriber(...permissions) {
	const sent = [];
	const user = new User(new Map(), new Map([[1, { permissions: new Set(permissions) }]]), 0, "someone", new Set([1]));
	const link = { user, send: event => sent.push(event) };
	const surface = {
		surfaceExportSubscriptions: new Map(), activeTransfers: new Map(), persistedTransactionLogs: [], logRevision: 0,
		controller: { wsServer: { controlConnections: new Map([[5, link]]) } },
	};
	const manager = new SubscriptionManager(surface, lib, messages);
	return { sent, manager, subscribe: wanted => manager.handleSetSurfaceExportSubscriptionRequest(wanted, { id: 5 }) };
}

test("a user without the log permission is refused live log details, and none are sent", async () => {
	const { sent, manager, subscribe } = subscriber(VIEW, EXPORTS, TRANSFER, RECOVERY);
	await assert.rejects(subscribe({ logs: true }), lib.PermissionError);
	manager.emitLogUpdate("1:one", null);
	await subscribe({ transfers: true });
	manager.emitLogUpdate("1:one", null);
	assert.deepEqual(sent, []);
});

test("a user with the log permission receives live log details", async () => {
	const { sent, manager, subscribe } = subscriber(VIEW, LOGS);
	await subscribe({ logs: true });
	manager.emitLogUpdate("1:one", null);
	assert.deepEqual(sent.map(event => [event.constructor.name, event.transferId]), [["SurfaceExportLogUpdateEvent", "1:one"]]);
});
