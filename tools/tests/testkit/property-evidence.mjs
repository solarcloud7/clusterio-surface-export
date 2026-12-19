import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "../../shared/seeded-instances.mjs";
import { latestRun } from "../../shared/verification-run.mjs";
import { sourceIdentity } from "../../shared/verification-evidence.mjs";
import { leftLane, worlds } from "../../../tests/lab-gallery/roundtrip.mjs";

function unknown(reason) {
	return { verification: "unknown", reason };
}

// The observed values, not a green process exit or the presence of a mapping, decide this contract.
export function assessLane(run, source, pin, observations) {
	const check = run?.checks?.find(c => c.name === "gallery");
	if (!check || !source?.sourceSha256 || run.source?.sourceSha256 !== source.sourceSha256) {
		return unknown("No Gallery evidence for this checkout");
	}
	if (!["passed", "failed"].includes(run.status) || check.status !== run.status) {
		return unknown("Gallery did not finish on a stable checkout");
	}
	const stages = Object.entries(worlds);
	if (!Array.isArray(observations) || observations.length > stages.length) return unknown("Invalid observations");
	for (const [i, row] of observations.entries()) {
		const [stage, host] = stages[i];
		if (row?.property !== leftLane.property || row.fixture !== leftLane.fixture || row.stage !== stage ||
			row.host !== host || row.engine !== pin || typeof row.value !== "boolean") {
			return unknown("Missing or incompatible reading at " + stage);
		}
		if (row.value !== false) return i === 0 ? unknown("Source was not armed") :
			{ verification: "failed", reason: "Left-lane pickup became enabled at " + stage };
	}
	if (observations.length !== stages.length || check.status !== "passed") return unknown("Incomplete round trip");
	return { verification: "passed", reason: "Disabled at source, arrival, refusal and return" };
}

export function localLaneEvidence(pin, runDirectory) {
	const dir = join(REPO_ROOT, "ci-artifacts");
	if (!existsSync(dir)) return unknown("No local Gallery run");
	try {
		const run = runDirectory
			? JSON.parse(readFileSync(join(runDirectory, "verification.json"), "utf8"))
			: latestRun(dir, r => r.checks?.some(c => c.name === "gallery"));
		if (!run) return unknown("No local Gallery run");
		const check = run.checks.find(c => c.name === "gallery");
		if (!check.observationSha256) return unknown("No recorded Gallery readings");
		const bytes = readFileSync(join(runDirectory ?? join(dir, run.directory), "properties.json"));
		if (createHash("sha256").update(bytes).digest("hex") !== check.observationSha256) {
			return unknown("Gallery readings changed after the run");
		}
		return assessLane(run, sourceIdentity(REPO_ROOT), pin, JSON.parse(bytes));
	} catch (error) {
		return unknown("Could not load Gallery evidence (" + error.message + ")");
	}
}
