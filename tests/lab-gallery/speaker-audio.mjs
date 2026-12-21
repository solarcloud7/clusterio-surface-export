import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCircuit } from "./speaker-circuit.mjs";

const json = file => JSON.parse(readFileSync(file));

export async function measureAudio(root, run, runClient) {
	const client = join(root, "ci-artifacts/client");
	const dir = join(root, "ci-artifacts", run, "reference/collision/delivery");
	const report = json(join(dir, "speaker-circuit.json"));
	const { a, b } = json(join(dir, "../startup.json"));
	const { source, destination, id } = json(join(dir, "ownership.json"));
	assert.ok(source.gone && source.receipt.uid === a.subject.uid && destination.matches && destination.held === false);
	assert.equal(destination.receipt.transfer_id, id);
	checkCircuit(report, a.subject, b.subject, destination.arrival);
	const results = {};
	for (const [phase, checkpoint, rows] of [
		["source", report.source, [report.before.source.initial.incoming]],
		["resident", report.resident, [report.before.resident.initial.resident]],
		["transferred", report.snapshot, [report.transferred.initial.incoming, report.transferred.initial.resident]],
		["reloaded", report.reloadedSave, [report.reloaded.initial.incoming, report.reloaded.initial.resident]],
	]) {
		assert.match(checkpoint.sha256, /^[a-f0-9]{64}$/);
		const targets = rows.map(row => ({ index: row.index, letter: row.parameters.volume_signal_id.name.slice(-1) }));
		const speaker = { ...checkpoint, phase, stamp: checkpoint.name.slice(8, 44), targets };
		const capture = await runClient({ speaker, scenario: "speaker", width: 1024, height: 768, scale: 1, timeoutSeconds: 120 });
		assert.equal(capture.status, "captured", capture.error);
		const work = join(client, capture.id, "work");
		assert.match(readFileSync(join(work, "user/factorio-current.log"), "utf8"),
			/Driver:disk, .*Depth:32, Channels:2, Frequency:44100/);
		const edges = readFileSync(join(work, "edges.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.equal(edges.length, rows.length * 11);
		assert.ok(edges[0].tick >= checkpoint.tick);
		const steps = readFileSync(join(work, "user/script-output/steps.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(edges.map(({ bytes, ...step }) => step), steps);
		const pcm = readFileSync(join(work, "sdlaudio.raw"));
		const sha256 = createHash("sha256").update(pcm).digest("hex");
		results[phase] = { id: capture.id, checkpoint, sha256, measurements: rows.map((row, index) =>
			measure(pcm, edges.slice(index*11, index*11+11), row)) };
		writeFileSync(join(dir, "speaker-audio.json"), JSON.stringify(results, null, 2) + "\n");
		for (const { input, readings } of results[phase].measurements) {
			console.log(phase, input, readings.map(r => r.on.toFixed(5)));
			checkResponse(readings);
		}
	}
}

function measure(pcm, edges, row) {
	const [first] = edges;
	assert.equal(first.label, "loaded");
	assert.equal(first.selected, row.selected);
	assert.equal(first.trigger, 1);
	for (const entry of edges) {
		assert.equal(entry.unit, row.speaker);
		assert.equal(entry.driver, row.driver);
		assert.equal(entry.surface, row.surface);
		assert.equal(entry.listener, row.surface);
		assert.ok(entry.energy > 0);
		assert.deepEqual(entry.parameters, row.parameters);
		assert.deepEqual(entry.circuit, row.circuit);
	}
	const readings = [];
	for (const [i, level] of [90, 20, 0, 20, 90].entries()) {
		const start = edges[1+i*2], end = edges[2+i*2];
		assert.equal(start.label, "start");
		assert.equal(end.label, "end");
		assert.equal(start.selected, level);
		assert.equal(end.selected, level);
		assert.equal(start.trigger, 0);
		assert.equal(end.trigger, 1);
		assert.equal(start.condition.fulfilled, false);
		assert.equal(end.condition.fulfilled, true);
		assert.ok(end.bytes <= pcm.length && end.bytes > start.bytes);
		readings.push({ level, start: start.bytes, end: end.bytes, ...pulse(pcm, start.bytes, end.bytes) });
	}
	return { unit: first.unit, input: row.parameters.volume_signal_id.name, readings };
}

// The pinned Linux SDL disk driver reports 44.1 kHz, stereo, 32-bit samples.
// Use equal 300 ms windows on either side of each rising edge. A 150 ms
// guard leaves the onset, command jitter and SDL buffer boundaries outside.
function rms(pcm, start, stop) {
	assert.ok(start >= 0 && stop <= pcm.length && start % 8 === 0 && stop % 8 === 0 && start < stop);
	let sum = 0;
	for (let i = start; i < stop; i += 4) {
		const sample = pcm.readFloatLE(i);
		assert.ok(Number.isFinite(sample) && Math.abs(sample) < 1, "Invalid or clipped audio");
		sum += sample * sample;
	}
	return Math.sqrt(sum * 4 / (stop - start));
}
function pulse(pcm, start, end) {
	const pad = 6615 * 8, limit = 3 * pad;
	assert.ok(start + limit < end, "Short audio window");
	return { off: rms(pcm, start-limit, start-pad), on: rms(pcm, start+pad, start+limit) };
}
function checkResponse(readings) {
	const background = Math.max(...readings.map(r => r.off));
	const [firstHigh, firstLow, zero, secondLow, secondHigh] = readings.map(r => r.on);
	const quiet = Math.max(background, zero);
	assert.ok(zero <= 2 * background, "Zero input exceeds the background control");
	assert.ok(Math.min(firstLow, secondLow) > 2 * quiet, "Low input indistinguishable from background");
	assert.ok(Math.min(firstHigh, secondHigh) > 2 * Math.max(firstLow, secondLow), "High and low inputs not separated");
}
