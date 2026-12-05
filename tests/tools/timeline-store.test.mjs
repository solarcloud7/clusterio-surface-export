import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = fileURLToPath(new URL("../../tools/surface-export/make-timeline-fixtures.mjs", import.meta.url));
const preview = fileURLToPath(new URL("../../tools/surface-export/preview-transfer-timeline.mjs", import.meta.url));
const shapeWording = /is neither a JSON array of transfers nor an object with a transactionLogs array/;
const emptyWording = /no entry in .* matches fixture class|No transfers with events/;

const span = { importMetrics: { total_ms: 10, total_ticks: 1, phaseSpans: [{ name: "tiles", startOffsetMs: 0, durationMs: 10 }] } };
function transfer(id, kb, events) {
	return { transferId: id, transferInfo: { platformName: id, artifactSizeBytes: kb * 1024 }, events };
}
const ENTRIES = [
	transfer("workhorse", 120, [{ eventType: "transfer_created", elapsedMs: 0, timestampMs: 0 }, { eventType: "transfer_completed", elapsedMs: 6000, timestampMs: 6000, ...span }]),
	transfer("omnibus", 87, [{ eventType: "transfer_created", elapsedMs: 0 }, { eventType: "transfer_completed", elapsedMs: 900, ...span }]),
	transfer("tiny", 2, [{ eventType: "transfer_created", elapsedMs: 0 }, { eventType: "transfer_completed", elapsedMs: 300, ...span }]),
	transfer("failed", 10, [{ eventType: "validation_timeout", elapsedMs: 100 }, { eventType: "transfer_failed", elapsedMs: 200 }]),
	transfer("slow", 10, [{ eventType: "transfer_created", elapsedMs: 0 }, { eventType: "transfer_completed", elapsedMs: 7000, transmissionMs: 6000 }]),
];

function workspace(t) {
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "timeline-store-")));
	assert.ok(root.startsWith(realpathSync.native(tmpdir()) + path.sep));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function store(root, name, text) {
	const file = path.join(root, name);
	writeFileSync(file, text);
	return file;
}

function run(script, args) {
	return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 15000 });
}

const WRONG_SHAPES = [
	["an empty object", "{}"],
	["an object whose transactionLogs is an object", "{\"transactionLogs\": {}}"],
	["an object whose transactionLogs is null", "{\"transactionLogs\": null}"],
	["null", "null"],
	["a string", "\"[]\""],
	["a number", "5"],
	["an array holding null", "[null]"],
	["an array holding a number", "[1]"],
	["a store wrapped in another array", JSON.stringify([ENTRIES])],
	["a transactionLogs array holding null", "{\"transactionLogs\": [null]}"],
];

for (const [label, text] of WRONG_SHAPES) {
	test(`make-timeline-fixtures refuses ${label} as a store, naming the file, instead of reading it as empty`, t => {
		const root = workspace(t);
		const file = store(root, "store.json", text);
		const out = path.join(root, "fixtures.json");
		const result = run(fixtures, [file, "--out", out]);
		assert.notEqual(result.status, 0, result.stdout);
		assert.ok(result.stderr.includes(file), result.stderr);
		assert.match(result.stderr, shapeWording);
		assert.doesNotMatch(result.stderr, emptyWording);
		assert.throws(() => readFileSync(out), { code: "ENOENT" });
	});

	test(`preview-transfer-timeline refuses ${label} as a --log store, naming the file, instead of reading it as empty`, t => {
		const root = workspace(t);
		const file = store(root, "store.json", text);
		const result = run(preview, ["--log", file, "--out", path.join(root, "preview.html")]);
		assert.notEqual(result.status, 0, result.stdout);
		assert.ok(result.stderr.includes(file), result.stderr);
		assert.match(result.stderr, shapeWording);
		assert.doesNotMatch(result.stderr, emptyWording);
	});
}

test("a store that is not JSON is refused with the file named", t => {
	const root = workspace(t);
	const file = store(root, "store.json", "[{\"transferId\":");
	for (const [script, args] of [[fixtures, [file, "--out", path.join(root, "fixtures.json")]], [preview, ["--log", file, "--out", path.join(root, "preview.html")]]]) {
		const result = run(script, args);
		assert.notEqual(result.status, 0, result.stdout);
		assert.ok(result.stderr.includes(file), result.stderr);
		assert.match(result.stderr, /is not valid JSON/);
	}
});

for (const [label, text] of [["an array", JSON.stringify(ENTRIES)], ["an object with a transactionLogs array", JSON.stringify({ transactionLogs: ENTRIES })],
	["an array after a UTF-8 byte order mark", `﻿${JSON.stringify(ENTRIES)}`]]) {
	test(`make-timeline-fixtures reads ${label} and writes one fixture per class`, t => {
		const root = workspace(t);
		const out = path.join(root, "fixtures.json");
		const result = run(fixtures, [store(root, "store.json", text), "--out", out]);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).map(fixture => fixture.transferId), ["workhorse", "omnibus", "tiny", "failed", "slow"]);
	});

	test(`preview-transfer-timeline accepts ${label} as a --log store`, t => {
		const root = workspace(t);
		const result = run(preview, ["--log", store(root, "store.json", text), "--out", path.join(root, "preview.html")]);
		assert.doesNotMatch(result.stderr, shapeWording);
		assert.doesNotMatch(result.stderr, emptyWording);
		if (result.status !== 0) assert.match(result.stderr, /Timeline builder not built/);
		else assert.match(result.stdout, /Rendered 5 transfer\(s\)/);
	});
}

test("an empty array stays an accepted store; its emptiness is reported as such", t => {
	const root = workspace(t);
	const file = store(root, "store.json", "[]");
	const made = run(fixtures, [file, "--out", path.join(root, "fixtures.json")]);
	assert.equal(made.status, 1);
	assert.doesNotMatch(made.stderr, shapeWording);
	assert.match(made.stderr, /no entry in .* matches fixture class 'workhorse-120kb'/);
});
