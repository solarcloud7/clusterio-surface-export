#!/usr/bin/env node
// requires: a Git checkout and optionally prior local verification runs
// produces: ci-artifacts/handoff.md with source identity, evidence, owner review and diagnostics
// does not: publish notes, unlock sources or contact the running cluster in offline mode
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { latestRun, readRun } from "../shared/verification-run.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { allRows, coverageOffline, loadTriage } from "./testkit/coverage.mjs";
import { faultEvidence } from "./testkit/property-evidence.mjs";
import { scopeReview } from "./scope-review.mjs";
import { diagnose } from "./doctor.mjs";
import { readReferenceEvidence } from "../../tests/lab-gallery/reference-evidence.mjs";
import { differingMembers } from "../../tests/lab-gallery/reference-diff.mjs";

const clean = text => redactDiagnostic(text).replace(/[\r\n]+/g, " ");
const link = (r, name, file) => "[" + name + "](" + r.directory + "/" + file + ")";
const matches = (r, current) => !!current.sourceSha256 && r.source.head === current.head && r.source.sourceSha256 === current.sourceSha256;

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
		"- " + ["tags.json", "collision/comparison.json", "drift.json", "engine.json", "crafting.json"]
			.map(file => link(run, file, "reference/" + file)).join(" · ")];
	let next;
	for (const side of ["resident", "transfer"]) {
		const g = drift[side];
		lines.push("- " + side + " — " + g.new.length + " new, " + g.recurring.length + " recurring, " +
			g.unpaired.length + " unpaired, " + g.newlyUnreadable.length + " newly unreadable, " +
			g.missingEvidence.length + " missing observations, " + g.unreadable.length + " total unreadable");
		for (const key of ["missingEvidence", "newlyUnreadable", "new"]) {
			if (g[key].length) next ??= "Inspect " + side + " readings for `" + clean(g[key][0]) + "` in " +
				link(run, "the comparison", "reference/review.md") + " and establish the player impact.";
		}
	}
	const rows = JSON.parse(readFileSync(join(root, "reference/original-vs-arrival.json")));
	const members = differingMembers(rows, new Map(loadTriage().map(e => [e.class + "." + e.attribute, e])));
	lines.push("- " + members.filter(m => !m.ruling).length + " of " + members.length + " API members that differ on arrival have no owner ruling");
	const missing = rows.find(r => r.status === "missing" && r.path.includes(".filters["));
	if (missing) next ??= "Compare hub requests by item, quality and count before and after transfer. Determine whether " +
		"missing filter positions represent lost requests or reordered entries in " + link(run, "the readings", "reference/original-vs-arrival.json") + ".";
	return { lines, next: next ?? "Review remaining differences and failed reads in " + link(run, "the comparison", "reference/review.md") + "." };
}

export function handoff(current, run, doctor, issues = [], context = {}) {
	const { generated = new Date().toISOString(), full, review, report, objective, fault, historyError, artifacts = [] } = context;
	const lines = ["# Surface Export handoff", "", "Generated " + generated,
		"", "Checkout `" + current.head + "` (" + (current.dirty ? "uncommitted changes" : "clean") + ")",
		"", "Objective — " + (objective ? clean(objective) : "Preserve the incoming platform and existing worlds, or refuse safely."),
		"", "[Earlier investigations and limits](../tests/lab-gallery/findings.md)", "",
		...(context.reference?.lines ?? ["No matching, verified same-save comparison available."]), ""];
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
			...(review.safeguards ?? []).map(p => "- Owner review of " + p),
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
	return notes;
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
	const summary = handoff(current, run, doctor, notes.issues, {
		full, review, report, artifacts, historyError, fault, objective: notes.objective, reference,
	});
	writeFileSync(file, summary);
	console.log(summary.split("## Verification")[0].trimEnd());
	console.log("Wrote", file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: {
		offline: { type: "boolean" }, issue: { type: "string", multiple: true }, objective: { type: "string" },
		base: { type: "string" }, clear: { type: "boolean" },
	} });
	await writeHandoff(values);
}
