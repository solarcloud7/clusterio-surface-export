import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordChecks, latestRun } from "../../tools/shared/verification-run.mjs";
import { withHandoff } from "../../tools/tests/verify.mjs";
import { handoff, savedNotes } from "../../tools/tests/handoff.mjs";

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

test("malformed or contradictory records cannot pass or fall through to older evidence", async t => {
	const { root, dir } = workspace(t);
	await recordChecks(dir, ["lint"], { lint() {} }, source, () => source);
	const prior = latestRun(root);
	const folder = mkdtempSync(join(root, "verify-"));
	for (const patch of [{ source: null }, { checks: null }, { checks: [] },
		{ checks: [{ name: "lint", status: "failed" }] },
		{ checks: [{ name: "gallery", status: "passed", evidence: { verification: "failed" } }] }]) {
		writeFileSync(join(folder, "verification.json"), JSON.stringify({ ...prior, ...patch }));
		assert.throws(() => latestRun(root), /contradictory verification record/);
	}
});

test("a handoff without a run includes observed builds and recovery guidance without claiming a test pass", () => {
	const report = handoff(source, undefined, { checks: [
		{ name: "Loaded modules", status: "warn", detail: "Dev One unstamped" },
	] });
	assert.match(report, /No verification run/);
	assert.match(report, /Dev One unstamped/);
	assert.match(report, /recovery\.md/);
});

test("a short run leaves the last full result dated and separate from current findings", t => {
	const { root } = workspace(t);
	savedNotes(root, { issue: ["retry token=private"], objective: "Check rollback" });
	const notes = savedNotes(root, {});
	assert.doesNotMatch(JSON.stringify(notes), /private/);
	const full = { full: true, started: "earlier", status: "passed", directory: "verify-full", source };
	const focused = { directory: "verify-part", started: "now", status: "incomplete", source, checks: [{ name: "lint", status: "running" }] };
	const current = { ...source, sourceSha256: "different" };
	const render = () => handoff(current, focused, offline, notes.issues, {
		full, objective: notes.objective, generated: "fixed", review: { changed: [], base: "base" },
		report: { pin: "fixture", byClass: [{ universal: [
			{ disposition: "track", verification: "unknown" }, { disposition: "ignore", verification: "unknown" }, { disposition: null },
		], subclassSections: [] }] },
	});
	assert.equal(render(), render());
	assert.match(render(), /lint — running/);
	assert.match(render(), /verify-full.*earlier.*passed.*stale/);
	assert.match(render(), /1 wanted.*1 unknown · 0 deferred · 1 undecided/);
	assert.match(render(), /Check rollback/);
	assert.doesNotMatch(render(), /private/);
	assert.deepEqual(savedNotes(root, { clear: true }), {});
});

test("a later focused pass cannot clear a failed or interrupted full run on the same source", () => {
	const focused = { directory: "verify-part", started: "now", status: "passed", source, checks: [{ name: "lint", status: "passed" }] };
	const render = (status, seen = source) => handoff(source, focused, offline, [], {
		full: { full: true, started: "earlier", status, directory: "verify-full", source: seen },
		report: { pin: "fixture", byClass: [] }, fault: { verification: "passed" }, review: { base: "base", changed: [] },
	});
	for (const status of ["failed", "incomplete"]) {
		assert.match(render(status), /npm run verify -- --all/);
		assert.doesNotMatch(render(status), /npm run dashboard/);
	}
	assert.match(render("passed"), /same-save comparison/);
	assert.doesNotMatch(render("failed", { ...source, sourceSha256: "older" }), /npm run verify -- --all/);
});

test("a matching comparison puts unresolved player behavior ahead of merge administration", () => {
	const run = { source, status: "passed", checks: [], directory: "verify-example" };
	const summary = handoff(source, run, offline, [], {
		review: { owner: true, changed: [] }, reference: { lines: ["Owner retained"], next: "Check missing hub requests." },
	});
	assert.match(summary, /Owner retained/);
	assert.match(summary, /Check missing hub requests\./);
	assert.ok(summary.indexOf("Check missing hub requests.") < summary.indexOf("Owner review required"));
	assert.doesNotMatch(summary, /npm run dashboard/);
});

test("refresh after either outcome and retain the primary failure if the report also fails", async () => {
	const calls = [];
	const verify = () => { calls.push("verify"); throw new Error("transfer rejected"); };
	const refresh = () => { calls.push("refresh"); throw new Error("disk full"); };
	await assert.rejects(withHandoff(verify, refresh), /transfer rejected/);
	await assert.rejects(withHandoff(() => calls.push("passed"), refresh), /disk full/);
	assert.deepEqual(calls, ["verify", "refresh", "passed", "refresh"]);
});
