import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "../../shared/seeded-instances.mjs";
import { latestRun } from "../../shared/verification-run.mjs";
import { sourceIdentity } from "../../shared/verification-evidence.mjs";
import requirements from "../../../tests/lab-gallery/requirements.json" with { type: "json" };

const unknown = reason => ({ verification: "unknown", reason });
const key = row => JSON.stringify([row?.property, row?.fixture]);

function compare(contract, rows, pin) {
	const stages = requirements.checkpoints;
	if (rows.length > stages.length) return unknown("Duplicate observations");
	for (const [i, row] of rows.entries()) {
		const [stage, host] = stages[i];
		if (row.stage !== stage || row.host !== host || row.engine !== pin || typeof row.value !== "boolean") {
			return unknown("Missing or incompatible reading at " + stage);
		}
		if (row.value !== contract.expected) return i === 0 ? unknown("Source was not armed") :
			{ verification: "failed", reason: `Changed from ${contract.expected} to ${row.value} at ${stage}` };
	}
	if (rows.length !== stages.length) return unknown("Incomplete round trip");
	return { verification: "passed", reason: `Kept ${contract.expected} at ${stages.map(([stage]) => stage).join(", ")}` };
}

// Keep the relative order within each fixture. Other fixtures may share the same physical reads.
export function compareProperties(pin, observations, contracts = requirements.properties) {
	const groups = Map.groupBy(Array.isArray(observations) ? observations : [], key);
	return contracts.map(c => ({ ...c, ...compare(c, groups.get(key(c)) ?? [], pin) }));
}

export function assessProperties(run, source, pin, observations, contracts = requirements.properties) {
	const check = run?.checks?.find(c => c.name === "gallery");
	const missing = reason => contracts.map(c => ({ ...c, ...unknown(reason) }));
	if (!check || !source?.sourceSha256 || run.source?.sourceSha256 !== source.sourceSha256) {
		return missing("No Gallery evidence for this checkout");
	}
	if (!["passed", "failed"].includes(run.status) || check.status !== run.status) {
		return missing("Gallery did not finish on a stable checkout");
	}
	return compareProperties(pin, observations, contracts).map(result =>
		check.status !== "passed" && result.verification === "passed"
			? { ...result, ...unknown("Incomplete round trip") } : result);
}

export function localEvidence(pin, runDirectory) {
	const dir = join(REPO_ROOT, "ci-artifacts");
	const missing = reason => requirements.properties.map(c => ({ ...c, ...unknown(reason) }));
	if (!existsSync(dir)) return missing("No local Gallery run");
	try {
		const run = runDirectory
			? JSON.parse(readFileSync(join(runDirectory, "verification.json"), "utf8"))
			: latestRun(dir, r => r.checks?.some(c => c.name === "gallery"));
		if (!run) return missing("No local Gallery run");
		const check = run.checks.find(c => c.name === "gallery");
		if (!check?.observationSha256) return missing("No recorded Gallery readings");
		const bytes = readFileSync(join(runDirectory ?? join(dir, run.directory), "properties.json"));
		if (createHash("sha256").update(bytes).digest("hex") !== check.observationSha256) {
			return missing("Gallery readings changed after the run");
		}
		return assessProperties(run, sourceIdentity(REPO_ROOT), pin, JSON.parse(bytes));
	} catch (error) {
		return missing("Could not load Gallery evidence (" + error.message + ")");
	}
}
