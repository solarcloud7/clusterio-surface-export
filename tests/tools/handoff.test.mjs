import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordChecks, latestRun } from "../../tools/shared/verification-run.mjs";
import { handoff } from "../../tools/tests/handoff.mjs";

const source = { head: "abc123", sourceSha256: "one", dirty: true };
const offline = { offline: true, checks: [] };
function workspace(t) {
	const root = mkdtempSync(join(tmpdir(), "handoff-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, dir: mkdtempSync(join(root, "verify-")) };
}

test("a failed group prevents later work and replaces a green handoff with failed and pending outcomes", async t => {
	const { root, dir } = workspace(t);
	await recordChecks(dir, ["small"], { small() {} }, source, () => source);
	const next = mkdtempSync(join(root, "verify-"));
	const calls = [];
	const tasks = {
		first: () => calls.push("first"),
		second: async () => { throw new Error("token=private"); },
		last: () => calls.push("last"),
	};
	await assert.rejects(recordChecks(next, Object.keys(tasks), tasks, source, () => source), /private/);
	assert.deepEqual(calls, ["first"]);
	const report = handoff(source, latestRun(root), offline, ["investigate the failure"]);
	assert.match(report, /second — failed/);
	assert.match(report, /last — pending/);
	assert.match(report, /investigate the failure/);
	assert.doesNotMatch(report, /private|small — passed/);
});

test("edits during a passing check invalidate verification, and later edits mark the evidence stale", async t => {
	const { root, dir } = workspace(t);
	let current = source;
	await assert.rejects(recordChecks(dir, ["build"], {
		build: () => { current = { ...source, sourceSha256: "two" }; },
	}, source, () => current), /changed/);
	const report = handoff(current, latestRun(root), offline);
	assert.match(report, /source changed/);
	assert.match(report, /Stale evidence/);
	assert.match(report, /skipped the running cluster/);
});

test("edits between selecting the plan and starting the checks cannot receive a green result", async t => {
	const { root, dir } = workspace(t);
	const newer = { ...source, sourceSha256: "after-selection" };
	await assert.rejects(recordChecks(dir, ["small"], { small() {} }, source, () => newer), /changed/);
	assert.equal(latestRun(root).status, "source changed");
});

test("a handoff without a run includes observed builds and recovery guidance without claiming a test pass", () => {
	const report = handoff(source, undefined, { checks: [
		{ name: "Loaded modules", status: "warn", detail: "Dev One unstamped" },
	] });
	assert.match(report, /No verification run/);
	assert.match(report, /Dev One unstamped/);
	assert.match(report, /recovery\.md/);
});
