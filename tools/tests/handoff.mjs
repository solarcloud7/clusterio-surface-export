#!/usr/bin/env node
// requires: a Git checkout and optionally prior local verification runs
// produces: ci-artifacts/handoff.md with source identity, evidence, owner review and diagnostics
// does not: publish notes, unlock sources or contact the running cluster in offline mode
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { latestRun } from "../shared/verification-run.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { allRows, coverageOffline } from "./testkit/coverage.mjs";
import { faultEvidence } from "./testkit/property-evidence.mjs";
import { scopeReview } from "./scope-review.mjs";
import { diagnose } from "./doctor.mjs";

const clean = text => redactDiagnostic(text).replace(/[\r\n]+/g, " ");
const link = (r, name, file) => "[" + name + "](" + r.directory + "/" + file + ")";
const matches = (r, current) => !!current.sourceSha256 && r.source.sourceSha256 === current.sourceSha256;

export function handoff(current, run, doctor, issues = [], context = {}) {
	const { generated = new Date().toISOString(), full, review, report, objective, fault, historyError, artifacts = [] } = context;
	const lines = ["# Surface Export handoff", "", "Generated " + generated,
		"", "Checkout `" + current.head + "` (" + (current.dirty ? "uncommitted changes" : "clean") + ")",
		"", "Objective — " + (objective ? clean(objective) : "unsupplied"), "", "## Verification", ""];
	if (historyError) lines.push("History unavailable — " + clean(historyError), "");
	if (run) {
		lines.push("Run started " + run.started + " on `" + run.source.head + "`" +
			(run.source.dirty ? " with uncommitted changes." : "."),
			"", "Recorded result **" + run.status + "** for the listed groups. " +
			(matches(run, current) ? "The source files match this checkout." : "**Stale evidence.** The source files have changed."),
			"", ...run.checks.map(c => "- " + c.name + " — " + c.status +
				(c.evidence ? " (" + clean(c.evidence.reason) + ")" : "")),
			"", [link(run, "Run record", "verification.json"), ...artifacts.map(f => link(run, f, f))].join(" · "));
		for (const name of ["gallery", "negative"]) {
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
			...(review.safeguards ?? []).map(p => "- Owner review of " + p),
			...review.changed.filter(c => c.owner).map(c => "- " + clean(c.key) + " — " + c.kind));
	}
	const wanted = report ? allRows(report).filter(r => r.disposition === "track") : [];
	if (report) {
		const count = state => wanted.filter(r => r.verification === state).length;
		lines.push("", `Factorio ${report.pin} · ${wanted.length} wanted · ${count("passed")} passed · ${count("failed")} failed · ${count("unknown")} unknown`);
		for (const row of allRows(report).filter(r => r.contract)) {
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
	let next = "Review the remaining wanted properties with `npm run dashboard`.";
	if (historyError) next = "Inspect the unreadable verification history before relying on earlier checks.";
	else if (unresolved) next = "Resolve the " + full.status + " full run on this source and rerun `npm run verify -- --all`.";
	else if (retry) next = "Inspect the current plan with `npm run verify -- --plan` and rerun the affected checks.";
	else if (needsGallery) next = "Investigate the missing or failed evidence with `npm run gallery -- --negative`.";
	else if (!review || review.owner || review.unavailable) next = "Resolve the scope review before merging.";
	lines.push("", "## Next step", "", next,
		"", "## Recovery", "",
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
	return notes;
}

export async function writeHandoff(options = { offline: true }) {
	const dir = join(REPO_ROOT, "ci-artifacts");
	mkdirSync(dir, { recursive: true });
	const notes = savedNotes(dir, options);
	let run, full, historyError;
	try {
		run = options.dir ? JSON.parse(readFileSync(join(options.dir, "verification.json"))) : latestRun(dir);
	} catch (error) {
		historyError = error.message;
	}
	const artifacts = ["scope.json", "support.md", "properties.json", "negative/properties.json"]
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
	writeFileSync(file, handoff(current, run, doctor, notes.issues, {
		full, review, report, artifacts, historyError, fault, objective: notes.objective,
	}));
	console.log("Wrote", file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: {
		offline: { type: "boolean" }, issue: { type: "string", multiple: true }, objective: { type: "string" },
		base: { type: "string" }, clear: { type: "boolean" },
	} });
	await writeHandoff(values);
}
