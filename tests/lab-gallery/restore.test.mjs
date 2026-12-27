import assert from "node:assert/strict";
import { test } from "node:test";
import { createBatchLifecycle } from "./batch-lifecycle.mjs";
import { checkRestore, exerciseRestore, expectedShip, oldContents, RestoreMismatch, shipLua, shipName } from "./restore.mjs";

const pin = "2.1.25";
const missing = "Not in the file, so not compared: the state of each machine, the settings and wires of the machines, the hub's automatic requests, whether surface conditions are ignored.";

// What the offline game answered for a good run and for a machine that was not placed.
function proof() {
	const ship = (index, fresh, values = {}) => ({ engine: pin, index, fresh, paused: true, values: { ...structuredClone(expectedShip), ...values } });
	const { biochamber, ...machines } = expectedShip.machines;
	return {
		original: { ...ship(5, 280794), paused: false },
		kept: { ...ship(5, 279585), paused: false },
		restored: { fresh: 280794, report: { differences: 0 }, ship: ship(6, 279296) },
		old: { fresh: oldContents().fresh, report: { differences: 0, notes: [missing] }, ship: ship(7, oldContents().fresh - 700) },
		broken: { fresh: 280794, ship: ship(8, 278716, { machine: "missing", modules: "missing", ingredients: "missing", machines }),
			report: { differences: 6, lines: ["jelly: 24 in the stored copy, 0 on the ship", "biochamber at (6.5, -3.5) is missing"] } },
	};
}
const mismatch = field => error => error instanceof RestoreMismatch && error.field === field;
const unclear = error => !(error instanceof RestoreMismatch);

test("a ship that comes back whole passes", () => checkRestore(proof(), pin));

test("every changed reading of a restored ship fails, whichever file it came from", () => {
	for (const which of ["restored", "old"]) {
		for (const field of Object.keys(expectedShip)) {
			const changed = proof();
			changed[which].ship.values[field] = "something else";
			assert.throws(() => checkRestore(changed, pin), mismatch(field), which + " " + field);
		}
		const plates = proof();
		plates[which].ship.values.chest[1][0] = "1 iron-plate normal x99";
		assert.throws(() => checkRestore(plates, pin), mismatch("chest"));
	}
});

test("food may only get older, and only a little", () => {
	for (const which of ["restored", "old"]) {
		for (const change of [1, -7201]) {
			const changed = proof();
			changed[which].ship.fresh = changed[which].fresh + change;
			assert.throws(() => checkRestore(changed, pin), mismatch("freshness"), `${which} ${change}`);
		}
	}
	const uncertain = proof();
	uncertain.old.fresh = NaN;
	assert.throws(() => checkRestore(uncertain, pin), unclear);
});

test("a restored ship has to arrive paused", () => {
	const flying = proof();
	flying.restored.ship.paused = false;
	assert.throws(() => checkRestore(flying, pin), mismatch("pause"));
});

test("a missing or foreign reading is no proof", () => {
	for (const damage of [
		p => { delete p.restored.ship.values.wall; },
		p => { p.restored.ship = { success: false, error: "missing ship" }; },
		p => { p.old.ship.engine = "2.1.24"; },
		p => { p.kept.index = 9; },
		p => { p.kept.values.rounds = 6; },
		p => { p.original.fresh = 100; },
		p => { delete p.restored.report; },
		p => { p.old.report.notes = undefined; },
		p => { p.restored.report.notes = [missing]; },
	]) {
		const changed = proof();
		damage(changed);
		assert.throws(() => checkRestore(changed, pin), unclear, damage.toString());
	}
});

test("a list with an entry for an equal ship fails", () => {
	const wrong = proof();
	wrong.old.report = { differences: 1, lines: ["stone-wall at (12.5, -4.5) is missing"], notes: [missing] };
	assert.throws(() => checkRestore(wrong, pin), mismatch("list of differences"));
});

test("the broken restore has to be noticed by the comparison and by the list", () => {
	const unbroken = proof();
	unbroken.broken.ship = unbroken.restored.ship;
	assert.throws(() => checkRestore(unbroken, pin), /missed a machine/);
	const silent = proof();
	silent.broken.report = { differences: 0 };
	assert.throws(() => checkRestore(silent, pin), /does not name what is missing/);
	const deleted = proof();
	deleted.broken.ship = { success: false, error: "missing ship" };
	assert.throws(() => checkRestore(deleted, pin), unclear);
});

test("the stored file is what the released version wrote for this ship", () => {
	const { outside, contents } = oldContents();
	assert.equal(contents.schema_version, "2.0.0");
	assert.equal(contents.factorio_version, pin);
	assert.equal(outside.platform_name, shipName);
	// Readings that only newer versions store.
	assert.deepEqual([contents.verification.entity_flags, contents.verification.settings, contents.platform.construction_requests], [undefined, undefined, undefined]);
	assert.deepEqual(contents.verification, outside.verification);
	assert.deepEqual(contents.verification.fluid_counts, { "water@15.0C": 12345.5, "steam@500.0C": 1000 });
	assert.deepEqual(contents.verification.item_counts, { "iron-plate": 300, "processing-unit:rare": 5, "yumako-mash": 30, jelly: 24,
		"speed-module-2:rare": 1, "efficiency-module": 1, "productivity-module-3:legendary": 1, "iron-gear-wheel": 8, "copper-plate:rare": 7,
		"bioflux:uncommon": 3, "firearm-magazine:rare": 1, "electronic-circuit:legendary": 11 });
	const machines = {};
	for (const { name } of contents.entities) machines[name] = (machines[name] ?? 0) + 1;
	assert.deepEqual(machines, expectedShip.machines);
	assert.deepEqual([...new Set(contents.tiles.map(t => t.name))].sort(), ["concrete", "space-platform-foundation"]);
	assert.deepEqual(contents.platform.schedule.records.map(r => r.station), ["nauvis", "vulcanus"]);
	assert.equal(contents.entities.find(e => e.name === "accumulator").specific_data.energy, expectedShip.charge);
	assert.equal(contents.entities.find(e => e.name === "stone-wall").health, expectedShip.wall);
});

// The two servers, the controller and its command line. Each restore needs a second look before it is finished.
function fakeCluster(sample, { status = "completed", refuse = false, damage = false } = {}) {
	const calls = [], operations = [];
	const faults = [];
	let reads = 0, armed = "nil";
	const reply = value => "a line of the log\n" + JSON.stringify(value) + "\n";
	const cluster = {
		sleep: async () => {},
		docker: args => calls.push(args),
		rcon: (host, command) => { calls.push([host, command]); return "QUEUED:1_restore-ship_5"; },
		fetchTransferSummaries: () => reads++ % 2 ? operations.map(transferId => ({ transferId, status, error: "the reason" })) : null,
		lua: (host, body) => {
			const fault = /sx_gallery_faults=(\S+)/.exec(body);
			if (fault) { armed = fault[1]; faults.push(armed); return { success: true }; }
			if (body.includes("async_job_results")) {
				const which = ["restored", "old", "broken"][operations.findIndex(id => body.includes(`"${id}"`))];
				assert.equal(armed, which === "broken" ? "{test_force_entity_failure=true}" : damage && which === "restored" ? "{test_force_item_loss=5}" : "nil");
				return { report: sample[which].report };
			}
			const name = /name,create="([^"]+)",(true|false)/.exec(body);
			if (host === 1) return name[2] === "true" || !calls.some(c => c[0] === 1) ? sample.original : sample.kept;
			return sample[{ "restored-ship": "restored", "restored-old-file": "old", "restored-broken": "broken" }[name[1]]].ship;
		},
	};
	const ctl = (command, name, ...args) => {
		if (name === "list") return reply(calls.some(c => c[0] === "listed") ? [{ exportId: "9:1", sourceExportId: "1_restore-ship_5" }] : (calls.push(["listed"]), []));
		calls.push([name, ...args]);
		if (refuse) return reply({ success: true });
		operations.push("import:" + operations.length);
		return reply({ success: true, operationId: operations.at(-1) });
	};
	const records = [];
	return { cluster, calls, faults, records, run: () => exerciseRestore(cluster, 42, pin, p => records.push(Object.keys(p)), { ctl, damage }) };
}

test("the step uses the requests of an administrator and records every reading", async () => {
	const { run, calls, faults, records } = fakeCluster(proof());
	const result = await run();
	assert.deepEqual(records.at(-1), ["original", "kept", "restored", "old", "broken"]);
	assert.equal(records.length, 5);
	assert.equal(result.restored.ship.index, 6);
	assert.deepEqual(faults, ["{test_force_entity_failure=true}", "nil"]);
	assert.deepEqual(calls.filter(c => c[1] === "/export-platform 5"), [[1, "/export-platform 5"]]);
	const restores = calls.filter(c => c[0] === "restore-snapshot");
	assert.deepEqual(restores.map(c => [c[1], c[2], c[4]]), [["9:1", "42", "restored-ship"], ["9:1", "42", "restored-broken"]]);
	assert.notEqual(restores[0][3], restores[1][3], "Each restore is a request of its own");
	const upload = calls.find(c => c[0] === "upload-import");
	assert.deepEqual(upload.slice(2, 5), ["42", "player", "restored-old-file"]);
	assert.ok(calls.some(c => c[0] === "cp" && c[2].endsWith(":" + upload[1])), "The file has to reach the controller");
});

test("the fault mode takes plates from the first restored ship, and the step fails", async () => {
	const sample = proof();
	sample.restored.ship.values.chest[1][0] = "1 iron-plate normal x95";
	const { run, faults, records } = fakeCluster(sample, { damage: true });
	await assert.rejects(run(), mismatch("chest"));
	assert.deepEqual(faults, ["{test_force_item_loss=5}", "nil", "{test_force_entity_failure=true}", "nil"]);
	assert.equal(records.length, 5, "The readings are kept for the diagnosis");
	await assert.rejects(fakeCluster(proof(), { status: "failed", damage: true }).run(), /The restore failed: the reason/);
});

test("a restore that fails or is not accepted stops the step and takes the fault back", async () => {
	await assert.rejects(fakeCluster(proof(), { status: "failed" }).run(), /The restore failed: the reason/);
	await assert.rejects(fakeCluster(proof(), { refuse: true }).run(), /was not accepted/);
	const { run, faults } = fakeCluster({ ...proof(), broken: {} });
	await assert.rejects(run());
	assert.equal(faults.at(-1), "nil");
});

test("the Gallery's own cluster object has every function that the step uses", () => {
	const runner = createBatchLifecycle();
	for (const name of Object.keys(fakeCluster(proof()).cluster)) assert.equal(typeof runner[name], "function", name);
});

test("the Lua of the ship is one line without comments", () => {
	const lua = shipLua(shipName, true);
	assert.ok(!/\n|--/.test(lua) && lua.startsWith(`local name,create="${shipName}",true `) && lua.length < 28000, String(lua.length));
});
