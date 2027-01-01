"use strict";

// After a failed or unanswered import the dialog says whether a platform exists or may exist, and where to look before trying again.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { InternalServerError, InvalidMessage, PermissionError, SessionLost, UnavailableError } = require("@clusterio/lib");
const { messages, transferCluster } = require("./controller-harness.cjs");
const { startPage } = require("./page-harness.cjs");
const { importBlueprint, versionNumber } = require("../dist/node/shared/blueprint-import.js");

const blueprint = `0${zlib.deflateSync(JSON.stringify({ blueprint: { label: "Miner", version: versionNumber([2, 1, 22, 1]),
	entities: [{ entity_number: 1, name: "space-platform-hub", position: { x: 0, y: 0 } }], tiles: [{ name: "space-platform-foundation", position: { x: 0, y: 0 } }] } })).toString("base64")}`;
const upload = JSON.stringify({ platform_name: "Hauler", platform: { force: "player" }, entities: [] });
const tree = { hosts: [{ hostId: 1, instances: [{ instanceId: 2, instanceName: "Vulcanus", connected: true, status: "running", platforms: [] }] }], unassignedInstances: [], fileProblems: [] };

let page;
before(async () => {
	page = await startPage();
	globalThis.FileReader = class { readAsText(text) { this.result = text; setImmediate(() => this.onload()); } };
});
after(() => page?.close());

/** The text of something that was said, and the address of its link. */
const words = node => (Array.isArray(node) ? node.map(words).join("") : node?.props ? words(node.props.children) : node == null || node === false ? "" : String(node));
const link = node => (Array.isArray(node) ? node.map(link).find(Boolean) : node?.props ? node.props.href ?? link(node.props.children) : undefined);

/** Chooses the file and the server and presses the button. */
async function submit(t, text, plugin, { snapshot, state = {}, name } = {}) {
	let closed = 0;
	const shown = await page.open(t, "/web/shared/ImportModal.tsx", { open: true, plugin, snapshot, onClose: () => { closed++; },
		state: { tree, canViewLogs: true, ...state } });
	if (text) await shown.settle(() => shown.find((_props, node) => node.nodeName === "LABEL").props.onChange({ fileList: [{ originFileObj: text }] }));
	await shown.settle(() => shown.find(props => props["aria-label"] === "Destination instance").props.onChange(2));
	if (name) await shown.settle(() => shown.find(props => props.placeholder?.startsWith("Platform name")).props.onChange({ target: { value: name } }));
	const ok = snapshot ? "Restore platform" : text === blueprint ? "Build platform" : "Import";
	await shown.click(ok);
	return { ...shown, closed: () => closed, blocked: () => shown.button(ok).props.disabled, href: () => shown.find(props => props.href)?.props.href };
}

/** What the game server answers when the game stops answering at one step of the build. */
function brokenAt(step) {
	const replies = Object.entries({ version: { version: "2.1.22" }, upload: {}, build: { surface: "platform-7", platformIndex: 7, tilesSet: 1, ghosts: 1 }, revive: {} });
	return importBlueprint({ text: blueprint, name: "Miner", send: async () => {
		// After the failure only the clean-up is left.
		const [at, reply] = replies.shift() ?? [];
		if (at !== step) return JSON.stringify({ success: true, ...reply });
		replies.length = 0;
		throw new Error("the game did not answer");
	} });
}

test("a build that fails after the platform was created names the platform, its number and its server", async t => {
	const result = await brokenAt("revive");
	assert.deepEqual([result.failedStep, result.report.platformIndex], ["revive", 7]);
	const shown = await submit(t, blueprint, { importBlueprint: async () => ({ ...result, platformName: "Miner", targetInstanceId: 2 }) });
	assert.match(shown.text(), /"Miner" \(platform 7\) exists on Vulcanus.*not complete/);
	assert.match(shown.text(), /before you try again.*second platform/);
	assert.match(shown.text(), /the game did not answer/);
	assert.equal(shown.blocked(), true, "a second press would build a second platform");
	assert.equal(shown.closed(), 0);
});

test("a build that fails while the platform is created says that one may exist", async t => {
	const result = await brokenAt("build");
	assert.deepEqual([result.failedStep, result.report.platformIndex], ["build", null]);
	const shown = await submit(t, blueprint, { importBlueprint: async () => ({ ...result, platformName: "Miner", targetInstanceId: 2 }) });
	assert.match(shown.text(), /"Miner" may exist on Vulcanus/);
	assert.match(shown.text(), /Look at the platforms of Vulcanus before you try again/);
	assert.equal(shown.blocked(), true);
});

for (const [when, answer] of Object.entries({
	"before the platform was created": () => brokenAt("upload"),
	"before the game was asked": async () => ({ success: false, error: "The server is paused. No platform was built." }),
})) {
	test(`a build that fails ${when} says so, and can be tried again`, async t => {
		const result = await answer();
		const shown = await submit(t, blueprint, { importBlueprint: async () => result });
		assert.match(shown.text(), /No platform was built/);
		assert.doesNotMatch(shown.text(), /may exist|exists on/);
		assert.equal(shown.blocked(), false);
	});
}

test("a build whose answer was lost between the servers says that the result is unknown", async t => {
	const { world, start } = await transferCluster(t);
	const { answer } = world;
	let failure;
	world.answer = async (instanceId, message) => { if (message instanceof messages.ImportBlueprintPlatformRequest) throw failure; return answer(instanceId, message); };
	const controller = await start();
	const ask = () => controller.request(new messages.ImportBlueprintRequest({ targetInstanceId: 2, blueprintString: blueprint }));

	failure = new SessionLost("Session Lost");
	const lost = await ask();
	assert.deepEqual([lost.success, lost.outcomeUnknown], [false, true]);
	assert.match(lost.error, /unknown whether the platform was built/);
	assert.doesNotMatch(lost.error, /Session Lost/, "the raw error belongs in the log");
	assert.ok(controller.log.some(({ level, message }) => level === "error" && message.includes("Session Lost")));
	assert.match(controller.log.at(-1).message, /blueprint build of "Miner" on "server 2" \(2\): the result is unknown, "The server sent no result, .*"$/);
	const shown = await submit(t, blueprint, { importBlueprint: async () => lost });
	assert.match(shown.text(), /unknown whether "Miner" was built on Vulcanus/);
	assert.match(shown.text(), /Look at the platforms of Vulcanus before you try again/);
	assert.equal(shown.blocked(), true);

	failure = new UnavailableError("Instance is not running.");
	const refused = await ask();
	assert.deepEqual([refused.success, refused.outcomeUnknown], [false, undefined]);
	assert.match(refused.error, /not running.*No platform was built/);
});

for (const [what, text, method] of [["blueprint", blueprint, "importBlueprint"], ["JSON", upload, "importUploadedExport"]]) {
	test(`${what}: a lost answer to the page is called unknown, with the place to look, and a missing permission refused`, async t => {
		for (const error of [new SessionLost("Session Lost"), new InternalServerError("Cannot read properties of undefined")]) {
			const shown = await submit(t, text, { [method]: async () => { throw error; } });
			assert.match(shown.text(), /unknown whether/);
			assert.match(shown.text(), /platforms of Vulcanus before you try again/);
			assert.doesNotMatch(shown.text(), /Cannot read/, "the raw error belongs in the log");
			assert.equal(shown.blocked(), true);
			assert.equal(shown.href(), what === "JSON" ? "/surface-export?tab=logs" : undefined, "a blueprint has no entry in the history");
		}
		const denied = await submit(t, text, { [method]: async () => { throw new PermissionError("Permission denied"); } });
		assert.match(denied.text(), /refused.*Permission denied/);
		assert.doesNotMatch(denied.text(), /unknown/);
		assert.equal(denied.blocked(), false);
	});
}

test("an accepted JSON import is confirmed with a link to its entry in the history", async t => {
	const answer = { success: true, operationId: "import_1", platformName: "Hauler", targetInstanceId: 2 };
	const shown = await submit(t, upload, { importUploadedExport: async () => answer });
	assert.equal(shown.said.length, 1);
	const { level, content } = shown.said[0];
	assert.equal(level, "success");
	assert.match(words(content), /import of "Hauler" to Vulcanus has started/);
	assert.equal(link(content), "/surface-export?tab=logs&transfer=import_1");
	assert.equal(shown.closed(), 1);
	const restricted = await submit(t, upload, { importUploadedExport: async () => answer }, { state: { canViewLogs: false } });
	assert.equal(link(restricted.said[0].content), undefined, "the link leads to a tab that this user cannot open");
	const restored = await submit(t, null, { importUploadedExport: async () => answer }, { snapshot: { exportId: "1:x", timestamp: 1, platformName: "Hauler" } });
	assert.match(words(restored.said[0].content), /restore of "Hauler" to Vulcanus has started/);
});

test("an import that the server did not confirm is not called started", async t => {
	const { world, start } = await transferCluster(t);
	const { answer } = world;
	world.answer = async (instanceId, message) => { if (message instanceof messages.ImportPlatformRequest) throw new SessionLost("Session Lost"); return answer(instanceId, message); };
	const controller = await start();
	const result = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: JSON.parse(upload) }));
	assert.deepEqual([result.success, result.outcomeUnknown], [true, true]);
	assert.match(controller.log.at(-1).message, /import of "Hauler".*: the result is unknown$/);
	const shown = await submit(t, upload, { importUploadedExport: async () => result });
	const { level, content } = shown.said[0];
	assert.equal(level, "warning");
	assert.match(words(content), /Vulcanus has not confirmed the import of "Hauler"/);
	assert.equal(link(content), `/surface-export?tab=logs&transfer=${encodeURIComponent(result.operationId)}`);
});

test("an upload that broke off without an answer of the game is not called started", async t => {
	const { world, start } = await transferCluster(t);
	const { answer } = world;
	world.answer = async (instanceId, message) => message instanceof messages.ImportPlatformRequest
		? { success: false, admissionUncertain: true, error: "Import admission unconfirmed" } : answer(instanceId, message);
	const controller = await start();
	const result = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: JSON.parse(upload) }));
	assert.deepEqual([result.success, result.outcomeUnknown], [true, true]);
	assert.match(controller.log.at(-1).message, /import of "Hauler".*: the result is unknown$/);
	const shown = await submit(t, upload, { importUploadedExport: async () => result }, { state: { canViewLogs: false } });
	assert.equal(shown.said[0].level, "warning");
	assert.match(words(shown.said[0].content), /Look at the platforms of Vulcanus before you try again/, "without the logs there is no other place to look");
});

test("a platform name that is too long is corrected in the dialog, and is not called an unknown result", async t => {
	let asked = 0;
	// Clusterio itself refuses the message, because the name breaks its schema.
	const shown = await submit(t, blueprint, { importBlueprint: async () => { asked++; throw new InvalidMessage("Request ImportBlueprintRequest failed validation"); } }, { name: "x".repeat(101) });
	assert.match(shown.text(), /platform name is longer than 100 characters/);
	assert.doesNotMatch(shown.text(), /unknown|lost/);
	assert.equal(shown.blocked(), false);
	assert.equal(asked, 0);
});

test("a restore whose answer was lost says so and links to the attempt", async t => {
	let request;
	const shown = await submit(t, null, { importUploadedExport: async sent => { request = sent; throw new SessionLost("Session Lost"); } }, { snapshot: { exportId: "1:x", timestamp: 1, platformName: "Hauler" } });
	assert.match(shown.text(), /unknown whether/);
	assert.equal(shown.href(), `/surface-export?tab=logs&transfer=${encodeURIComponent(`restore:${request.restoreRequestId}`)}`);
	assert.equal(shown.blocked(), true);
});
