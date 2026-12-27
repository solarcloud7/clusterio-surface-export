// Exports a ship without a transfer, restores it on the other server through the requests of an administrator, and
// compares both ships in the game. Then the same with an export file in the oldest accepted format, and once more with
// a machine that cannot be placed: that ship has to stay, its list has to name the machine, and the comparison has to
// notice it. SX_GALLERY_BREAK_RESTORE=1 takes plates from the first restored ship, and then this step has to fail.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { inflateSync } from "node:zlib";
import { CONTROLLER, developmentCluster } from "../../tools/shared/cluster-transport.mjs";

export const oldFile = fileURLToPath(new URL("restore-2.0.0.json", import.meta.url));
export const shipName = "restore-ship";
const lua = readFileSync(new URL("restore-ship.lua", import.meta.url), "utf8").replace(/^\s*--.*$/gm, "").replace(/\s+/g, " ");
export const shipLua = (name, create = false) => `local name,create="${name}",${create} ` + lua;

// What restore-ship.lua builds. The old file holds the same ship.
export const expectedShip = {
	machine: ["rare", "bioflux", "normal", 0.25, true],
	modules: ["1 speed-module-2 rare x1", "2 efficiency-module normal x1", "4 productivity-module-3 legendary x1"],
	ingredients: ["1 yumako-mash normal x30", "2 jelly normal x24"],
	chest: ["uncommon", ["1 iron-plate normal x100", "2 copper-plate rare x7", "5 bioflux uncommon x3", "7 firearm-magazine rare x1",
		"9 electronic-circuit legendary x11"]],
	rounds: 7, wall: 175, water: "water 12345.5000 at 15.00", steam: "steam 1000.0000 at 500.00", charge: 1234567.890625,
	belt: [1, 2].flatMap(line => ["0.000", "0.250", "0.500", "0.750"].map(at => `${line} ${at} iron-gear-wheel`)),
	signals: ["1 iron-plate rare 42 none any", "3 signal-A normal -7 none any"],
	red: ["constant-combinator"], green: ["constant-combinator"], panel: ["restore-panel iron-plate, signal-A < 0"],
	cargo: ["1 iron-plate normal x100", "2 iron-plate normal x100", "3 processing-unit rare x5"],
	requests: ["1 iron-plate normal 100 200 nauvis", "3 copper-plate rare 5 none any"],
	floor: { foundation: 257, concrete: 2, under: "space-platform-foundation" },
	machines: { "space-platform-hub": 1, biochamber: 1, "steel-chest": 1, "stone-wall": 1, accumulator: 1, "storage-tank": 2,
		"transport-belt": 1, "constant-combinator": 1, "display-panel": 1 },
	schedule: [1, "nauvis time 1000000", "vulcanus no wait"],
};

// Ticks. Uncommon bioflux keeps for 2.6 hours and half of that is left, so two minutes of ageing cannot hide a loss.
const bioflux = 561600;
const maxAgeing = 7200;

export function oldContents() {
	const { payload, ...outside } = JSON.parse(readFileSync(oldFile, "utf8"));
	const contents = JSON.parse(inflateSync(Buffer.from(payload, "base64")));
	const food = contents.entities.find(e => e.name === "steel-chest").specific_data.inventories[0].items.find(i => i.name === "bioflux");
	return { outside, contents, fresh: Math.round((1 - food.spoil_percent) * bioflux) };
}

// The restored ship differs from what was stored. Anything else that goes wrong leaves the question open.
export class RestoreMismatch extends Error {
	constructor(field, before, after) {
		super(`${field} changed from ${JSON.stringify(before)} to ${JSON.stringify(after)} on the restored ship`);
		this.field = field;
	}
}

function checkOriginal(ship, pin) {
	assert.equal(ship?.engine, pin, ship?.error);
	assert.deepEqual(ship.values, expectedShip, "The original is not the ship that was built");
	assert.ok(ship.paused === false && Number.isSafeInteger(ship.index) && ship.index > 0, "Missing original");
	assert.ok(ship.fresh > 2 * maxAgeing, "The food on the original is too old to compare");
}

// fresh: the ticks that the food had left when it was stored.
function checkRestored({ ship, fresh }, pin) {
	assert.equal(ship?.engine, pin, ship?.error);
	assert.ok(Number.isSafeInteger(ship.index) && ship.index > 0, "Missing restored ship");
	for (const [field, before] of Object.entries(expectedShip)) {
		const after = ship.values?.[field];
		assert.notEqual(after, undefined, "Missing reading of " + field);
		if (!isDeepStrictEqual(after, before)) throw new RestoreMismatch(field, before, after);
	}
	assert.ok(Number.isSafeInteger(fresh), "Missing stored freshness");
	if (!(ship.fresh <= fresh && ship.fresh >= fresh - maxAgeing)) throw new RestoreMismatch("freshness", fresh, ship.fresh);
	if (ship.paused !== true) throw new RestoreMismatch("pause", true, ship.paused);
}

// What the administrator is told. A copy made by this version has every reading, the old file has none.
function checkList({ report }, notes) {
	assert.ok(Number.isSafeInteger(report?.differences), "Missing list of differences");
	if (report.differences !== 0) throw new RestoreMismatch("list of differences", [], report.lines);
	assert.deepEqual(report.notes, notes, "What could not be compared");
}

export function checkRestore({ original, kept, restored, old, broken }, pin) {
	checkOriginal(original, pin);
	checkOriginal(kept, pin);
	assert.equal(kept.index, original.index, "An export without a transfer keeps the original");
	checkRestored(restored, pin);
	checkList(restored);
	checkRestored(old, pin);
	checkList(old, ["Not in the file, so not compared: the state of each machine, the settings and wires of the machines, "
		+ "the hub's automatic requests, whether surface conditions are ignored."]);
	assert.throws(() => checkRestored(broken, pin), error => error instanceof RestoreMismatch && error.field === "machine",
		"The comparison missed a machine that was not restored");
	assert.ok(broken.report?.lines?.includes("biochamber at (6.5, -3.5) is missing")
		&& broken.report.lines.includes("jelly: 24 in the stored copy, 0 on the ship"), "The list does not name what is missing");
}

async function waitFor(cluster, what, read, timeout = 60000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const found = await read();
		if (found) return found;
		if (Date.now() >= deadline) throw new Error(`${what} did not finish within ${timeout / 1000} s`);
		await cluster.sleep(500);
	}
}

const json = (ctl, ...args) => JSON.parse(ctl("surface-export", ...args, "--output", "json").trim().split(/\r?\n/).at(-1));

// The page shows the same record. The list comes from the server that restored the ship.
async function finished(cluster, operation) {
	assert.match(operation ?? "", /^[\w:.-]+$/, "The restore was not accepted");
	const record = await waitFor(cluster, "Restore " + operation, () => cluster.fetchTransferSummaries()
		?.find(row => row.transferId === operation && ["completed", "failed", "cleanup_failed"].includes(row.status)));
	assert.equal(record.status, "completed", "The restore failed: " + record.error);
	const reply = cluster.lua(2, `for _,result in pairs(storage.async_job_results or {}) do if result.operation_id=="${operation}" then
		return {report=(result.validation or {}).restoreReport} end end return {}`.replace(/\s+/g, " "));
	return reply.report;
}

// Leaves the original on the first server and three restored ships on the second one.
export async function exerciseRestore(cluster, destinationId, pin, record,
	{ ctl = developmentCluster.ctl, damage = process.env.SX_GALLERY_BREAK_RESTORE === "1" } = {}) {
	const read = (host, name, create) => cluster.lua(host, shipLua(name, create));
	const proof = {};
	const save = (key, value) => { proof[key] = value; record(proof); };
	const built = read(1, shipName, true);
	assert.ok(built.index > 0, built.error);
	await cluster.sleep(1000); // the items on the belt close up
	save("original", read(1, shipName));

	const job = cluster.rcon(1, "/export-platform " + built.index).match(/QUEUED:([\w.-]+)/)?.[1];
	assert.ok(job, "The export was not accepted");
	const { exportId } = await waitFor(cluster, "Export " + job, () => json(ctl, "list").find(row => row.sourceExportId === job));
	save("kept", read(1, shipName));
	// Each copy gets a name of its own, as an administrator can choose.
	const restore = async (name, fault) => {
		const arm = value => assert.equal(cluster.lua(2, `storage.sx_gallery_faults=${value} return {success=true}`).success, true);
		if (fault) arm(fault);
		try {
			const reply = json(ctl, "restore-snapshot", exportId, String(destinationId), randomUUID(), name);
			const report = await finished(cluster, reply.operationId);
			return { fresh: proof.original.fresh, report, ship: read(2, name) };
		} finally { if (fault) arm("nil"); }
	};
	save("restored", await restore("restored-ship", damage && "{test_force_item_loss=5}"));

	const path = "/tmp/restore-2.0.0.json";
	cluster.docker(["cp", oldFile, CONTROLLER + ":" + path]);
	const upload = json(ctl, "upload-import", path, String(destinationId), "player", "restored-old-file");
	const report = await finished(cluster, upload.operationId);
	save("old", { fresh: oldContents().fresh, report, ship: read(2, "restored-old-file") });

	save("broken", await restore("restored-broken", "{test_force_entity_failure=true}"));
	checkRestore(proof, pin);
	return proof;
}
