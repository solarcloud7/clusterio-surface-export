import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { inspectPayloadObject, resolvePlatformIndex } from "../../tools/tests/testkit/export-inspect.mjs";
import { referentialIntegrityAnchors } from "../../tools/tests/testkit/referential-integrity.mjs";

const PAYLOAD = {
	platform_name: "fixture", schema_version: "2.0.0", factorio_version: "2.1.11",
	tiles: [{}, {}], fluid_segments: [{}],
	platform: { schedule: { records: [1, 2], interrupts: [{ name: "lab-interrupt" }] } },
	entities: [
		{ name: "infinity-pipe", type: "pipe", position: { x: 40.5, y: 46.5 },
			infinity_pipe_filter: { name: "fusion-plasma", temperature: 1000000 },
			specific_data: { fluidboxes: [{ name: "fusion-plasma" }] } },
		{ name: "heat-pipe", type: "heat-pipe", position: { x: 42.5, y: -13.5 },
			specific_data: { temperature: 500 } },
		{ name: "beacon", type: "beacon", position: { x: 40.5, y: 26.5 },
			specific_data: { energy: 0 } },
		{ name: "twin", type: "container", position: { x: 0, y: 1 }, specific_data: {} },
		{ name: "twin", type: "container", position: { x: 0, y: -1 }, specific_data: {} },
	],
};

const inspector = inspectPayloadObject(PAYLOAD);

test("an exactly-placed anchor resolves with zero delta", () => {
	const hit = inspector.resolveAnchor({ entity: "infinity-pipe", x: 40.5, y: 46.5 });
	assert.equal(hit.ok, true);
	assert.equal(hit.delta, 0);
	assert.equal(hit.ambiguous, false);
});

test("a tile-corner anchor still resolves — the manifest mixes coordinate conventions", () => {
	const hit = inspector.resolveAnchor({ entity: "heat-pipe", x: 43, y: -13 });
	assert.equal(hit.ok, true);
	assert.ok(Math.abs(hit.delta - 0.707) < 0.01, `delta ${hit.delta}`);
});

test("an anchor naming an entity that is not in the payload does NOT resolve", () => {
	const hit = inspector.resolveAnchor({ entity: "infinity-chest", x: 19.5, y: 45.5 });
	assert.equal(hit.ok, false);
	assert.equal(hit.reason, "no-such-entity-in-payload");
	assert.equal(hit.record, null);
});

test("equidistant entities with contradictory values stay unresolved in either payload order", () => {
	const entities = [1, -1].map(y => ({ name: "twin", position: { x: 0, y }, enabled: y > 0 }));
	const query = { entity: "twin", x: 0, y: 0 };
	for (const order of [entities, entities.toReversed()]) {
		const reader = inspectPayloadObject({ entities: order });
		const hit = reader.resolveAnchor(query);
		assert.equal(hit.ok, false);
		assert.equal(hit.ambiguous, true);
		assert.equal(hit.record, null);
		const result = reader.field(query, "enabled");
		assert.equal(result.inPayload, null);
		assert.equal(result.anchorResolved, false);
		assert.equal(Object.hasOwn(result, "value"), false);
		assert.equal(reader.field({ ...query, y: -1 }, "enabled").value, false);
	}
});

test("an unreadable entity or position cannot establish an absent field or an empty export", () => {
	assert.throws(() => inspectPayloadObject({}), /entity list/);
	assert.throws(() => inspectPayloadObject({ entities: [null] }), /entity list/);
	const summary = inspectPayloadObject({ entities: [], tiles: [] }).summary();
	assert.equal(summary.tiles, 0);
	assert.equal(summary.fluidSegments, null);
	const entities = [{ name: "twin" }, { name: "twin", position: { x: 0, y: 0 }, enabled: true }];
	const reader = inspectPayloadObject({ entities });
	assert.equal(reader.field({ entity: "twin", x: 0, y: 0 }, "enabled").inPayload, null);
	assert.equal(inspector.field({ entity: "heat-pipe", x: NaN, y: 0 }, "missing").inPayload, null);
	assert.equal(inspector.field({ entity: "heat-pipe", x: 43, y: -13 }, "constructor").inPayload, false);
	const query = { entity: "infinity-pipe", x: 40.5, y: 46.5 };
	assert.equal(inspector.field(query, "specific_data.fluidboxes.length").inPayload, false);
	assert.equal(inspector.field(query, "specific_data.fluidboxes.0.name").value, "fusion-plasma");
});

test("a platform can pass only when its own anchors were actually checked", t => {
	const root = mkdtempSync(join(tmpdir(), "anchors-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "tests", "lab-gallery");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ fixtures: [
		{ id: "hot", platformName: "fixture", anchors: [{ entity: "heat-pipe", x: 43, y: -13 }] },
		{ id: "empty", platformName: "anchorless", anchors: [] },
	] }));
	const check = (platformName, observed) => referentialIntegrityAnchors(
		inspectPayloadObject({ ...PAYLOAD, platform_name: observed }), { root, platformName });
	assert.deepEqual(check("fixture", "fixture"), { ok: true, checkedAnchors: 1, findings: [] });
	for (const result of [check("fixture", "wrong"), check("fixture", undefined), check("anchorless", "anchorless")]) {
		assert.equal(result.ok, false);
		assert.equal(result.checkedAnchors, 0);
	}
});

test("a failed platform read is distinguishable from no match and a name collision", () => {
	const find = reply => resolvePlatformIndex(1, "Lab", "player", () => reply);
	assert.throws(() => find({ success: false, error: "boom", indices: [] }), /Cannot read.*boom/);
	assert.throws(() => find({ success: true }), /Cannot read/);
	assert.throws(() => find({ success: true, indices: {} }), /no platform named/);
	assert.throws(() => find({ success: true, indices: [1, 3] }), /ambiguous/);
	assert.equal(find({ success: true, indices: [4] }), 4);
});

test("inspect distinguishes unknown anchors, absent paths, name hints and observed zero without promising restoration", t => {
	const dir = mkdtempSync(join(tmpdir(), "inspect-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "sample.json");
	writeFileSync(file, JSON.stringify(PAYLOAD));
	const cli = fileURLToPath(new URL("../../tools/tests/testkit/cli.mjs", import.meta.url));
	for (const [field, status, expected] of [
		["twin@0,0:enabled", 2, /ambiguous-anchor/],
		["beacon@40.5,26.5:specific_data.inventories", 1, /path is absent/],
		["heat-pipe@43,-13:missing.temperature", 2, /same field name.*specific_data.temperature/],
		["beacon@40.5,26.5:specific_data.energy", 0, /"value": 0/],
	]) {
		const { stdout, stderr, status: code } = spawnSync(process.execPath, [cli, "inspect", "--from-file", file, "--field", field], { encoding: "utf8" });
		assert.equal(code, status, stderr);
		assert.match(stdout, expected);
		assert.match(stdout, /Restoration is untested/);
	}
	const cliStatus = args => spawnSync(process.execPath, [cli, "inspect", "--from-file", file, ...args]).status;
	assert.equal(cliStatus(["--field=beacon@40.5,26.5:missing"]), 1);
	assert.equal(cliStatus(["--field=beacon@40.5,26.5:name", "--field=beacon@40.5,26.5:missing"]), 2);
	for (const args of [["platform"], ["--typo"], ["--from-file", file]]) assert.equal(cliStatus(args), 2);
});

test("live checks inspect the requested platform and reject incomplete or conflicting selections before export", () => {
	const kit = new URL("../../tools/tests/testkit/", import.meta.url);
	const script = `
		import { testkit } from "${kit}index.mjs";
		import { inspectPayloadObject } from "${kit}export-inspect.mjs";
		testkit.exportInspect = async ({ platform }) => {
			console.log("exporting", platform);
			return inspectPayloadObject({ platform_name: platform, entities: [] });
		};
		await import("${kit}cli.mjs");`;
	const check = (...args) => spawnSync(process.execPath, ["--input-type=module", "-e", script, "cli", "check", ...args], { encoding: "utf8" });
	for (const args of [["--platform=fixture-without-anchors"], ["--platform", "fixture-without-anchors"]]) {
		const result = check("--live", ...args);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, /exporting fixture-without-anchors/);
		assert.match(result.stdout, /No anchors to check/);
	}
	for (const args of [["--platform", "fixture-without-anchors"], ["--live", "--platform"], ["--live", "--platform=a", "--platform=b"]]) {
		const result = check(...args);
		assert.equal(result.status, 2, result.stderr);
		assert.doesNotMatch(result.stdout, /exporting/);
	}
});

test("a present field never reports as survivable", () => {
	const result = inspector.field({ entity: "heat-pipe", x: 43, y: -13 }, "specific_data.temperature");
	assert.equal(result.inPayload, true);
	assert.equal(result.value, 500);
	assert.equal(result.restorationTested, false);
});

test("a WRONG query path is distinguishable from a real omission", () => {
	const wrong = inspector.field({ entity: "infinity-pipe", x: 40.5, y: 46.5 }, "specific_data.infinity_pipe_filter");
	assert.equal(wrong.inPayload, false);
	assert.deepEqual(wrong.pathHints, ["infinity_pipe_filter"], "must point at where the field really lives");

	const real = inspector.field({ entity: "beacon", x: 40.5, y: 26.5 }, "specific_data.inventories");
	assert.equal(real.inPayload, false);
	assert.deepEqual(real.pathHints, [], "a genuine omission has no alternative route");
	assert.deepEqual(real.availableKeys, ["energy"], "and reports what WAS there, so the miss is diagnosable");
});

test("an unresolved anchor yields inPayload null, never false", () => {
	const result = inspector.field({ entity: "infinity-chest", x: 19.5, y: 45.5 }, "infinity_filters");
	assert.equal(result.anchorResolved, false);
	assert.equal(result.inPayload, null);
	assert.equal(result.restorationTested, false);
});

test("summary reports the platform-scoped facts a pad cannot carry", () => {
	const s = inspector.summary();
	assert.equal(s.platform, "fixture");
	assert.equal(s.entities, 5);
	assert.equal(s.scheduleRecords, 2);
	assert.equal(s.scheduleInterrupts, 1);
	assert.equal(s.fluidSegments, 1);
});

test("countsByType covers the anchorless fixtures", () => {
	const counts = inspector.countsByType();
	assert.equal(counts.container, 2);
	assert.equal(counts.beacon, 1);
});

test("INVARIANT: every suggested pathHint itself resolves, and never equals the failed query", () => {
	const missCases = [
		{ anchor: { entity: "infinity-pipe", x: 40.5, y: 46.5 }, query: "specific_data.infinity_pipe_filter" },
		{ anchor: { entity: "heat-pipe", x: 43, y: -13 }, query: "platform.temperature" },
		{ anchor: { entity: "infinity-pipe", x: 40.5, y: 46.5 }, query: "specific_data.name" },
	];
	let hintsSeen = 0;
	for (const { anchor, query } of missCases) {
		const res = inspector.field(anchor, query);
		assert.equal(res.inPayload, false, `'${query}' is a deliberate miss`);
		for (const hint of res.pathHints ?? []) {
			hintsSeen++;
			assert.notEqual(hint, query, `a hint must never equal the failed query ('${hint}')`);
			const followed = inspector.field(anchor, hint);
			assert.equal(followed.inPayload, true,
				`suggested hint '${hint}' for failed query '${query}' must itself resolve`);
		}
	}
	assert.ok(hintsSeen >= 3,
		`expected hints across the miss cases (got ${hintsSeen}) - a hint feature that stopped `
		+ "emitting would leave this property vacuously green");
});
