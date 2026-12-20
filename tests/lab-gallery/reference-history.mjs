import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { differences } from "./reference-diff.mjs";

// The index is an observation, never an allowlist. Preserve even identical read errors.
function index(left, right) {
	const rows = [];
	differences(left, right, row => rows.push(row), true);
	return rows;
}

export function groupDrift(now, previous, left, right, earlier) {
	const groups = { unpaired: [], new: [], recurring: [], differentValues: [], noLongerObserved: [],
		missingEvidence: [], newlyUnreadable: [], unreadable: [], alsoMovedWithoutTransfer: [], differentAtStart: [] };
	const old = new Map(previous?.map(row => [row.path, row]));
	for (const row of now) {
		const { path, status } = row;
		const prior = old.get(path);
		old.delete(path);
		if (earlier.moved.has(path)) groups.alsoMovedWithoutTransfer.push(path);
		if (earlier.start.has(path)) groups.differentAtStart.push(path);
		if (status === "unknown") {
			groups.unreadable.push(path);
			if (previous && ["before", "after"].some(side => row[side]?.[0] === "unknown" &&
				prior?.[side]?.[0] !== "unknown")) groups.newlyUnreadable.push(path);
		} else if (!previous) groups.unpaired.push(path);
		else if (prior?.status !== status) groups.new.push(path);
		else {
			groups.recurring.push(path);
			if (!isDeepStrictEqual(row, prior)) groups.differentValues.push(path);
		}
	}
	for (const path of old.keys()) {
		const a = left.get(path), b = right.get(path);
		// Disappearance from the reader on both sides cannot prove recovery.
		if (a && b && a[0] !== "unknown" && isDeepStrictEqual(a, b)) groups.noLongerObserved.push(path);
		else groups.missingEvidence.push(path);
	}
	for (const paths of Object.values(groups)) paths.sort();
	return groups;
}

export function compareHistory(dir, fixture, readings, report) {
	const history = join(dir, "../../gallery-history.json");
	const source = JSON.parse(readFileSync(join(dir, "../verification.json"))).source;
	const current = { source, archive: fixture.sha256, engine: fixture.engineVersion };
	let prior, note = "No comparable prior measurements";
	if (existsSync(history)) {
		try {
			const data = JSON.parse(readFileSync(history));
			if (data.archive === current.archive && data.engine === current.engine && data.source?.head &&
				[data.resident, data.transfer].every(rows => Array.isArray(rows) && rows.length &&
					new Set(rows.map(r => r?.path)).size === rows.length &&
					rows.every(r => typeof r?.path === "string" && ["changed", "missing", "added", "unknown"].includes(r.status)))) {
				prior = data;
				note = "Previous observations at " + prior.source.head.slice(0, 8) + (prior.source.dirty ? " (dirty)" : "");
			}
		} catch (error) {
			console.warn("Previous Gallery observations unavailable", error.message);
			note = "Previous observations unreadable";
		}
	}
	const paths = entry => entry.changes.map(row => row.path);
	const earlier = { moved: new Set([...paths(report.sourceDrift), ...paths(report.twinDrift)]),
		start: new Set(paths(report.startingDifferences)) };
	const drift = { note, previous: prior?.source, source };
	const lines = ["## Differences to review", "", note + ". [All paths](drift.json). Groups overlap. Recurrence does not establish safety.", "",
		"| Observation | Incoming | Resident |", "|---|---:|---:|"];
	for (const [key, left, right] of [["transfer", readings.original, readings.arrival], ["resident", readings.twin, readings.reference]]) {
		current[key] = index(left, right);
		drift[key] = groupDrift(current[key], prior?.[key], left, right, earlier);
	}
	const labels = { unpaired: "Without prior comparison", new: "New path or difference type", recurring: "Still different",
		differentValues: "Recurring with different readings", noLongerObserved: "Now readable and equal",
		missingEvidence: "Previous path no longer measured", newlyUnreadable: "Newly unreadable",
		unreadable: "All unreadable", alsoMovedWithoutTransfer: "Also moved without transfer", differentAtStart: "Different between games at start" };
	for (const [key, label] of Object.entries(labels)) {
		lines.push("| " + label + " | " + drift.transfer[key].length + " | " + drift.resident[key].length + " |");
	}
	writeFileSync(join(dir, "drift.json"), JSON.stringify(drift, null, 2) + "\n");
	writeFileSync(join(dir, "observations.json"), JSON.stringify(current) + "\n");
	console.log(lines.join("\n"));
	return lines;
}
