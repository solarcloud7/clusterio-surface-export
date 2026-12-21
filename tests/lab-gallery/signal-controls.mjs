import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readSample } from "./reference-diff.mjs";

const decider = 'entity["decider-combinator/decider-combinator@62.5,27"]';
const speaker = 'entity["programmable-speaker/programmable-speaker@202.5,82.5"]';
const fields = {
	signal: { parent: decider + ".get_control_behavior.parameters.outputs[1]", owner: "decider" },
	icon_signal_id: { parent: speaker + ".alert_parameters", owner: "speaker" },
	volume_signal_id: { parent: speaker + ".parameters", owner: "speaker" },
};
const incoming = { signal: "signal-A", icon_signal_id: "signal-B", volume_signal_id: "signal-C" };
const resident = { signal: "signal-D", icon_signal_id: "signal-E", volume_signal_id: "signal-F" };

// Only the three exact paths read in reference-capture.lua. Its pcall failure
// emits kind=unknown. Enumeration alone cannot establish a successful nil.
export function directUnsetSignals(sample) {
	const evidence = new Map();
	const signals = sample?.signals;
	if (!signals || Object.hasOwn(signals, "unknown") || Object.hasOwn(signals, "error") ||
		!Number.isSafeInteger(sample.tick) || sample.tick < 0) return evidence;
	for (const [field, { parent, owner }] of Object.entries(fields)) {
		const unit = signals[owner];
		const reading = signals[field];
		if (!reading || Object.hasOwn(reading, "unknown") || Object.hasOwn(reading, "error")) continue;
		const { direct, pairs } = reading;
		if (!Number.isSafeInteger(unit) || unit <= 0 || !isDeepStrictEqual(direct, { kind: "nil" })) continue;
		const keys = pairs?.keys;
		if (!Array.isArray(keys) || !keys.every(k => typeof k === "string") || keys.includes(field) ||
			new Set(keys).size !== keys.length || !isDeepStrictEqual(pairs, { present: false, keys })) continue;
		evidence.set(parent + "." + field, { entity: owner === "decider" ? decider : speaker, unit, keys });
	}
	return evidence;
}

// Link direct indexing and pairs to the ordinary raw observer at the same tick.
export function observeSignals(sample, rows) {
	const { index, surface, tick, signals } = sample;
	const observer = {};
	for (const [field, { parent }] of Object.entries(fields)) {
		const path = parent + "." + field;
		const entry = { parent: rows.get(parent), reading: rows.get(path) ?? ["absent"] };
		for (const key of ["type", "name", "quality"]) {
			const value = rows.get(path + "." + key);
			if (value) entry[key] = value;
		}
		observer[field] = entry;
	}
	const owners = { decider: rows.get(decider + ".unit_number"), speaker: rows.get(speaker + ".unit_number") };
	return { index, surface, tick, rows: sample.rows, signals, observer, owners };
}

function signalReading(sample, field) {
	const { parent, owner } = fields[field];
	const { signals, observer, owners } = sample;
	const unit = signals?.[owner];
	const probe = signals?.[field];
	const { direct, pairs } = probe ?? {};
	const entry = observer?.[field];
	if (!Number.isSafeInteger(unit) || unit <= 0 || !isDeepStrictEqual(owners?.[owner], ["value", unit]) ||
		signals.unknown || signals.error || probe?.unknown || probe?.error || direct?.error || pairs?.error ||
		!Array.isArray(pairs?.keys) || !isDeepStrictEqual(entry?.parent, ["table", pairs.keys.length])) return;
	if (directUnsetSignals(sample).has(parent + "." + field) &&
		isDeepStrictEqual(entry.reading, ["absent"])) return null;
	if (direct?.kind !== "table" || !direct.value?.name || pairs.present !== true || !pairs.keys.includes(field) ||
		!isDeepStrictEqual(direct.value, pairs.value) ||
		!isDeepStrictEqual(entry.reading, ["table", Object.keys(direct.value).length])) return;
	for (const [key, value] of Object.entries(direct.value)) {
		if (!isDeepStrictEqual(entry[key], ["value", value])) return;
	}
	return direct.value;
}

export function checkSignals(sample, configured, enabled, expected = incoming) {
	const { signals } = sample;
	assert.ok(signals && !signals.unknown, signals?.unknown);
	assert.equal(signals.show_alert, enabled);
	assert.equal(signals.volume_controlled_by_signal, enabled);
	for (const field of Object.keys(fields)) {
		const value = signalReading(sample, field);
		assert.notEqual(value, undefined, signals[field]?.direct?.error ?? field + " reading unknown");
		if (configured) {
			assert.equal(value?.type, "virtual", field);
			assert.equal(value?.name, expected[field], field);
		} else assert.equal(value, null, field);
	}
}

function writeSignals(cluster, host, index, configured, enabled, names, volume) {
	assert.ok(Number.isSafeInteger(index));
	return cluster.lua(host, `
		local surface=game.forces.player.platforms[${index}].surface
		local function one(name)
			local found=surface.find_entities_filtered{name=name}
			assert(#found==1, name)
			return found[1]
		end
		local d,s=one("decider-combinator").get_control_behavior(),one("programmable-speaker")
		local function id(name) if ${configured} then return {type="virtual",name=name} end end
		local result={tick=game.tick,surface=surface.index}
		local function attempt(field,fn)
			local ok,err=pcall(fn)
			result[field]=ok or tostring(err)
		end
		attempt("signal",function()
			local p=d.parameters
			p.outputs[1].signal=id("${names.signal}")
			d.parameters=p
		end)
		attempt("icon_signal_id",function()
			local p=s.alert_parameters
			p.show_alert=${enabled}
			p.icon_signal_id=id("${names.icon_signal_id}")
			s.alert_parameters=p
		end)
		attempt("volume_signal_id",function()
			local p=s.parameters
			${volume === undefined ? "" : `p.playback_volume=${volume} p.allow_polyphony=true`}
			p.volume_controlled_by_signal=${enabled}
			p.volume_signal_id=id("${names.volume_signal_id}")
			s.parameters=p
		end)
		return result
	`.replace(/\s+/g, " "));
}

export function seedSignals(cluster, sourceIndex, residentIndex) {
	return {
		source: writeSignals(cluster, 1, sourceIndex, true, true, incoming, 0.375),
		resident: writeSignals(cluster, 2, residentIndex, true, true, resident, 0.625),
	};
}

// Compare all playback fields in the ordinary raw observer, including the
// non-default values that a freshly placed speaker cannot supply by accident.
export function readPlayback(rows) {
	return Object.fromEntries(["playback_volume", "allow_polyphony", "playback_mode", "volume_controlled_by_signal"]
		.map(field => [field, rows.get(speaker + ".parameters." + field)]));
}

export function checkPlayback(playback) {
	for (const [early, before, after, volume] of [
		["sourceEarly", "original", "arrival", 0.375], ["twinEarly", "twin", "reference", 0.625],
	]) {
		const original = playback[before];
		assert.deepEqual(original, { playback_volume: ["value", volume], allow_polyphony: ["value", true],
			playback_mode: ["value", "local"], volume_controlled_by_signal: ["value", true] });
		assert.deepEqual(playback[early], original, before + " playback drift");
		assert.deepEqual(playback[after], original, after + " playback settings");
	}
}

export function checkSignalOriginals(baseline, setup) {
	for (const [early, final, write, expected] of [
		["sourceEarly", "original", setup.source, incoming], ["twinEarly", "twin", setup.resident, resident],
	]) {
		const a = baseline[early], b = baseline[final];
		assert.equal(write.surface, a.surface, write.error);
		for (const field of Object.keys(fields)) assert.equal(write[field], true, write[field]);
		assert.ok(write.tick <= a.tick && a.tick < b.tick);
		assert.equal(a.index, b.index);
		assert.equal(a.surface, b.surface);
		checkSignals(a, true, true, expected);
		checkSignals(b, true, true, expected);
		assert.deepEqual(a.owners, b.owners);
		assert.deepEqual(a.signals, b.signals);
	}
}

// Compare measured originals, never the setup request or a post-release write.
export function compareSignals(baseline) {
	const comparisons = [];
	for (const [before, after] of [["original", "arrival"], ["twin", "reference"]]) {
		const a = baseline[before], b = baseline[after];
		for (const [field, { owner }] of Object.entries(fields)) {
			const first = signalReading(a, field), last = signalReading(b, field);
			const sameOwner = after === "arrival" || a.signals?.[owner] === b.signals?.[owner];
			const status = !sameOwner || !first || last === undefined ? "unknown" :
				last === null ? "cleared" : isDeepStrictEqual(first, last) ? "preserved" : "changed";
			comparisons.push({ before, after, field, first, last, status });
		}
	}
	return comparisons;
}

export function checkSignalTransfer(baseline, setup) {
	checkSignalOriginals(baseline, setup);
	const { arrival, reference, twin } = baseline;
	assert.equal(arrival.tick, reference.tick);
	assert.ok(reference.tick > twin.tick);
	assert.equal(reference.index, twin.index);
	assert.equal(reference.surface, twin.surface);
	assert.notEqual(arrival.index, reference.index);
	assert.notEqual(arrival.surface, reference.surface);
	for (const row of compareSignals(baseline)) {
		assert.equal(row.status, "preserved", row.after + " " + row.field + " " + row.status);
	}
	checkSignals(arrival, true, true, incoming);
	checkSignals(reference, true, true, resident);
}

// Only the released disposable arrival is changed, after the ordinary controls.
// Always fetch fresh parameters, assign the complete parent back, then let the
// regular Gallery capture read the actual game state in a subsequent command.
export function challengeSignals(cluster, index, dir, baseline, capture, save) {
	assert.ok(Number.isSafeInteger(index) && index === baseline.arrival.index);
	const trials = {};
	const report = { baseline, trials };
	save(report);
	const phases = [
		["configured", true, false], ["enabled", true, true],
		["cleared", false, true], ["reset", false, false],
	];
	for (const [key, configured, enabled] of phases) {
		const write = writeSignals(cluster, 2, index, configured, enabled, incoming);
		const sample = capture("signals-" + key);
		const rows = readSample(dir, "signals-" + key, sample);
		trials[key] = { write, ...observeSignals(sample, rows) };
		save(report);
	}
	for (const [key, configured, enabled] of phases) {
		const trial = trials[key];
		assert.equal(trial.surface, baseline.arrival.surface);
		assert.equal(trial.write.surface, trial.surface, trial.write.error);
		assert.ok(trial.tick >= trial.write.tick && trial.write.tick >= baseline.arrival.tick);
		for (const name of ["decider", "speaker"]) assert.equal(trial.signals[name], baseline.arrival.signals[name]);
		for (const field of Object.keys(fields)) assert.equal(trial.write[field], true, trial.write[field]);
		checkSignals(trial, configured, enabled);
	}
	return report;
}
