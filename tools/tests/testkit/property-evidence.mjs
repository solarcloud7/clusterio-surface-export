import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "../../shared/seeded-instances.mjs";
import { latestRun } from "../../shared/verification-run.mjs";
import { sourceIdentity } from "../../shared/verification-evidence.mjs";
import requirements from "../../../tests/lab-gallery/requirements.json" with { type: "json" };

import { compareProperties, galleryVerdict } from "../../../tests/lab-gallery/verdict.mjs";

const unknown = reason => ({ verification: "unknown", reason });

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

function readMeasured(dir, check) {
	const bytes = readFileSync(join(dir, "properties.json"));
	if (createHash("sha256").update(bytes).digest("hex") !== check?.observationSha256) {
		throw new Error("Gallery readings changed after the run");
	}
	return JSON.parse(bytes);
}

export function faultEvidence(dir, current, pin) {
	try {
		const run = latestRun(dir, r => r.checks.some(c => c.name === "negative"));
		if (!run || !current.sourceSha256 || run.source.sourceSha256 !== current.sourceSha256) {
			return unknown("No matching fault run");
		}
		const negative = run.checks.find(c => c.name === "negative");
		const control = run.checks.find(c => c.name === "gallery");
		if (run.status !== "passed" || negative.status !== "passed" || control?.status !== "passed") {
			return unknown("Last fault run did not pass");
		}
		const folder = join(dir, run.directory);
		const baseline = galleryVerdict(readMeasured(folder, control), pin);
		if (baseline.verification !== "passed") return unknown("Control evidence incomplete");
		return galleryVerdict(readMeasured(join(folder, "negative"), negative), pin, true);
	} catch (error) {
		return unknown("Could not verify fault evidence (" + error.message + ")");
	}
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
		const data = readMeasured(runDirectory ?? join(dir, run.directory), check);
		if (run.status === "passed") {
			const verdict = galleryVerdict(data, pin);
			if (verdict.verification !== "passed") return missing(verdict.reason);
		}
		return assessProperties(run, sourceIdentity(REPO_ROOT), pin, data.observations ?? data);
	} catch (error) {
		return missing("Could not load Gallery evidence (" + error.message + ")");
	}
}
