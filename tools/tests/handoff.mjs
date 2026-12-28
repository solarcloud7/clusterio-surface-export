#!/usr/bin/env node
// requires: a Git checkout and optionally prior local verification runs
// produces: ci-artifacts/handoff.md with source identity, evidence, owner review and diagnostics
//           With --run or --property it only prints why that run failed or what it read.
// does not: publish notes, unlock sources or contact the running cluster in offline mode
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { latestRun, readRun } from "../shared/verification-run.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { allRows, coverageOffline, loadTriage, testShipFields } from "./testkit/coverage.mjs";
import { faultEvidence } from "./testkit/property-evidence.mjs";
import { scopeReview } from "./scope-review.mjs";
import { diagnose } from "./doctor.mjs";
import { readReferenceEvidence } from "../../tests/lab-gallery/reference-evidence.mjs";
import { apiMember, differences, differingMembers, readSample } from "../../tests/lab-gallery/reference-diff.mjs";
import { history } from "../../tests/lab-gallery/preservation.mjs";
import { releasedCharge } from "../../tests/lab-gallery/state-cases.mjs";

const clean = text => redactDiagnostic(text).replace(/[\r\n]+/g, " ");
const link = (r, name, file) => "[" + name + "](" + r.directory + "/" + file + ")";
// The fingerprint covers every source file, so a commit that changes no file keeps its evidence.
const matches = (r, current) => !!current.sourceSha256 && r.source.sourceSha256 === current.sourceSha256;
const clip = text => text.length > 240 ? text.slice(0, 240) + "…" : text;

// Start at the clearest sign of failure. Without one, the end of the output is the best there is.
export function failureText(log) {
	let text = stripVTControlCharacters(log).replaceAll("\r", "");
	// PowerShell errors arrive as XML when a test captures them.
	if (text.includes("_x000D__x000A_")) {
		text = text.replace(/_x001B_\[[\d;]*m/g, "").replaceAll("_x000D__x000A_", "\n").replace(/<\/?\w+(?:\s[^<>]*)?>/g, "");
	}
	const thrown = /^[ \t]*\w*Error(?: \[\w+\])?: /m, tests = /^✖ failing tests:/m, step = /^[ \t]+FAIL[ \t]/m, lua = /^lua[\d.]*: /m;
	const sign = [tests, /^lint[:-][\w-]+(?!.*\b(?:OK|SKIPPED|note)\b)|— FAILED\b/m, lua, thrown, step,
		/^\S*\/\S+\n(?:\s+\d+:\d+\s.*\n)*?\s+\d+:\d+\s+error\s|\berror TS\d+/m].find(s => s.test(text));
	const from = (part, pattern) => part.slice(part.lastIndexOf("\n", part.search(pattern)) + 1);
	let part = sign ? from(text, sign) : text;
	const names = sign === tests ? part.match(/^✖ (?!failing tests:).*$/gm) ?? [] : [];
	// A file that never loaded printed its error where it ran, just before its own name.
	if (names.length && !thrown.test(part)) part = text.slice(0, text.indexOf(names[0])).split(/^\s*[✔✖].*$/m).at(-1) + "\n" + part;
	if (names.length && thrown.test(part)) part = from(part, thrown);
	// A thrown error ends at its stack. What follows is cleanup, and the suite's own summary ends its steps.
	if (sign === thrown || names.length) part = part.split(/\n\s+at /)[0];
	// Lua nests one location per caller. Give each its own line so the last, the cause, is not cut off.
	if (sign === lua) part = part.split(/^stack traceback:/m)[0].replace(/(?<!^lua[\d.]*): (?=\S+\.lua:\d+: )/gm, ":\n  ");
	if (sign === step) part = part.split(/^=== /m)[0].replace(/^\s+PASS\s.*$/gm, "");
	const lines = part.split("\n").filter(line => line.trim() && !/^\s+at /.test(line));
	return { found: !!sign, lines: [...(names.length ? [names.length + " failing", ...names.slice(0, 6)] : []),
		...(sign ? lines.slice(0, 12) : lines.slice(-12))].map(line => clip(redactDiagnostic(line))) };
}

export function whyFailed(root, run) {
	const lines = [];
	for (const check of run.checks.filter(c => c.status === "failed")) {
		lines.push("**" + check.name + "** failed" + (check.evidence ? " — " + clip(clean(check.evidence.reason)) : ""), "");
		// The reference group plays two pairs. The second one starts only after the first has passed.
		const file = { gallery: "gallery.log", negative: "negative/gallery.log",
			reference: existsSync(join(root, "reference/gallery.yml")) ? "reference/gallery.log" : "reference/collision/gallery.log" }[check.name] ?? check.name + ".log";
		if (!existsSync(join(root, file))) { lines.push("No output was kept for this group.", ""); continue; }
		const { found, lines: text } = failureText(readFileSync(join(root, file), "utf8"));
		lines.push((found ? "From `" : "No failure found in the output. The end of `") + file + "`", "", "```text", ...text, "```", "");
	}
	if (!lines.length) lines.push(run.status === "passed" ? "Every listed group passed." : "No group failed. The result is **" + run.status + "**.", "");
	return lines;
}

// Gallery's own test ship, read just before the transfer and just after release.
function stateReadings(root) {
	const file = join(root, "properties.json");
	const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).state ?? {} : {};
	const { before, after } = state;
	if (!before?.values || !after?.values) return [];
	const show = value => value === undefined ? "not read" : JSON.stringify(value);
	// Two fields count the prototypes that could have a setting. That is not a reading of the setting.
	const counts = history.filter(h => h.group === "applicability").map(h => h.property.split(".")[1]);
	const rows = [...new Set([...Object.keys(before.values), ...Object.keys(after.values)])].filter(field => !counts.includes(field))
		.map(field => ({ field, before: show(before.values[field]), after: show(after.values[field]) }));
	if (before.power) {
		// The arrival is already charging when it is read. The suite compares its charge at release.
		let charge;
		try { charge = show(releasedCharge(state)); }
		catch (error) { charge = "unknown (" + error.message + ")"; }
		rows.push({ field: "stored_energy", before: show(before.power.charge), after: charge });
	}
	return rows;
}

const show = reading => !reading ? "not read" : reading[0] === "nil" ? "nil" : reading[0] === "value" ? JSON.stringify(reading[1]) :
	reading[0] === "unknown" ? "unknown (" + reading[1] + ")" : reading[0] + " " + reading[1];

// Look up one API member, such as LuaEntity.energy, or any part of a reading's path.
export function readings(root, query, limit = 12) {
	const lines = [];
	const member = /^Lua\w+\.\w+$/.test(query) && query.split(".")[1];
	const file = join(root, "reference/samples.json");
	const samples = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	for (const [title, first, second] of [["Original → arrival", "original", "arrival"], ["Resident before → after", "twin", "reference"]]) {
		if (!samples[first] || !samples[second]) continue;
		if (![first, second].every(key => existsSync(join(root, "reference", key + ".jsonl")))) {
			lines.push(title + " — unknown. The raw readings of this run were removed, only its reports are left. Run it again to look something up.", "");
			continue;
		}
		const [a, b] = [first, second].map(key => readSample(join(root, "reference"), key, samples[key]));
		const wanted = path => member ? path.includes("." + member) && apiMember(path, a, b) === query : path.includes(query);
		const rows = [];
		differences(a, b, row => { if (wanted(row.path)) rows.push(row); }, true);
		const seen = new Set(rows.map(r => r.path));
		for (const [path, before] of a) if (!seen.has(path) && wanted(path)) rows.push({ path, status: "equal", before, after: before });
		if (!rows.length) continue;
		const order = ["changed", "missing", "added", "equal", "unknown"];
		const groups = Map.groupBy(rows, r => r.status);
		lines.push(title + " — " + order.filter(s => groups.has(s)).map(s => groups.get(s).length + " " + s).join(", "));
		// Everything is counted above. A long list shows what differs, then the original's own values.
		const sorted = order.flatMap(s => groups.get(s) ?? []).filter(r => rows.length <= limit || !["equal", "unknown"].includes(r.status) ||
			(first === "original" && r.status === "equal" && r.before[0] !== "nil"));
		for (const { path, status, before, after } of sorted.slice(0, limit)) {
			lines.push("- " + status + " " + path + " " + clip(show(before)) + (status === "equal" ? "" : " → " + clip(show(after))));
		}
		if (rows.length > Math.min(limit, sorted.length)) lines.push("- " + (rows.length - Math.min(limit, sorted.length)) + " not listed");
		lines.push("");
	}
	// For a member, only the fields the suite reads for it. A similar name is a different reading.
	const own = stateReadings(root).filter(r => member ? testShipFields(query).includes(r.field) : r.field.includes(query));
	if (own.length) lines.push("Gallery test ship", ...own.map(r => "- " + r.field + " " + clip(r.before) + (r.before === r.after ? " (equal)" : " → " + clip(r.after))), "");
	return lines;
}

// Questions about finished runs. Nothing is written.
export function inspectRun(dir, { run: name, property }, current) {
	const has = file => r => existsSync(join(dir, r.directory, file));
	const pair = has("reference/samples.json"), ship = has("properties.json");
	// A Gallery run reads only its test ship. Add the last run that compared the whole save.
	const runs = name ? [readRun(join(dir, basename(name)))]
		: property ? [latestRun(dir, r => pair(r) || ship(r)), latestRun(dir, pair)] : [latestRun(dir)];
	const picked = runs.filter((r, i) => r && runs.findIndex(other => other?.directory === r.directory) === i);
	if (!picked.length) throw new Error("No recorded run to inspect");
	let any = false;
	const lines = picked.flatMap(run => {
		const root = join(dir, run.directory);
		const found = property ? readings(root, property) : whyFailed(root, run);
		any ||= found.length > 0;
		return [run.directory + " — " + run.status + ", started " + run.started + " on " + run.source.head.slice(0, 8) +
			(matches(run, current) ? ". The files match this checkout." : ". The files have changed since."), "",
		...(found.length ? found : ["No reading matches " + property + ". That leaves its value unknown.", ""])];
	});
	return { found: any, lines };
}

// Older comparisons predate member labels. Use the same object types as the Gallery reader.
function comparisonRows(dir, first, second) {
	const rows = JSON.parse(readFileSync(join(dir, first + "-vs-" + second + ".json")));
	if (rows.length && !rows.some(r => r.member)) {
		const samples = JSON.parse(readFileSync(join(dir, "samples.json")));
		const maps = [first, second].map(key => readSample(dir, key, samples[key]));
		for (const row of rows) row.member = apiMember(row.path, ...maps);
	}
	return rows;
}

// A destination-assigned value may change on arrival while the resident must keep its own.
// Only explicitly ruled, observed numeric drift can be set aside in both worlds.
export function nextReading(drift, members, residentRows = [], triage = loadTriage()) {
	const both = new Set(triage.filter(e => e.residentDrift === true && e.disposition === "derived")
		.map(e => e.class + "." + e.attribute));
	const numeric = reading => Array.isArray(reading) && reading[0] === "value" && Number.isFinite(reading[1]);
	const drifted = r => r.status === "changed" && numeric(r.before) && numeric(r.after);
	const settled = {
		resident: new Set(residentRows.filter(r => both.has(r.member) && drifted(r)).map(r => r.path)),
		transfer: new Set(),
	};
	for (const { member, ruling, rows } of members) {
		if (!ruling || ruling === "track") continue;
		for (const row of rows) {
			if (row.status === "unknown" || (both.has(member) && !drifted(row))) continue;
			settled.transfer.add(row.path);
		}
	}
	for (const side of ["resident", "transfer"]) {
		for (const key of ["missingEvidence", "newlyUnreadable", "new"]) {
			const path = drift[side][key].find(p => key !== "new" || !settled[side].has(p));
			if (path) return side + " readings for `" + clean(path) + "`";
		}
	}
}

export function referenceReadings(directory, drift) {
	const triage = loadTriage();
	const rulings = new Map(triage.map(e => [e.class + "." + e.attribute, e]));
	const members = differingMembers(comparisonRows(directory, "original", "arrival"), rulings);
	const resident = comparisonRows(directory, "twin", "reference");
	return { members, reading: nextReading(drift, members, resident, triage) };
}

export function referenceSummary(dir, run, current, pin) {
	if (!run || !matches(run, current)) return;
	const check = run.checks.find(c => c.name === "reference");
	if (run.status !== "passed" || check?.status !== "passed" || check.engine !== pin || !check.evidence?.sha256) return;
	const root = join(dir, run.directory);
	const evidence = readReferenceEvidence(root, pin, run.source, check.evidence.sha256);
	if (evidence.verification !== "passed") throw new Error(evidence.reason);
	const drift = JSON.parse(readFileSync(join(root, "reference/drift.json")));
	if (!matches({ source: drift.source }, current)) throw new Error("Comparison belongs to another revision");
	const lines = [link(run, "Same-save review", "reference/review.md"),
		evidence.coverage, link(run, "Observation coverage", "reference/coverage.json"),
		...evidence.claims.map(c => "- " + c.behavior + " — " + c.verification),
		"- " + ["tags.json", "collision/comparison.json", "drift.json"]
			.map(file => link(run, file, "reference/" + file)).join(" · ")];
	for (const side of ["resident", "transfer"]) {
		const g = drift[side];
		lines.push("- " + side + " — " + g.new.length + " new, " + g.recurring.length + " recurring, " +
			g.unpaired.length + " unpaired, " + g.newlyUnreadable.length + " newly unreadable, " +
			g.missingEvidence.length + " missing observations, " + g.unreadable.length + " total unreadable");
	}
	const { members, reading } = referenceReadings(join(root, "reference"), drift);
	lines.push("- " + members.filter(m => !m.ruling).length + " of " + members.length + " API members that differ on arrival have no owner ruling");
	const comparison = link(run, "the comparison", "reference/review.md");
	return { lines, next: reading ? "Inspect " + reading + " in " + comparison + " and establish the player impact." :
		"Review remaining differences and failed reads in " + comparison + "." };
}

export function handoff(current, run, doctor, issues = [], context = {}) {
	const { generated = new Date().toISOString(), full, review, report, objective, written, fault, historyError, artifacts = [] } = context;
	const lines = ["# Surface Export handoff", "", "Generated " + generated,
		"", "Checkout `" + current.head + "` (" + (current.dirty ? "uncommitted changes" : "clean") + ")",
		"", "Objective — " + (objective ? clean(objective) : "Preserve the incoming platform and existing worlds, or refuse safely."),
		...(written ? ["", "The saved objective and findings were written on " + written + "."] : []),
		"", "[Earlier investigations and limits](../tests/lab-gallery/findings.md)", "",
		...(context.reference?.lines ?? ["No matching, verified same-save comparison available."]), "",
		...(context.failure?.length ? ["## Why the last run did not pass", "", ...context.failure] : [])];
	const nextAt = lines.length;
	lines.push("## Verification", "");
	if (historyError) lines.push("History unavailable — " + clean(historyError), "");
	if (run) {
		lines.push("Run started " + run.started + " on `" + run.source.head + "`" +
			(run.source.dirty ? " with uncommitted changes." : "."),
			"", "Recorded result **" + run.status + "** for the listed groups. " +
			(matches(run, current) ? "The source files match this checkout." : "**Stale evidence.** The source files have changed."),
			"", ...run.checks.map(c => "- " + c.name + " — " + c.status +
				(c.evidence ? " (" + clean(c.evidence.reason) + ")" : "")),
			"", [link(run, "Run record", "verification.json"), ...artifacts.map(f => link(run, f, f))].join(" · "));
		for (const name of ["gallery", "negative", "reference"]) {
			if (!run.checks.some(c => c.name === name)) lines.push("", name + " was outside this run.");
		}
	} else lines.push("No verification run recorded.");
	if (full && full.directory !== run?.directory) {
		lines.push("", link(full, matches(full, current) ? "Last matching full run" : "Last full run", "verification.json") + " — " + full.started + " on `" + full.source.head +
			"`, " + full.status + (matches(full, current) ? " (matching sources)" : " (stale)"));
	} else if (!full) lines.push("", "No full run recorded under the current plan.");
	lines.push("", "## Owner decisions and current evidence", "");
	if (!review || review.unavailable) lines.push(review?.unavailable ?? "Scope comparison unavailable.");
	else {
		lines.push("Compared with `" + review.base + "`. " + review.changed.length + " structured changes. " +
			(review.owner ? "Owner review required." : "Review behavioral changes separately."),
			...review.changed.filter(c => c.owner).map(c => "- " + clean(c.key) + " — " + c.kind));
	}
	const wanted = report ? allRows(report).filter(r => r.disposition === "track") : [];
	if (report) {
		const count = state => wanted.filter(r => r.verification === state).length;
		lines.push("", `Factorio ${report.pin} · ${wanted.length} wanted · ${count("passed")} passed · ${count("failed")} failed · ${count("unknown")} unknown · ` +
			["defer", null].map(d => allRows(report).filter(r => r.disposition === d).length + (d ? " deferred" : " undecided")).join(" · "));
		for (const row of allRows(report).filter(r => r.contract && r.verification !== "passed")) {
			lines.push("", "- `" + row.class + "." + row.attribute + "` — " + row.verification + ". " + clean(row.evidence));
		}
	} else lines.push("", "Property evidence unavailable.");
	lines.push("", "Isolated fault evidence — " + (fault ? fault.verification + ". " + clean(fault.reason) : "unknown"));
	lines.push("", "## Supplied findings", "", ...(issues.length ? issues.map(s => "- " + clean(s)) : ["None supplied."]));
	lines.push("", "## Development environment", "");
	if (doctor.offline) lines.push("Offline mode skipped the running cluster and deployed build.", "");
	for (const check of doctor.checks) {
		if (check.status !== "pass" || ["Loaded modules", "Container health", "Development build"].includes(check.name)) {
			lines.push("- " + check.name + " (" + check.status + ") — " + clean(check.detail));
		}
	}
	const retry = !run || !matches(run, current) || run.status !== "passed";
	const unresolved = full && matches(full, current) && full.status !== "passed";
	const needsGallery = fault?.verification !== "passed" || !report || wanted.some(r => r.contract && r.verification !== "passed");
	let next = "Inspect the most recent same-save comparison. If missing, run `npm run gallery -- --reference`.";
	if (historyError) next = "Inspect the unreadable verification history before relying on earlier checks.";
	else if (unresolved) next = "Resolve the " + full.status + " full run on this source and rerun `npm run verify -- --all`.";
	else if (retry) next = "Inspect the current plan with `npm run verify -- --plan` and rerun the affected checks.";
	else if (context.reference) next = context.reference.next;
	else if (needsGallery) next = "Review the missing Gallery evidence and run `npm run verify -- --all` if needed.";
	lines.splice(nextAt, 0, "## Next step", "", next, "");
	lines.push("", "## Recovery", "",
		"Preserve both saves and their matching journals before intervening. Keep the source protected while ownership is uncertain.",
		"Use the [recovery guide](../docs/admins/recovery.md) before retrying or unlocking a transfer.", "");
	return lines.join("\n");
}

export function savedNotes(dir, options) {
	const path = join(dir, "handoff-notes.json");
	const notes = !options.clear && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	if (options.issue) notes.issues = options.issue.map(clean);
	if (options.objective) notes.objective = clean(options.objective);
	if (options.clear || options.issue || options.objective) writeFileSync(path, JSON.stringify(notes, null, 2) + "\n");
	return notes.objective || notes.issues ? { ...notes, written: statSync(path).mtime.toISOString().slice(0, 10) } : notes;
}

export async function writeHandoff(options = { offline: true }) {
	const dir = join(REPO_ROOT, "ci-artifacts");
	mkdirSync(dir, { recursive: true });
	const notes = savedNotes(dir, options);
	let run, full, historyError;
	try {
		run = options.dir ? readRun(options.dir) : latestRun(dir);
	} catch (error) {
		historyError = error.message;
	}
	const artifacts = ["scope.json", "support.md", "properties.json", "negative/properties.json",
		"transfer-failure.json", "negative/transfer-failure.json", "reference/transfer-failure.json", "reference/collision/transfer-failure.json"]
		.filter(f => run && existsSync(join(dir, run.directory, f)));
	const review = options.review ?? scopeReview(REPO_ROOT, options.base);
	const doctor = await diagnose(options);
	let report;
	try { report = coverageOffline(); }
	catch (error) { console.error("Property evidence unavailable", clean(error.message)); }
	const file = join(dir, "handoff.md");
	const current = sourceIdentity(REPO_ROOT);
	try {
		full = latestRun(dir, r => r.full && matches(r, current)) ?? latestRun(dir, r => r.full);
	} catch (error) {
		historyError = error.message;
	}
	const fault = faultEvidence(dir, current, report?.pin);
	let reference;
	try {
		const prior = latestRun(dir, r => r.checks.some(c => c.name === "reference") && matches(r, current));
		reference = referenceSummary(dir, prior, current, report?.pin);
	} catch (error) { historyError = error.message; }
	const failure = run && run.status !== "passed" ? whyFailed(join(dir, run.directory), run) : [];
	const summary = handoff(current, run, doctor, notes.issues, {
		full, failure, review, report, artifacts, historyError, fault, objective: notes.objective, written: notes.written, reference,
	});
	writeFileSync(file, summary);
	console.log(summary.split("## Verification")[0].trimEnd());
	console.log("Wrote", file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: {
		offline: { type: "boolean" }, issue: { type: "string", multiple: true }, objective: { type: "string" },
		base: { type: "string" }, clear: { type: "boolean" }, run: { type: "string" }, property: { type: "string" },
	} });
	if (values.run || values.property) {
		const { found, lines } = inspectRun(join(REPO_ROOT, "ci-artifacts"), values, sourceIdentity(REPO_ROOT));
		console.log(lines.join("\n").trimEnd());
		process.exitCode = found ? 0 : 1;
	} else await writeHandoff(values);
}
