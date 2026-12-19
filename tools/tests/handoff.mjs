#!/usr/bin/env node
// requires: a Git checkout and optionally a previous verification run. --offline skips the local cluster.
// produces: ci-artifacts/handoff.md with observed build information, test scope, pending work and recovery guidance
// does not: publish the handoff, infer a deployed commit from a version or resume transfers
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { latestRun } from "../shared/verification-run.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { redactDiagnostic } from "../shared/diagnostics.mjs";
import { diagnose } from "./doctor.mjs";

export function handoff(current, run, doctor, issues = []) {
	const lines = ["# Surface Export handoff", "", "Generated " + new Date().toISOString(),
		"", "Checkout `" + current.head + "` (" + (current.dirty ? "uncommitted changes" : "clean") + ")",
		"", "## Verification", ""];
	if (run) {
		const same = run.source.sourceSha256 === current.sourceSha256;
		lines.push("Run started " + run.started + " on `" + run.source.head + "`" +
			(run.source.dirty ? " with uncommitted changes." : "."),
			"", "Result **" + run.status + "** for the listed groups. " +
			(same ? "The source files match this checkout." : "**Stale evidence.** The source files have changed."),
			"", ...run.checks.map(c => "- " + c.name + " — " + c.status),
			"", "[Run record](" + run.directory + "/verification.json)");
		if (!same || run.status !== "passed") issues = [...issues, "Run npm run verify on the current checkout."];
	} else {
		lines.push("No verification run recorded.");
		issues = [...issues, "Run npm run verify to collect evidence."];
	}
	lines.push("", "## Development environment", "");
	if (doctor.offline) lines.push("Offline mode skipped the running cluster and deployed build.", "");
	for (const check of doctor.checks) {
		if (check.status !== "pass" || ["Loaded modules", "Container health", "Development build"].includes(check.name)) {
			lines.push("- " + check.name + " (" + check.status + ") — " + check.detail);
		}
	}
	lines.push("", "## Outstanding work", "");
	const open = [...issues, ...doctor.checks.filter(c => c.status !== "pass").map(c => "Review " + c.name + " above.")];
	lines.push(...(open.length ? open.map(s => "- " + redactDiagnostic(s).replace(/[\r\n]+/g, " ")) :
		["No issues supplied or detected by these checks."]));
	lines.push("", "## Recovery", "",
		"Preserve both saves and their matching journals before intervening. Keep the source protected while ownership is uncertain.",
		"Use the [recovery guide](../docs/admins/recovery.md) before retrying or unlocking a transfer.", "");
	return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: { offline: { type: "boolean" }, issue: { type: "string", multiple: true } } });
	const dir = join(REPO_ROOT, "ci-artifacts");
	mkdirSync(dir, { recursive: true });
	const doctor = await diagnose(values);
	const file = join(dir, "handoff.md");
	writeFileSync(file, handoff(sourceIdentity(REPO_ROOT), latestRun(dir), doctor, values.issue));
	console.log("Wrote", file);
}
