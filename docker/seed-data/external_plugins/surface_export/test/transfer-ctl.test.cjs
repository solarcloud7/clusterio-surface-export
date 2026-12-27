"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const lib = require("@clusterio/lib");
const messages = require("../dist/node/messages.js");
const { controlWith, registeredCommands } = require("./ctl-harness.cjs");

const registered = registeredCommands();

// The arguments are what a user types. The request is what the controller must receive for them.
const CASES = [
	{
		name: "start-transfer", args: { sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2, forceName: "player" },
		Request: messages.StartPlatformTransferRequest,
		request: { sourceInstanceId: 1, sourcePlatformIndex: 5, targetInstanceId: 2, forceName: "player", targetPlanet: null },
	},
	{
		name: "transfer", args: { exportId: "1:job", instanceId: 2 }, Request: messages.TransferPlatformRequest,
		request: { exportId: "1:job", targetInstanceId: 2, sourceInstanceId: null, sourceExportId: null },
	},
	{
		name: "restore-snapshot", args: { exportId: "1:job", targetInstanceId: 2, requestId: "4f1c", platformName: "Raven copy" },
		Request: messages.ImportUploadedExportRequest,
		request: { targetInstanceId: 2, exportData: {}, restoreExportId: "1:job", restoreRequestId: "4f1c", forceName: "player",
			platformName: "Raven copy", targetPlanet: null },
	},
	{ name: "close-import", args: { operationId: "import_1" }, Request: messages.CloseUnknownUploadRequest, request: { operationId: "import_1" } },
];

async function run(t, { name, args }, answer) {
	const sent = [];
	const printed = t.mock.method(console, "log", () => {});
	const control = controlWith(async (target, message) => { sent.push({ target, message }); return answer(); });
	let error;
	try { await registered.find(command => command.name === name).handler(args, control); }
	catch (thrown) { error = thrown; }
	const lines = printed.mock.calls.map(call => call.arguments.join(" "));
	printed.mock.restore();
	return { sent, error, lines };
}

test("the names from before still reach the renamed commands", () => {
	for (const [name, old] of [["close-import", "close-upload"], ["import", "upload-import"]]) {
		assert.deepEqual(registered.find(command => command.name === name).alias, [old]);
	}
});

for (const command of CASES) {
	test(`${command.name} asks the controller once for exactly what was typed`, async t => {
		const { sent, error, lines } = await run(t, command, () => ({ success: true, transferId: "1:job" }));
		assert.equal(error, undefined);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].target, "controller");
		assert.ok(sent[0].message instanceof command.Request);
		assert.deepEqual(JSON.parse(JSON.stringify(sent[0].message)), command.request);
		assert.match(lines.join("\n"), /1:job/);
	});

	test(`${command.name} ends with an error and prints no success when it is refused`, async t => {
		for (const [answer, reason] of [
			[() => ({ success: false, error: "The destination already has this ship" }), /The destination already has this ship/],
			[() => ({ success: false }), /./],
			[() => { throw new lib.PermissionError("Permission denied"); }, /Permission denied/],
		]) {
			const { error, lines } = await run(t, command, answer);
			assert.ok(error instanceof Error, "a refused command has to fail");
			assert.match(error.message, reason);
			assert.deepEqual(lines, []);
		}
	});
}
