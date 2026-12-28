import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { citedRuns, removeOldReadings } from "../../tools/tests/old-readings.mjs";
import { readings } from "../../tools/tests/handoff.mjs";
import { tidy } from "../../tools/tests/verify.mjs";

const NOW = Date.parse("2026-12-28T12:00:00Z");

function folder(t) {
	const artifacts = mkdtempSync(join(tmpdir(), "old-readings-"));
	t.after(() => rmSync(artifacts, { recursive: true, force: true }));
	const run = (name, day, status = "passed", kinds = ["gallery", "negative", "reference"]) => {
		const reference = join(artifacts, name, "reference");
		mkdirSync(join(reference, "collision"), { recursive: true });
		for (const file of ["original.jsonl", "collision/arrival.jsonl", "drift.json"]) writeFileSync(join(reference, file), "1234");
		const checks = kinds.map(kind => ({ name: kind, status: status === "passed" ? "passed" : "failed" }));
		if (status) writeFileSync(join(artifacts, name, "verification.json"), JSON.stringify({
			started: "2026-12-" + day + "T10:00:00.000Z", source: { head: "h", sourceSha256: name }, status, checks }));
	};
	const left = name => ["original.jsonl", "collision/arrival.jsonl"].filter(file => existsSync(join(artifacts, name, "reference", file))).length;
	return { artifacts, run, left };
}

test("only old raw readings go, and their reports stay", t => {
	const { artifacts, run, left } = folder(t);
	for (const [name, day] of [["verify-oldest", 20], ["verify-cited1", 21], ["verify-old002", 22], ["verify-newer1", 26], ["verify-newest", 27]]) run(name, day);
	mkdirSync(join(artifacts, "resave/reference"), { recursive: true });
	writeFileSync(join(artifacts, "resave/reference/original.jsonl"), "1234");
	const removed = removeOldReadings(artifacts, { cited: new Set(["verify-cited1"]), now: NOW });
	assert.deepEqual(removed, { runs: ["verify-old002", "verify-oldest"], bytes: 16 });
	assert.deepEqual(["verify-oldest", "verify-cited1", "verify-old002", "verify-newer1", "verify-newest"].map(left), [0, 2, 0, 2, 2]);
	assert.ok(existsSync(join(artifacts, "verify-oldest/reference/drift.json")) && existsSync(join(artifacts, "verify-oldest/verification.json")));
	assert.ok(existsSync(join(artifacts, "resave/reference/original.jsonl")), "another folder was touched");
	assert.deepEqual(removeOldReadings(artifacts, { cited: new Set(["verify-cited1"]), now: NOW }), { runs: [], bytes: 0 });
});

test("the last accepted run, a running one and one without a record keep their readings", t => {
	const { artifacts, run, left } = folder(t);
	run("verify-passed", 20);
	run("verify-stopped", 21, "incomplete");
	run("verify-unknown", 22, "");
	run("verify-focused", 23, "passed", ["reference"]);
	run("verify-failed1", 26, "failed");
	run("verify-failed2", 27, "failed");
	run("verify-running", 28, "incomplete");
	assert.deepEqual(removeOldReadings(artifacts, { cited: new Set(), now: NOW }).runs, ["verify-focused", "verify-stopped"]);
	assert.deepEqual(["verify-passed", "verify-unknown", "verify-failed1", "verify-failed2", "verify-running"].map(left), [2, 2, 2, 2, 2]);
});

test("unknown citations or a broken record remove nothing, and the checks keep their result", t => {
	const { artifacts, run, left } = folder(t);
	for (const [name, day] of [["verify-a00001", 20], ["verify-a00002", 26], ["verify-a00003", 27]]) run(name, day);
	assert.throws(() => citedRuns(artifacts), /Could not look for cited runs/);
	writeFileSync(join(artifacts, "verify-a00002/verification.json"), "{}");
	assert.throws(() => removeOldReadings(artifacts, { cited: new Set(), now: NOW }), /Incomplete or contradictory/);
	assert.equal(left("verify-a00001"), 2);
	const said = [];
	t.mock.method(console, "error", (...text) => said.push(text.join(" ")));
	tidy(artifacts, () => { throw new Error("no access"); });
	assert.deepEqual(said, ["Could not remove old readings: no access"]);
	assert.ok(citedRuns().has("verify-tmApOf"), "the findings cite runs");
});

test("looking up a value in a run without its readings says unknown", t => {
	const { artifacts, run } = folder(t);
	run("verify-old001", 20);
	const root = join(artifacts, "verify-old001");
	writeFileSync(join(root, "reference/samples.json"), JSON.stringify({ original: {}, arrival: {} }));
	assert.match(readings(root, "LuaEntity.energy").join("\n"), /Original → arrival — unknown\. The raw readings of this run were removed/);
});
