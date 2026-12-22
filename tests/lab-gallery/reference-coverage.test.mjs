import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import fixture from "./reference-save.json" with { type: "json" };
import witnesses from "./reference-witnesses.json" with { type: "json" };
import signalWitnesses from "./signal-witnesses.json" with { type: "json" };
import { differences, readSample } from "./reference-diff.mjs";
import { checkPlayback, checkSignals, checkSignalTransfer, compareSignals, observeSignals, readPlayback } from "./signal-controls.mjs";
import { reconcile } from "./reference-coverage.mjs";
import { checkFixture, checkItems, earlierReading } from "./reference-controls.mjs";
import { coverageRecord, coverageReview, inspectSample, readReferenceEvidence, snapshotKeys } from "./reference-evidence.mjs";

// Narrow excerpts from verify-zOLWBD original.jsonl. Assert only the paths
// under test here. The same function checks whole samples in runReference.
const readings = () => new Map(witnesses.map(([path, ...row]) => [path, row]));
const inspect = (rows, sample) => reconcile(rows, fixture.engineVersion, sample);
const plant = 'entity["assembling-machine/cryogenic-plant@174.5,-1.5"]';
const progress = plant + ".crafting_progress";
const decider = 'entity["decider-combinator/decider-combinator@62.5,27"].get_control_behavior.parameters';
const speaker = 'entity["programmable-speaker/programmable-speaker@202.5,82.5"]';
const stack = 'entity["container/steel-chest@3.5,-8.5"].get_inventory[1].slot[9]';

test("the pairwise comparison misses a symmetric omission, the API detects it in each world", () => {
	const original = readings(), arrival = readings();
	assert.deepEqual(original.get(progress), ["value", 0]);
	const missing = rows => inspect(rows).missing.filter(m => m.path === progress);
	assert.deepEqual(missing(original), []);
	arrival.delete(progress);
	assert.equal(differences(original, arrival, row => assert.equal(row.path, progress)).missing, 1);
	original.delete(progress);
	differences(original, arrival, row => assert.fail(row.path));
	for (const rows of [original, arrival]) assert.deepEqual(missing(rows), [{ path: progress, kind: "attribute" }]);
	original.delete(plant + ".object_name");
	assert.deepEqual(missing(original), [{ path: progress, kind: "attribute" }]);
});

test("required members absent in the retained API tables surface without a comparison", () => {
	const rows = readings();
	const paths = [
		decider + ".outputs[1].signal",
		speaker + ".alert_parameters.icon_signal_id",
		speaker + ".parameters.volume_signal_id",
	];
	const gaps = inspect(rows).nested;
	assert.deepEqual(gaps.map(g => g.path), paths);
	assert.ok(gaps.every(g => g.type === "SignalID"));
	for (const path of paths) {
		const parent = path.slice(0, path.lastIndexOf("."));
		rows.set(parent, ["table", rows.get(parent)[1] + 1]);
		rows.set(path, ["table", 0]);
	}
	assert.deepEqual(inspect(rows).nested, []);
	rows.delete(speaker + ".alert_parameters.show_alert");
	const result = inspect(rows);
	assert.ok(result.missing.some(g => g.kind === "table entry count" && g.path === speaker + ".alert_parameters"));
	assert.equal(result.nested[0].path, speaker + ".alert_parameters.show_alert");
	rows.delete(decider + ".outputs[1]");
	assert.ok(inspect(rows).missing.some(g => g.kind === "array entry" && g.path === decider + ".outputs[1]"));
});

// Exact signal readings and narrow row excerpts from verify-SX4o5I. Each
// snapshot carries its own direct evidence. Do not borrow it from another run.
function signalExcerpt(key = "original") {
	const { rows, sample } = structuredClone(signalWitnesses[key]);
	return { rows: new Map(rows.map(([path, ...value]) => [path, value])), sample };
}

test("only a successful direct nil confirms each absent signal on its measured owner", () => {
	const { rows, sample } = signalExcerpt();
	const gaps = inspect(rows).nested;
	assert.equal(gaps.length, 3);
	assert.deepEqual(inspect(rows).confirmedUnset, []);
	const measured = inspect(rows, sample);
	assert.deepEqual(measured.nested, []);
	assert.deepEqual(measured.confirmedUnset.map(({ unit, ...gap }) => gap), gaps);
	assert.equal(measured.requiredMembers, inspect(rows).requiredMembers);
	for (const gap of gaps) {
		const field = gap.path.split(".").at(-1);
		for (const change of [
			s => delete s.direct, s => s.unknown = "failed", s => s.direct = { kind: "unknown", error: "failed" },
			s => s.direct = { kind: "nil", error: "failed" }, s => s.direct.value = false,
			s => s.direct = { kind: "table", value: {} }, s => s.direct = { kind: "value", value: 0 },
			s => delete s.pairs, s => s.pairs.error = "failed", s => s.pairs.present = true,
			s => s.pairs.keys[0] = field, s => s.pairs.keys[0] = "unexpected",
		]) {
			const copy = structuredClone(sample);
			change(copy.signals[field]);
			const result = inspect(rows, copy);
			assert.deepEqual(result.nested, [gap], String(change));
			assert.equal(result.confirmedUnset.length, 2);
		}
	}
	for (const change of [s => s.index++, s => s.surface++, s => delete s.tick,
		s => s.signals.unknown = "failed", s => delete s.signals]) {
		const copy = structuredClone(sample);
		change(copy);
		assert.deepEqual(inspect(rows, copy).nested, gaps);
	}
	sample.signals.speaker++;
	assert.deepEqual(inspect(rows, sample).nested, gaps.slice(1));
});

test("configured signals cannot become confirmed unset through symmetric omission", () => {
	const { rows, sample } = signalExcerpt("signals-configured");
	checkSignals(observeSignals(sample, rows), true, false);
	assert.deepEqual(inspect(rows, sample).confirmedUnset, []);
	assert.deepEqual(inspect(rows, sample).nested, []);
	const gaps = inspect(readings()).nested;
	const conflicting = structuredClone(sample);
	conflicting.signals.signal = signalExcerpt().sample.signals.signal;
	const conflict = inspect(rows, conflicting);
	assert.deepEqual(conflict.confirmedUnset, []);
	assert.ok(conflict.unresolved.some(g => g.path === gaps[0].path));
	for (const { path } of gaps) {
		const parent = path.slice(0, path.lastIndexOf("."));
		for (const suffix of ["", ".type", ".name"]) assert.ok(rows.delete(path + suffix));
		rows.get(parent)[1]--;
	}
	const result = inspect(rows, sample);
	assert.deepEqual(result.nested, gaps);
	assert.deepEqual(result.confirmedUnset, []);
});

test("arrival and resident are checked independently against their measured originals", () => {
	const { rows, sample } = signalExcerpt("signals-configured");
	const original = observeSignals(sample, rows);
	const baseline = { original, arrival: structuredClone(original), twin: structuredClone(original),
		reference: structuredClone(original) };
	function replace(snapshot, field, name) {
		snapshot.signals[field].direct.value.name = name;
		snapshot.signals[field].pairs.value.name = name;
		snapshot.observer[field].name[1] = name;
	}
	for (const snapshot of [baseline.twin, baseline.reference]) replace(snapshot, "signal", "signal-D");
	assert.ok(compareSignals(baseline).every(r => r.status === "preserved"));
	replace(baseline.arrival, "signal", "signal-D");
	replace(baseline.reference, "signal", "signal-A");
	baseline.reference.signals.volume_signal_id.direct = { kind: "unknown", error: "failed" };
	delete baseline.arrival.observer.icon_signal_id;
	assert.deepEqual(compareSignals(baseline).map(r => r.status),
		["changed", "unknown", "preserved", "changed", "preserved", "unknown"]);
	const cleared = signalExcerpt();
	baseline.arrival = observeSignals(cleared.sample, cleared.rows);
	assert.ok(compareSignals(baseline).filter(r => r.after === "arrival").every(r => r.status === "cleared"));
});

test("the direct read for output one cannot waive another output or a missing sibling", () => {
	const { rows, sample } = signalExcerpt();
	const outputs = decider + ".outputs";
	rows.set(outputs, ["table", 2]);
	rows.set(outputs + "[2]", ["table", 0]);
	rows.delete(speaker + ".alert_parameters.show_alert");
	const result = inspect(rows, sample);
	assert.equal(result.confirmedUnset.length, 2);
	assert.deepEqual(result.nested.map(g => g.path), [
		outputs + "[2].signal", speaker + ".alert_parameters.icon_signal_id", speaker + ".alert_parameters.show_alert",
	]);
});

test("item applicability needs positive evidence and preserves rejected reads", () => {
	const rows = readings();
	const before = inspect(rows);
	assert.deepEqual(before.items, { positive: 1, rejectedWithNegativeFlag: 32, unresolved: 0 });
	rows.set(stack + ".ammo", ["unknown", "read failed"]);
	assert.equal(inspect(rows).items.unresolved, 1);
	assert.equal(inspect(rows).unknown, before.unknown + 1);
	rows.set(stack + ".is_ammo", ["unknown", "capability failed"]);
	assert.equal(inspect(rows).items.unresolved, 1);
	rows.set(stack + ".is_ammo", ["value", false]);
	assert.equal(inspect(rows).items.rejectedWithNegativeFlag, 33);
	assert.equal(inspect(rows).unknown, before.unknown + 1);
});

test("inventory lengths require indexed readings and distinguish unknown from empty", () => {
	const inventory = plant + ".get_inventory[1]";
	const rows = readings();
	rows.set(plant + ".get_max_inventory_index", ["value", 1]);
	assert.ok(inspect(rows).missing.some(g => g.path === inventory));
	rows.set(inventory, ["table", 4]);
	rows.set(inventory + ".length", ["value", 1]);
	rows.set(inventory + ".supports_filters", ["value", true]);
	rows.set(inventory + ".supports_bar", ["value", false]);
	const result = inspect(rows);
	for (const field of ["slot[1]", "get_filter[1]"]) {
		assert.ok(result.missing.some(g => g.path === inventory + "." + field));
	}
	rows.set(inventory + ".length", ["unknown", "read failed"]);
	assert.ok(inspect(rows).unresolved.some(g => g.path === inventory + ".length"));
	rows.set(inventory + ".length", ["value", 0]);
	assert.ok(!inspect(rows).unresolved.some(g => g.path === inventory + ".length"));
});

test("empty hands require occupancy checks and expanded objects require identity", () => {
	const rows = readings();
	const hand = 'entity["inserter/burner-inserter@118.5,54.5"].held_stack';
	assert.deepEqual(rows.get(hand + ".valid_for_read"), ["value", false]);
	const handGaps = () => inspect(rows).missing.filter(g => g.path === hand || g.path.startsWith(hand + "."));
	assert.deepEqual(handGaps(), []);
	rows.set(hand + ".valid_for_read", ["value", true]);
	assert.ok(handGaps().some(g => g.path === hand + ".object_name"));
	rows.delete(hand + ".valid_for_read");
	assert.ok(handGaps().some(g => g.path === hand + ".valid_for_read"));
	const control = plant + ".get_control_behavior";
	rows.set(control, ["table", 4]);
	assert.ok(inspect(rows).missing.some(g => g.path === control && g.kind === "expected LuaControlBehavior"));
});

test("coverage requires the pinned API and all six intact readings", () => {
	assert.throws(() => reconcile(readings(), "wrong"), /versions disagree/);
	const source = { head: "test", sourceSha256: "test" };
	const snapshots = Object.fromEntries(snapshotKeys.map(key => [key, {
		missing: [], items: { unresolved: 0 }, attributes: { expected: 1, missing: 0 },
		unknown: 0, nested: [], confirmedUnset: [], unexplored: [],
	}]));
	const report = coverageRecord(source, snapshots);
	assert.equal(report.completeness, "unresolved");
	assert.equal(report.fidelity, "unresolved");
	snapshots.original.missing.push({ path: progress });
	assert.throws(() => coverageRecord(source, snapshots), /original missing observation.*crafting_progress/);
	snapshots.original.missing.pop();
	snapshots.twin.items.unresolved++;
	assert.throws(() => coverageRecord(source, snapshots), /twin has unresolved/);
	delete snapshots.twin;
	assert.throws(() => coverageRecord(source, snapshots), /twin/);
});

// Lives and starting ages from verify-Ct63Hu. That arrival was read 68 ticks after its bacteria ran out.
test("bacteria may arrive as ore only when the elapsed time proves they ran out", () => {
	const { items } = fixture;
	const at = name => { const i = items.present.indexOf(name);
		return `entity["container/steel-chest@${3.5 + Math.floor(i / 48)},-8.5"].get_inventory[1].slot[${i % 48 + 1}]`; };
	const left = { "copper-bacteria": 629, "iron-bacteria": 629, nutrients: 11429, yumako: 213029 };
	const samples = { twin: { tick: 5000 }, original: { tick: 90000 }, reference: { tick: 6122 }, arrival: { tick: 6122 } };
	function sample(tick, aged) {
		const rows = new Map();
		for (const name of items.present) {
			const spent = left[name] !== undefined && left[name] <= aged;
			for (const [key, ...row] of [["name", "value", spent ? name.replace("bacteria", "ore") : name], ["count", "value", 1],
				["quality", "reference", "LuaQualityPrototype[normal]"], ["is_item_with_label", "value", false],
				["spoil_tick", "value", left[name] && !spent ? tick + left[name] - aged : 0],
				["label", ...(name === "blueprint" ? ["value", "reference-layout"] : ["nil"])]]) rows.set(at(name) + "." + key, row);
		}
		return rows;
	}
	const check = (aged, change) => {
		const original = sample(90000, 0), arrival = sample(6122, aged);
		change?.(arrival, original);
		checkItems(arrival, items, earlierReading("arrival", samples, { original }));
	};
	const copper = at("copper-bacteria"), food = at("yumako");
	const turn = (rows, name) => { rows.set(copper + ".name", ["value", name]); rows.set(copper + ".spoil_tick", ["value", 0]); };
	check(613);
	check(697);
	assert.throws(() => check(500, a => turn(a, "copper-ore")), /spoiled early: 629 ticks left, 500 passed/);
	assert.throws(() => check(697, a => turn(a, "iron-ore")), /slot\[16\]/);
	assert.throws(() => check(697, a => turn(a, "spoilage")), /slot\[16\]/);
	assert.throws(() => check(697, a => a.set(copper + ".count", ["value", 0])), /slot\[16\]/);
	assert.throws(() => check(697, a => a.delete(copper + ".name")), /absent or unreadable/);
	assert.throws(() => check(697, a => a.set(food + ".spoil_tick", ["value", 6122 + 213029])), /different times/);
	assert.throws(() => check(697, a => a.set(food + ".name", ["value", "spoilage"])), /slot/);
	assert.throws(() => check(1500), /aged 1500 ticks, the game clock allows 1122/);
	assert.throws(() => check(-200), /aged -200 ticks/);
	assert.throws(() => checkItems(sample(6122, 697), items), /slot\[16\]/, "A first reading has nothing to prove elapsed time");
});

function replaySignalTrials(root, trials, gaps, t) {
	for (const key of ["configured", "enabled", "cleared", "reset"]) {
		const trial = trials[key];
		const name = "signals-" + key;
		const configured = key === "configured" || key === "enabled";
		// The first live run stored trial row counts only in Gallery's log.
		if (!trial.rows) {
			const log = readFileSync(join(root, "gallery.log"), "utf8");
			const block = log.split(name + " {")[1]?.split("signals:")[0];
			assert.ok(block?.includes("tick: " + trial.tick), "Missing capture for " + name);
			trial.rows = Number(block.match(/rows: (\d+)/)?.[1]);
		}
		const rows = readSample(root, name, trial);
		const actual = observeSignals(trial, rows);
		assert.deepEqual(actual.observer, trial.observer);
		checkSignals(actual, configured, key === "enabled" || key === "cleared");
		const result = inspect(rows, trial);
		assert.deepEqual(result.missing, []);
		assert.deepEqual(result.nested, []);
		assert.deepEqual(result.confirmedUnset.map(({ unit, ...gap }) => gap), configured ? [] : gaps);
		t.diagnostic(name + " — " + result.confirmedUnset.length + " confirmed unset");
	}
}

// Optional full historical controls. Older runs have no coverage.json. Exercise
// verification on a private copy without retroactively certifying a saved run.
for (const dir of process.env.SX_GALLERY_REPLAY?.split(delimiter).filter(Boolean) ?? []) {
	test("retained Gallery measurements in " + dir, t => {
		const root = join(dir, "reference");
		const json = file => JSON.parse(readFileSync(join(root, file + ".json")));
		const { source } = JSON.parse(readFileSync(join(dir, "verification.json")));
		const samples = json("samples"), saved = json("fixture");
		assert.equal(saved.engineVersion, fixture.engineVersion);
		assert.equal(saved.sha256, fixture.sha256);
		const snapshots = {}, pair = {};
		const signals = inspect(readings()).nested;
		const probes = existsSync(join(root, "signals.json")) && json("signals");
		const transfer = existsSync(join(root, "signal-transfer.json")) && json("signal-transfer");
		const baseline = {};
		const playback = {};
		for (const key of snapshotKeys) {
			const rows = inspectSample(root, key, samples[key], snapshots);
			if (transfer) {
				baseline[key] = observeSignals(samples[key], rows);
				playback[key] = readPlayback(rows);
				assert.deepEqual(baseline[key], transfer.baseline[key]);
			} else if (probes) {
				assert.deepEqual(samples[key].signals, probes.baseline[key].signals);
				checkSignals(observeSignals(samples[key], rows), false, false);
			}
			assert.deepEqual(snapshots[key].nested, probes || transfer ? [] : signals, key + " nested discrepancies changed");
			if (!transfer) assert.deepEqual(snapshots[key].confirmedUnset.map(({ unit, ...gap }) => gap), probes ? signals : []);
			if (key === "sourceEarly" || key === "original" || key === "arrival") pair[key] = rows;
		}
		const report = coverageRecord(source, snapshots);
		if (transfer) {
			assert.deepEqual(compareSignals(baseline), transfer.comparisons);
			// Preserve the live failure and identify the affected owner and field
			// before requiring artifacts produced only by a successful transfer check.
			checkSignalTransfer(baseline, transfer.setup);
			if (transfer.playback) {
				assert.deepEqual(playback, transfer.playback);
				checkPlayback(playback);
			}
			for (const key of snapshotKeys) assert.deepEqual(snapshots[key].confirmedUnset, []);
		}
		assert.ok(coverageReview(report).includes(transfer ? "0 signals confirmed unset" :
			probes ? "3 signals confirmed unset" : "3 unresolved missing members"));
		t.diagnostic("All six samples each had " + snapshots.original.confirmedUnset.length + " confirmed unset and " +
			snapshots.original.nested.length + " unresolved missing members");
		if (probes) replaySignalTrials(root, probes.trials, signals, t);
		for (const [key, rows] of Object.entries(pair)) {
			assert.deepEqual(rows.get(progress), ["value", 0]);
			rows.delete(progress);
			checkFixture(rows, saved, earlierReading(key, samples, pair));
			assert.deepEqual(inspect(rows).missing, [{ path: progress, kind: "attribute" }]);
		}
		differences(pair.original, pair.arrival, row => assert.notEqual(row.path, progress));
		t.diagnostic("Both fixture checks passed. Only the independent checks detected the omission of " + progress);

		const work = mkdtempSync(join(tmpdir(), "gallery-coverage-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const copy = join(work, "reference");
		mkdirSync(join(copy, "collision"), { recursive: true });
		for (const file of ["fixture", "collision/fixture", "drift", "comparison", "tags", "collision/startup",
			"collision/comparison", "collision/import", "ownership", "samples"]) {
			copyFileSync(join(root, file + ".json"), join(copy, file + ".json"));
		}
		for (const key of snapshotKeys) copyFileSync(join(root, key + ".jsonl"), join(copy, key + ".jsonl"));
		const read = hash => readReferenceEvidence(work, fixture.engineVersion, source, hash);
		const file = join(copy, "coverage.json");
		assert.throws(() => read(), /coverage.json/);
		writeFileSync(file, JSON.stringify(report));
		const { sha256 } = read();
		assert.equal(read(sha256).verification, "passed");
		if (probes && !transfer) {
			const changed = json("samples");
			delete changed.original.signals.signal.direct;
			writeFileSync(join(copy, "samples.json"), JSON.stringify(changed));
			assert.throws(() => read(), /original lacks a direct nil read/);
			copyFileSync(join(root, "samples.json"), join(copy, "samples.json"));
		}
		writeFileSync(file, JSON.stringify({ ...report, fidelity: "passed" }));
		assert.throws(() => read(sha256), /Incompatible coverage record/);
		writeFileSync(file, JSON.stringify(report, null, 2));
		assert.throws(() => read(sha256), /Reference evidence changed/);
		writeFileSync(file, JSON.stringify(report));
		writeFileSync(join(copy, "original.jsonl"), "");
		assert.throws(() => read(sha256), /original readings changed/);
	});
}
