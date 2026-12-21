import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const probe = readFileSync(new URL("./speaker-circuit.lua", import.meta.url), "utf8")
	.replace(/^--.*$/gm, "").replace(/\s+/g, " ");
// The note trigger T is independent of the selected volume. Keep the other
// world's volume signal on this wire at 97 to expose a swapped selection.
const sequence = [
	["initial", undefined, 1], ["off", 20, 0], ["low", 20, 1],
	["zero", 0, 1], ["high", 90, 1], ["restored", undefined, 1],
];

function checkReading(row, role, level, trigger) {
	const incoming = role === "incoming";
	const count = level ?? (incoming ? 37 : 63);
	assert.equal(row.connected, true);
	assert.equal(row.wires, 1);
	assert.ok(row.active && row.energy > 0, "Speaker must have power");
	assert.equal(row.parameters.volume_controlled_by_signal, true);
	assert.deepEqual(row.parameters.volume_signal_id, { type: "virtual", name: incoming ? "signal-C" : "signal-F" });
	assert.equal(row.parameters.playback_volume, incoming ? 0.375 : 0.625);
	assert.equal(row.selected, count, "Signal at the speaker's selected input");
	assert.equal(row.input, count, "Signal on the red network");
	assert.equal(row.other, 97);
	assert.equal(row.trigger, trigger);
	assert.deepEqual(row.condition.first_signal, { type: "virtual", name: "signal-T" });
	assert.equal(row.condition.comparator, ">");
	assert.equal(row.condition.constant, 0);
	assert.equal(row.condition.fulfilled, trigger > 0, "Live speaker trigger");
	assert.deepEqual(row.circuit, { instrument_id: 0, note_id: 1, signal_value_is_pitch: false, stop_playing_sounds: true });
}

function checkPhase(phase, role, original, owner, previous) {
	const first = phase.initial[role];
	assert.equal(first.index, owner.index);
	assert.equal(first.surface, owner.surface);
	assert.equal(first.lineage, owner.lineage);
	assert.equal(first.generation, owner.generation);
	let tick = -1;
	for (const [step, level, trigger] of sequence) {
		const sample = phase[step], row = sample[role];
		assert.ok(sample.tick > tick);
		tick = sample.tick;
		checkReading(row, role, level, trigger);
		for (const key of ["speaker", "driver", "hub", "index", "surface", "lineage", "generation"]) {
			assert.ok(row[key] !== undefined);
			assert.equal(row[key], (previous ?? first)[key], role + " " + key);
		}
		for (const key of ["parameters", "alert", "circuit", "condition", "selected", "input", "other", "trigger", "status"]) {
			assert.deepEqual(row[key], original[step][role][key], role + " " + step + " " + key);
		}
	}
}

export function checkCircuit(report, source, resident, arrival) {
	const { before, transferred, reloaded, snapshot, changed, loaded } = report;
	const moved = { ...arrival, lineage: source.lineage, generation: source.generation + 1 };
	checkPhase(before.source, "incoming", before.source, source);
	checkPhase(before.resident, "resident", before.resident, resident);
	for (const phase of [transferred, reloaded]) {
		const prior = phase === reloaded ? transferred.initial.incoming : undefined;
		checkPhase(phase, "incoming", before.source, moved, prior);
		checkPhase(phase, "resident", before.resident, resident, before.resident.initial.resident);
		assert.notEqual(phase.initial.incoming.speaker, phase.initial.resident.speaker);
	}
	assert.equal(loaded, snapshot.name);
	assert.ok(snapshot.tick >= transferred.restored.tick && changed.tick > snapshot.tick && reloaded.initial.tick >= snapshot.tick);
	for (const role of ["incoming", "resident"]) checkReading(changed[role], role, 11, 0);
}

export function speakerCircuit(cluster, source, resident, save) {
	const report = { before: {} };
	function run(host, incoming, twin, step, level, trigger) {
		for (const index of [incoming, twin]) assert.ok(index === undefined || Number.isSafeInteger(index));
		const command = `local incoming,resident=${incoming ?? "nil"},${twin ?? "nil"} ` +
			`local setup,baseline,level,trigger=${step === "setup"},${step !== "read" && level === undefined},${level ?? "nil"},${trigger ?? "nil"} `;
		return cluster.lua(host, command + probe);
	}
	async function sample(phase, key, targets, action, level, trigger) {
		let write;
		if (action) {
			write = run(...targets, action, level, trigger);
			phase[key + "Write"] = write;
			save(report);
			assert.ok(Number.isSafeInteger(write.tick), write.error);
			await cluster.sleep(150);
		}
		const row = run(...targets, "read");
		phase[key] = row;
		save(report);
		assert.ok(Number.isSafeInteger(row.tick), row.error);
		if (write) assert.ok(row.tick > write.tick, "No simulation tick since driver write");
	}
	async function sweep(phase, targets, setup = false) {
		for (const [step, level, trigger] of sequence) {
			const action = step === "initial" ? (setup ? "setup" : null) : "drive";
			await sample(phase, step, targets, action, level, trigger);
		}
	}
	return {
		async beforeTransfer() {
			await sweep(report.before.source = {}, [1, source.index, undefined], true);
			await sweep(report.before.resident = {}, [2, undefined, resident.index], true);
			if (process.env.SX_GALLERY_SPEAKER_SAVES === "1") {
				report.source = await cluster.referenceSnapshot(1, "source");
				report.resident = await cluster.referenceSnapshot(2, "resident");
				save(report);
			}
			checkPhase(report.before.source, "incoming", report.before.source, source);
			checkPhase(report.before.resident, "resident", report.before.resident, resident);
			console.log("Measured both wired speakers before transfer");
		},
		async afterDelivery(arrival) {
			// The delivery window stopped at exactly 3600 ticks. Resume the disposable destination.
			const resumed = cluster.lua(2, "assert(game.tick_paused and game.ticks_to_run==0) game.speed=1 game.tick_paused=false return {ok=true}");
			assert.equal(resumed.ok, true, resumed.error);
			const pair = [2, arrival.index, resident.index];
			await sweep(report.transferred = {}, pair);
			report.loaded = await cluster.reloadReferenceDestination(async snapshot => {
				report.snapshot = snapshot;
				await sample(report, "changed", pair, "drive", 11, 0);
			});
			await sweep(report.reloaded = {}, pair);
			if (process.env.SX_GALLERY_SPEAKER_SAVES === "1") {
				report.reloadedSave = await cluster.referenceSnapshot(2, "reloaded");
				save(report);
			}
			checkCircuit(report, source, resident, arrival);
			console.log("Both speakers retained circuit inputs and trigger response after transfer and save/reload");
		},
	};
}
