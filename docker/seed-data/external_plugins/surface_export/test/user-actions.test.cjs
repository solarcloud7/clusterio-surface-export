"use strict";

// The log says which user asked for what, and why it was refused. The lines never hold a whole ship or blueprint.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { deflateSync } = require("node:zlib");
const { messages, pageRequest, sendFromGame, sendFromPage, transferCluster } = require("./controller-harness.cjs");

const { versionNumber } = require("../dist/node/shared/blueprint-import.js");

const SECRET = "inside-of-the-ship", RESTORE = "11111111-2222-4333-8444-555555555555";
const LINEAGE = "lineage:boot:7";
const blueprint = `0${deflateSync(JSON.stringify({ blueprint: { label: "Miner", version: versionNumber([2, 1, 22, 1]),
	entities: [{ entity_number: 1, name: "space-platform-hub", position: { x: 0, y: 0 } }, { entity_number: 2, name: SECRET, position: { x: 3, y: 0 } }],
	tiles: [{ name: "space-platform-foundation", position: { x: 0, y: 0 } }] } })).toString("base64")}`;
const upload = { platform_name: "Hauler", platform: { force: "player", note: SECRET }, entities: [{ name: SECRET }] };

/** A cluster with a stored ship and a quarantined one on server 1. User 1 is anna. */
async function cluster(t) {
	const { db, world, start } = await transferCluster(t);
	await db.write("surface_export_storage.json", [{ exportId: "1:stored", platformName: "Keeper", platformIndex: 5, instanceId: 1, timestamp: 1, size: 9,
		exportData: { ...upload, platform_name: "Keeper" } }]);
	const answer = world.answer;
	world.answer = async (instanceId, message) => {
		const special = world.special?.(message);
		if (special) return special;
		if (message instanceof messages.LineageCandidatesRequest) {
			return { success: true, epoch: "e", platforms: [{ platformIndex: 7, platformUid: "boot:7", hadIdentity: true, lineage: LINEAGE, generation: 0,
				hubUnitNumber: 7, surfaceIndex: 7, platformName: "Lost", forceName: "player", lockKind: "quarantine", state: "quarantine", passengers: 0 }] };
		}
		if (message instanceof messages.ApplyLineageResolutionRequest) return { success: true, platformUid: "boot:7" };
		return answer(instanceId, message);
	};
	const controller = await start();
	controller.plugin.controller.wsServer.controlConnections.set(1, { user: { name: "anna", checkPermission() {} } });
	return { db, world, controller, lines: () => controller.log.filter(entry => entry.level === "audit").map(entry => entry.message) };
}

const decide = extra => new messages.ResolvePlatformLineageRequest({ instanceId: 1, platformIndex: 7, platformUid: "boot:7", action: "release", requestId: "req-00000001", ...extra });

const ACTIONS = {
	"a transfer from the page": [pageRequest(3), /^User "anna": transfer of "Platform #3" \(platform 3\) from "server 1" \(1\) to "server 2" \(2\), operation "\S+": accepted$/],
	"a refused transfer": [new messages.StartPlatformTransferRequest({ ...pageRequest(3), platformName: "Iron", targetInstanceId: 9 }),
		/^User "anna": transfer of "Iron" \(platform 3\) from "server 1" \(1\) to an unknown server \(9\): did not succeed, "Invalid source, destination or platform"$/],
	"a transfer of a stored export": [new messages.TransferPlatformRequest({ exportId: "1:stored", targetInstanceId: 2 }),
		/^User "anna": transfer of "Keeper" \(platform 5\) from "server 1" \(1\) to "server 2" \(2\), operation "1:stored": /],
	"an import": [new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: upload }),
		/^User "anna": import of "Hauler" from a file to "server 2" \(2\), operation "\S+": accepted$/],
	"a refused import": [new messages.ImportUploadedExportRequest({ targetInstanceId: 9, exportData: upload }),
		/^User "anna": import of "Hauler" from a file to an unknown server \(9\): did not succeed, "Target instance not found: 9"$/],
	"a restore": [new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: {}, restoreExportId: "1:stored", restoreRequestId: RESTORE }),
		new RegExp(`^User "anna": restore of "Keeper" from the stored export "1:stored" to "server 2" \\(2\\), operation "restore:${RESTORE}": accepted$`)],
	"a blueprint build": [new messages.ImportBlueprintRequest({ targetInstanceId: 2, blueprintString: blueprint }),
		/^User "anna": blueprint build of "Miner" on "server 2" \(2\): accepted$/],
	"a refused blueprint": [new messages.ImportBlueprintRequest({ targetInstanceId: 2, blueprintString: `{"${SECRET}` }),
		/^User "anna": blueprint build of a ship without a known name on "server 2" \(2\): did not succeed, "The blueprint string was refused: .*"$/],
	"a download of a ship": [new messages.ExportPlatformForDownloadRequest({ sourceInstanceId: 1, sourcePlatformIndex: 3 }),
		/^User "anna": download of "ship 3" \(platform 3\) from "server 1" \(1\), operation "\S+": accepted$/],
	"a download of a stored export": [new messages.GetStoredExportRequest({ exportId: "1:stored" }),
		/^User "anna": download of "Keeper" \(platform 5\) from "server 1" \(1\), operation "1:stored": accepted$/],
	"a download of an unknown export": [new messages.GetStoredExportRequest({ exportId: "1:gone" }),
		/^User "anna": download of a ship without a known name, operation "1:gone": did not succeed, "Export not found: 1:gone"$/],
	"a change of links": [new messages.SetGatewayLinkRequest({ link: [], unlink: [[1, 2]] }),
		/^User "anna": change of the links between servers \(unlink "server 1" \(1\) and "server 2" \(2\)\): accepted$/],
	"a refused change of links": [new messages.SetGatewayLinkRequest({ link: [[1, 9]], unlink: [] }),
		/^User "anna": change of the links between servers \(link "server 1" \(1\) and an unknown server \(9\)\): did not succeed, "Unknown instance 9"$/],
	"a decision about a duplicate": [decide(), /^User "anna": decision "release" about the quarantined ship "Lost" \(platform 7\) on "server 1" \(1\), operation "req-00000001": accepted$/],
	"a refused decision": [decide({ platformUid: "boot:8" }), /^User "anna": decision "release" about the quarantined ship platform 7 on "server 1" \(1\), operation "req-00000001": did not succeed, "This copy changed or is no longer quarantined; refresh and choose again"$/],
	"an abandon without its decision": [new messages.AbandonPlatformResolutionRequest({ requestId: "req-00000002" }),
		/^User "anna": abandon of the decision about a quarantined ship, operation "req-00000002": did not succeed, "No resolution has this request ID"$/],
};

for (const [name, [request, expected]] of Object.entries(ACTIONS)) {
	test(`${name} writes one audit line with the user`, async t => {
		const { controller, lines } = await cluster(t);
		await controller.request(request);
		assert.equal(lines().length, 1, JSON.stringify(controller.log));
		assert.match(lines()[0], expected);
		assert.ok(!JSON.stringify(controller.log).includes(SECRET), "a line holds a part of the ship or the blueprint");
	});
}

test("an abandoned decision names the ship and the server", async t => {
	const { world, controller, lines } = await cluster(t);
	world.special = message => message instanceof messages.ApplyLineageResolutionRequest ? { success: false, error: "busy" } : null;
	await controller.request(decide());
	await controller.request(new messages.AbandonPlatformResolutionRequest({ requestId: "req-00000001" }));
	assert.match(lines()[1], /^User "anna": abandon of the decision "release" about the quarantined ship "Lost" \(platform 7\) on "server 1" \(1\), operation "req-00000001": /);
});

test("closing an upload without its result names the ship and the server", async t => {
	const { controller, lines } = await cluster(t);
	const { operationId } = await controller.request(new messages.ImportUploadedExportRequest({ targetInstanceId: 2, exportData: upload }));
	const close = id => controller.request(new messages.CloseUnknownUploadRequest({ operationId: id }));
	assert.deepEqual(await close(operationId), { success: true });
	assert.equal((await close(operationId)).success, false);
	assert.equal((await close("import_none")).success, false);
	const closed = "This upload is no longer open. Refresh the page to see its state.";
	assert.deepEqual(lines().slice(1), [
		`User "anna": close of the upload of "Hauler" to "server 2" (2) without its result, operation "${operationId}": accepted`,
		`User "anna": close of the upload of "Hauler" to "server 2" (2) without its result, operation "${operationId}": did not succeed, "${closed}"`,
		`User "anna": close of the upload of a ship without a known name without its result, operation "import_none": did not succeed, "${closed}"`,
	]);
});

test("a decision that stopped halfway is not called refused or failed", async t => {
	const { db, world, controller, lines } = await cluster(t);
	world.special = message => {
		if (!(message instanceof messages.ApplyLineageResolutionRequest)) return null;
		db.onWrite("surface_export_lineage_registry.json", async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); });
		return { success: true, platformUid: "boot:7" };
	};
	const answer = await controller.request(decide());
	assert.deepEqual([answer.success, answer.status], [false, "in_progress"]);
	assert.match(lines()[0], /operation "req-00000001": not finished, "The controller could not save surface_export_lineage_registry\.json\./);
});

test("an abandon says whether the decision was really abandoned", async t => {
	const { world, controller, lines } = await cluster(t);
	const abandon = requestId => controller.request(new messages.AbandonPlatformResolutionRequest({ requestId }));
	world.special = message => { if (message instanceof messages.ApplyLineageResolutionRequest) throw new Error("no answer"); };
	assert.equal((await controller.request(decide())).status, "in_progress");
	assert.match(lines()[0], /: decision .*operation "req-00000001": not finished, ".*\(no answer\).*"$/, "server 1 has not carried it out");
	assert.equal((await abandon("req-00000001")).status, "failed");
	assert.match(lines()[1], /: abandon .*operation "req-00000001": accepted$/);

	world.special = null;
	assert.equal((await controller.request(decide({ requestId: "req-00000002" }))).status, "completed");
	await abandon("req-00000002");
	assert.match(lines()[3], /: abandon .*operation "req-00000002": did not succeed$/, "the ship was already released");
});

test("the log says under which number a queued transfer continues", async t => {
	const { controller, lines } = await cluster(t);
	await sendFromPage(controller, "1:job");
	const queued = lines()[0].match(/operation "(\S+)"/)[1];
	assert.ok(controller.log.some(({ message }) => message === `Queued transfer ${queued} continues as transfer 1:job`), JSON.stringify(controller.log));
});

test("a transfer that the game asks for is not logged as an action of a user", async t => {
	const { controller, lines } = await cluster(t);
	assert.equal((await sendFromGame(controller)).success, true);
	assert.deepEqual(lines(), []);
});

test("looking at the page writes nothing", async t => {
	const { controller, lines } = await cluster(t);
	for (const look of [new messages.GetPlatformTreeRequest({}), new messages.ListExportsRequest(), new messages.ListTransactionLogsRequest({}),
		new messages.GetTransactionLogRequest({ transferId: "latest" }), new messages.GetGatewaysRequest(), new messages.ListLineageConflictsRequest({})]) {
		await controller.request(look);
	}
	assert.deepEqual(lines(), []);
});

test("a name with a line break stays in its line, and a long one is cut", async t => {
	const { controller, lines } = await cluster(t);
	const evil = `Ship\r\n2026 [audit] User "bob": transfer\u2028next\u0085end\u202e`;
	await controller.request(new messages.StartPlatformTransferRequest({ ...pageRequest(3), platformName: evil }));
	await controller.request(new messages.GetStoredExportRequest({ exportId: "x\n".repeat(5000) }));
	for (const line of lines()) {
		assert.doesNotMatch(line, /[\p{C}\p{Zl}\p{Zp}]/u);
		assert.ok(line.length < 800, `the line has ${line.length} characters`);
	}
	assert.match(lines()[0], /Ship\\r\\n2026/);
});

test("a long reason is cut, so a line cannot hold a whole ship", async t => {
	const { controller, lines } = await cluster(t);
	controller.plugin.recoveryReservations.has = () => { throw new Error(`${"x".repeat(5000)}\nnext`); };
	await assert.rejects(controller.request(new messages.ExportPlatformForDownloadRequest({ sourceInstanceId: 1, sourcePlatformIndex: 3 })));
	assert.match(lines()[0], /did not succeed, "x{300}"$/);
});

test("a user who leaves during a download is still named, and a request that breaks is logged as failed", async t => {
	const { world, controller, lines } = await cluster(t);
	world.special = () => controller.plugin.controller.wsServer.controlConnections.clear();
	await controller.request(new messages.ExportPlatformForDownloadRequest({ sourceInstanceId: 1, sourcePlatformIndex: 3 }));
	assert.match(lines()[0], /^User "anna"/);
	controller.plugin.recoveryReservations.set(1, {});
	await assert.rejects(controller.request(new messages.ExportPlatformForDownloadRequest({ sourceInstanceId: 1, sourcePlatformIndex: 3 })), /reconciling/);
	assert.match(lines()[1], /^An unknown user: download of platform 3 from "server 1" \(1\): did not succeed, "Instance is reconciling its loaded save; retry after recovery completes"$/);
});
