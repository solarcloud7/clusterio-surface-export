import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recordChecks, latestRun, runLogged } from "../../tools/shared/verification-run.mjs";
import { withHandoff } from "../../tools/tests/verify.mjs";
import { failureText, handoff, inspectRun, nextReading, referenceReadings, savedNotes, whyFailed } from "../../tools/tests/handoff.mjs";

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

test("a commit that changes no file keeps its evidence", () => {
	const run = { source, status: "passed", checks: [], directory: "verify-example", started: "now" };
	assert.doesNotMatch(handoff({ ...source, head: "def456", dirty: false }, run, offline), /Stale evidence/);
	assert.match(handoff({ ...source, sourceSha256: "two" }, run, offline), /Stale evidence/);
});

test("the cause of a failure is shown without its stack or the cleanup that follows", () => {
	const stack = "\n    at check (file.mjs:1:1)\ncleanup finished\n";
	const cause = log => failureText(log).lines;
	assert.deepEqual(cause("PASS one\nAssertionError [ERR_ASSERTION]: slot\n+ 'copper-ore'\n- 'copper-bacteria'" + stack),
		["AssertionError [ERR_ASSERTION]: slot", "+ 'copper-ore'", "- 'copper-bacteria'"]);
	assert.deepEqual(cause("✔ catches an Error: here\n\n✖ failing tests:\n\ntest at a.mjs:1:1\n✖ keeps cargo (2ms)\n  Error: lost" + stack +
		"test at b.mjs:1:1\n✖ keeps fuel (1ms)\n  Error: burned" + stack), ["2 failing", "✖ keeps cargo (2ms)", "✖ keeps fuel (1ms)", "  Error: lost"]);
	assert.deepEqual(cause("  PASS outbound\n  FAIL fuel — burned\n+ 'a'\n  PASS return\n=== gallery-suite: 1 FAILED ===\n  2 check(s) FAILED: surfaces"),
		["  FAIL fuel — burned", "+ 'a'"]);
	assert.deepEqual(cause("lint:js — OK\n\u001b[31mlint:lua — 1 violation(s):\u001b[0m\n\n  a.lua:3:1 no-goto"), ["lint:lua — 1 violation(s):", "  a.lua:3:1 no-goto"]);
	assert.deepEqual(cause("ok\n/plugin/a.ts\n  3:1  warning  meh\n  12:5  error  Unexpected any"), ["/plugin/a.ts", "  3:1  warning  meh", "  12:5  error  Unexpected any"]);
	assert.match(cause("✖ failing tests:\n✖ builds (1ms)\n  Error: #< CLIXML\n  <Objs><S S=\"Error\">_x001B_[31;1mThe lock is held_x001B_[0m_x000D__x000A_</S></Objs>" + stack).join("|"), /\|\s*The lock is held$/);
	assert.match(cause("✖ failing tests:\n✖ builds (1ms)\n  Error: #< CLIXML\n  <Objs><S S=\"Error\">Exception: x_x000D__x000A_</S><S S=\"Error\">The lock is held_x000D__x000A_</S></Objs>" + stack).join("|"), /\|\s*The lock is held$/);
	assert.deepEqual(cause("PASS one\nlua5.2: tests/a.lua:21: keeps settings: tests/a.lua:215: request_from differs\nstack traceback:\n\t[C]: in ?"),
		["lua5.2: tests/a.lua:21: keeps settings:", "  tests/a.lua:215: request_from differs"]);
	assert.deepEqual(cause("Error: harmless\n✔ other (1ms)\nfile.mjs:3\nSyntaxError: Identifier 'a' has already been declared" + stack +
		"✖ file.mjs (3ms)\n✖ failing tests:\n\ntest at file.mjs:1:1\n✖ file.mjs (3ms)\n  'test failed'"),
	["1 failing", "✖ file.mjs (3ms)", "SyntaxError: Identifier 'a' has already been declared"]);
	const plain = failureText(Array.from({ length: 20 }, (_, i) => "line " + i).join("\n"));
	assert.deepEqual([plain.found, plain.lines.length, plain.lines.at(-1)], [false, 12, "line 19"]);
	assert.doesNotMatch(cause("Error: token=private").join(), /private/);
});

test("a Gallery run stopped before its suite keeps the error that stopped it", async t => {
	const { root, dir } = workspace(t);
	await assert.rejects(recordChecks(dir, ["gallery"], { gallery() { throw new Error("Add or ignore controller/new.json"); } }, source, () => source));
	const run = latestRun(root);
	assert.equal(run.checks[0].evidence.verification, "unknown");
	assert.match(whyFailed(dir, run).join("\n"), /Add or ignore controller\/new\.json[^]*No output was kept/);
});

test("a second pair that never started is not explained by the first pair's passing output", async t => {
	const { root, dir } = workspace(t);
	await assert.rejects(recordChecks(dir, ["reference"], { reference() { throw new Error("servers did not start"); } }, source, () => source));
	mkdirSync(join(dir, "reference/collision"), { recursive: true });
	writeFileSync(join(dir, "reference/collision/gallery.log"), "Error: collision pair\n");
	const why = () => whyFailed(dir, latestRun(root)).join("\n");
	assert.match(why(), /From `reference\/collision\/gallery\.log`[^]*collision pair/);
	writeFileSync(join(dir, "reference/gallery.yml"), "");
	assert.match(why(), /servers did not start[^]*No output was kept/);
	assert.doesNotMatch(why(), /collision pair/);
});

test("a failed group's output is kept, and a group without output says so", async t => {
	const { root, dir } = workspace(t);
	const tasks = { lint: () => runLogged(join(dir, "lint.log"), process.execPath, ["-e", "console.log('fine'); console.error('Error: bad line'); process.exit(3)"]) };
	await assert.rejects(recordChecks(dir, ["lint", "web"], tasks, source, () => source), /exit 3/);
	assert.match(readFileSync(join(dir, "lint.log"), "utf8"), /fine/);
	const run = latestRun(root);
	assert.match(whyFailed(dir, run).join("\n"), /\*\*lint\*\* failed[^]*Error: bad line/);
	assert.match(handoff(source, run, offline, [], { failure: whyFailed(dir, run) }), /did not pass[^]*Error: bad line[^]*## Next step/);
	rmSync(join(dir, "lint.log"));
	assert.match(whyFailed(dir, run).join("\n"), /No output was kept/);
	assert.match(inspectRun(root, { run: run.directory }, source).lines.join("\n"), /failed, started/);
});

test("one property can be looked up, and a failed or absent reading is never shown as a value", async t => {
	const { root, dir } = workspace(t);
	await recordChecks(dir, ["small"], { small() {} }, source, () => source);
	mkdirSync(join(dir, "reference"));
	const samples = {};
	const save = (key, energy) => {
		const rows = [["platform", "table", 1], ["platform.index", "value", 1], ["platform.surface", "table", 1], ["platform.surface.index", "value", 2],
			["entity", "table", 1], ["tile", "table", 1], ["entity[a].object_name", "value", "LuaEntity"], ["entity[a].energy", ...energy],
			["entity[a].burner", "table", 1], ["entity[a].burner.object_name", "value", "LuaBurner"], ["entity[a].burner.energy", "value", 7]];
		samples[key] = { index: 1, surface: 2, tick: 1, rows: rows.length };
		writeFileSync(join(dir, "reference", key + ".jsonl"), JSON.stringify(rows));
	};
	save("original", ["value", 5]);
	save("arrival", ["value", 6]);
	save("twin", ["unknown", "Entity is not powered"]);
	save("reference", ["unknown", "Entity is not powered"]);
	writeFileSync(join(dir, "reference/samples.json"), JSON.stringify(samples));
	const ship = power => writeFileSync(join(dir, "properties.json"), JSON.stringify({ state: {
		before: { power: { charge: 100 }, values: { backer_name: ["Lab"], mining_drill_filter_mode: 0 } },
		after: { tick: 20, power: { charge: 120, capacity: 1000, sun: 1, shared: true }, values: { backer_name: ["Lab"] } }, power } }));
	ship({ released: 10, tick: 30, charge: 140 });
	const find = property => inspectRun(root, { property }, source);
	const energy = find("LuaEntity.energy").lines.join("\n");
	assert.match(energy, /1 changed\n- changed entity\[a\]\.energy 5 → 6/);
	assert.match(energy, /Resident[^\n]*1 unknown\n- unknown entity\[a\]\.energy unknown \(Entity is not powered\)/);
	assert.match(energy, /stored_energy 100 \(equal\)/);
	assert.doesNotMatch(energy, /burner|backer/);
	ship({ released: 10 });
	assert.match(find("stored_energy").lines.join("\n"), /stored_energy 100 → unknown \(Missing charge times\)/);
	assert.match(find("LuaEntity.backer_name").lines.join("\n"), /backer_name \["Lab"\] \(equal\)/);
	assert.equal(find("LuaSpacePlatform.name").found, false);
	// Gallery only counts the drills that could have this setting.
	assert.deepEqual([find("LuaEntity.mining_drill_filter_mode").found, find("mining_drill").found], [false, false]);
	assert.match(find("burner.energy").lines.join("\n"), /1 equal\n- equal entity\[a\]\.burner\.energy 7/);
	assert.equal(find("LuaEntity.health").found, false);
	assert.match(find("LuaEntity.health").lines.join(), /No reading matches LuaEntity\.health\. That leaves its value unknown\./);
	// A newer Gallery run answers first, and the whole-save readings stay available and dated.
	const next = mkdtempSync(join(root, "verify-"));
	await new Promise(done => setTimeout(done, 5));
	await recordChecks(next, ["small"], { small() {} }, source, () => source);
	writeFileSync(join(next, "properties.json"), JSON.stringify({ state: { before: { values: { backer_name: ["New"] } }, after: { values: { backer_name: ["Other"] } } } }));
	const both = find("LuaEntity.backer_name").lines.join("\n");
	assert.ok(both.indexOf('["New"] → ["Other"]') > 0 && both.indexOf('["Lab"] (equal)') > both.indexOf('["New"]'));
	assert.equal(both.match(/started /g).length, 2);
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
		full, objective: notes.objective, written: notes.written, generated: "fixed", review: { changed: [], base: "base" },
		report: { pin: "fixture", byClass: [{ universal: [
			{ disposition: "track", verification: "unknown" }, { disposition: "ignore", verification: "unknown" }, { disposition: null },
		], subclassSections: [] }] },
	});
	assert.equal(render(), render());
	assert.match(render(), /lint — running/);
	assert.match(render(), /verify-full.*earlier.*passed.*stale/);
	assert.match(render(), /1 wanted.*1 unknown · 0 deferred · 1 undecided/);
	assert.match(render(), /Check rollback[^]*written on \d{4}-\d\d-\d\d\./);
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

test("an arrival ruling alone cannot excuse a resident change, a must-keep field or a failed reading", () => {
	const none = { missingEvidence: [], newlyUnreadable: [], new: [] };
	const members = [{ ruling: "derived", rows: [{ path: "a.energy" }] }, { ruling: null, rows: [{ path: "a.speed" }] },
		{ ruling: "track", rows: [{ path: "hub.request_from" }] }];
	const next = (resident, transfer) => nextReading({ resident: { ...none, ...resident }, transfer: { ...none, ...transfer } }, members);
	assert.equal(next({}, { new: ["a.energy", "a.speed"] }), "transfer readings for `a.speed`");
	assert.equal(next({}, { new: ["a.energy"] }), undefined);
	assert.equal(next({}, { new: ["a.energy", "hub.request_from"] }), "transfer readings for `hub.request_from`");
	assert.equal(next({ new: ["a.energy"] }, { new: ["a.speed"] }), "resident readings for `a.energy`");
	for (const key of ["missingEvidence", "newlyUnreadable"]) {
		assert.equal(next({}, { [key]: ["a.energy"], new: ["a.speed"] }), "transfer readings for `a.energy`");
	}
});

test("both wind rulings cover only measured drift, even when just one world changed", () => {
	const none = { missingEvidence: [], newlyUnreadable: [], new: [] };
	for (const attribute of ["wind_orientation", "wind_orientation_change"]) {
		const path = "platform.surface." + attribute, member = "LuaSurface." + attribute;
		const row = { path, member, status: "changed", before: ["value", 0.0001], after: ["value", -0.0001] };
		for (const side of ["resident", "transfer"]) {
			const next = (rows, key = "new") => nextReading({ resident: none, transfer: none, [side]: { ...none, [key]: [path] } },
				side === "transfer" ? [{ ruling: "derived", member, rows }] : [], side === "resident" ? rows : []);
			const inspect = side + " readings for `" + path + "`";
			assert.equal(next([row]), undefined);
			assert.equal(next([]), inspect);
			for (const key of ["missingEvidence", "newlyUnreadable"]) assert.equal(next([row], key), inspect);
			for (const change of [{ status: "missing", after: null }, { status: "added", before: null },
				{ before: ["unknown", "failed"] }, { after: ["nil"] }, { after: ["value", false] }]) {
				assert.equal(next([{ ...row, ...change }]), inspect);
			}
		}
	}
});

test("older comparisons resolve each world's API members from its own observations", t => {
	const { dir } = workspace(t);
	const path = "platform.surface.wind_orientation_change";
	const wind = { path, status: "changed", before: ["value", 1], after: ["value", 2] };
	const samples = {};
	for (const key of ["original", "arrival", "twin", "reference"]) {
		const value = ["original", "twin"].includes(key) ? wind.before : wind.after;
		const rows = [["platform", "table", 1], ["platform.index", "value", 1], ["platform.surface", "table", 1],
			["platform.surface.index", "value", 2], ["platform.surface.object_name", "value", "LuaSurface"],
			["entity", "table", 1], ["tile", "table", 1], [path, ...value]];
		samples[key] = { index: 1, surface: 2, rows: rows.length };
		writeFileSync(join(dir, key + ".jsonl"), JSON.stringify(rows));
	}
	writeFileSync(join(dir, "samples.json"), JSON.stringify(samples));
	for (const file of ["original-vs-arrival.json", "twin-vs-reference.json"]) writeFileSync(join(dir, file), JSON.stringify([wind]));
	const side = { new: [path], missingEvidence: [], newlyUnreadable: [] };
	const drift = { resident: side, transfer: side };
	assert.equal(referenceReadings(dir, drift).reading, undefined);
	writeFileSync(join(dir, "twin-vs-reference.json"), JSON.stringify([{ ...wind, member: "LuaOther.wind_orientation_change" }]));
	assert.equal(referenceReadings(dir, drift).reading, "resident readings for `" + path + "`");
});

test("resident damage still comes first after settled wind, even for a value that moved before transfer", () => {
	const change = (path, member) => ({ path, member, status: "changed", before: ["value", 5], after: ["value", 6], seenBeforeTransfer: true });
	const wind = change("platform.surface.wind_orientation", "LuaSurface.wind_orientation");
	const none = { missingEvidence: [], newlyUnreadable: [] };
	for (const attribute of ["unit_number", "energy", "unknown_field"]) {
		const damage = change("entity[a]." + attribute, "LuaEntity." + attribute);
		const resident = { ...none, new: [wind.path, damage.path], alsoMovedWithoutTransfer: [damage.path] };
		const transfer = { ...none, new: ["other"] };
		assert.equal(nextReading({ resident, transfer }, [], [wind, damage]), "resident readings for `" + damage.path + "`");
	}
	const resident = { ...none, new: [wind.path] }, transfer = { ...none, new: ["other"] };
	assert.equal(nextReading({ resident, transfer }, [], [wind]), "transfer readings for `other`");
});

test("refresh after either outcome and retain the primary failure if the report also fails", async () => {
	const calls = [];
	const verify = () => { calls.push("verify"); throw new Error("transfer rejected"); };
	const refresh = () => { calls.push("refresh"); throw new Error("disk full"); };
	await assert.rejects(withHandoff(verify, refresh), /transfer rejected/);
	await assert.rejects(withHandoff(() => calls.push("passed"), refresh), /disk full/);
	assert.deepEqual(calls, ["verify", "refresh", "passed", "refresh"]);
});
