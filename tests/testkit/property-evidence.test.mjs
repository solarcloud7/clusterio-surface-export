import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptedRuns, assessProperties } from "../../tools/tests/testkit/property-evidence.mjs";
import requirements from "../lab-gallery/requirements.json" with { type: "json" };

function assessLane(...args) {
	return assessProperties(...args)[0];
}
import { allRows, coverageOffline } from "../../tools/tests/testkit/coverage.mjs";
import { renderChecklist } from "../../tools/tests/testkit/coverage-text.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

const pin = loadIndex().application_version;
const source = { sourceSha256: "current" };
const run = { source, status: "passed", checks: [{ name: "gallery", status: "passed" }] };
const property = "LuaEntity.pickup_from_left_lane";
const readings = ["source", "transfer", "refusal", "return"].map((stage, i) => ({
	stage, host: [1, 2, 2, 1][i], engine: pin, fixture: "omnibus-burner-fuel", property, value: false,
}));

test("the report grants a pass only to the measured fixture on the matching checkout and pin", () => {
	const evidence = assessLane(run, source, pin, readings);
	const report = coverageOffline({ evidence: [evidence] });
	assert.deepEqual(allRows(report).filter(r => r.verification === "passed").map(r => r.class + "." + r.attribute), [property]);
	assert.match(renderChecklist(report), /pickup_from_left_lane.*mapped.*passed/);
	assert.equal(assessLane(run, { sourceSha256: "edited" }, pin, readings).verification, "unknown");
	for (const bad of [readings.slice(0, 3), [...readings, readings[3]], readings.toReversed(),
		...[{ value: null }, { engine: "other" }, { host: 2 }, { property: "other" }, { fixture: "other" }]
			.map(change => readings.with(3, { ...readings[3], ...change }))]) {
		assert.equal(assessLane(run, source, pin, bad).verification, "unknown");
	}
});

test("interleaved fixtures retain independent results and the ordering within each fixture", () => {
	const original = requirements.properties[0];
	for (const other of [{ ...original, fixture: "alternate" }, { ...original, property: "LuaEntity.other" }]) {
		const second = readings.map(r => ({ ...r, fixture: other.fixture, property: other.property }));
		const mixed = readings.flatMap((r, i) => [r, second[i]]);
		assert.deepEqual(assessProperties(run, source, pin, mixed, [original, other]).map(r => r.verification), ["passed", "passed"]);
		for (const bad of [second.slice(1), second.toReversed(), [...second, second[3]]]) {
			assert.deepEqual(assessProperties(run, source, pin, [...readings, ...bad], [original, other])
				.map(r => r.verification), ["passed", "unknown"]);
		}
		assert.deepEqual(assessProperties(run, source, pin, [...readings, ...second.with(2, { ...second[2], value: true })],
			[original, other]).map(r => r.verification), ["passed", "failed"]);
	}
});

test("separate runs are accepted together only on the same files, until a newer one of any kind does not pass", t => {
	const root = mkdtempSync(join(tmpdir(), "accepted-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	let second = 10;
	const record = (name, sourceSha256, checks, status = "passed") => {
		mkdirSync(join(root, "verify-" + name));
		writeFileSync(join(root, "verify-" + name, "verification.json"), JSON.stringify({ started: "2026-01-01T00:00:" + second++,
			source: { head: "revision", sourceSha256 }, status, checks: checks.map(name => ({ name, status: status === "passed" ? status : "running" })) }));
	};
	const accepted = () => Object.values(acceptedRuns(root) ?? {}).map(r => r.directory.slice("verify-".length));
	record("pair", "one", ["gallery", "negative"]);
	record("other", "two", ["reference"]);
	assert.deepEqual(accepted(), []);
	record("full", "three", ["lint", "gallery", "negative", "reference"]);
	record("same", "one", ["reference"]);
	assert.deepEqual(accepted(), ["pair", "pair", "same"]);
	record("rerun", "one", ["gallery"], "incomplete");
	assert.deepEqual(accepted(), ["full", "full", "full"]);
});

test("a fourth observation can disprove preservation even when the rest of the run failed", () => {
	const failed = { source, status: "failed", checks: [{ name: "gallery", status: "failed" }] };
	assert.equal(assessLane(failed, source, pin, readings).verification, "unknown");
	const reset = readings.with(3, { ...readings[3], value: true });
	assert.equal(assessLane(failed, source, pin, reset).verification, "failed");
});
