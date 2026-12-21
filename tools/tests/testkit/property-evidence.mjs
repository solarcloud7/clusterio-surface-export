import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "../../shared/seeded-instances.mjs";
import { latestRun, readRun } from "../../shared/verification-run.mjs";
import { sourceIdentity } from "../../shared/verification-evidence.mjs";
import requirements from "../../../tests/lab-gallery/requirements.json" with { type: "json" };

import { compareProperties, galleryVerdict } from "../../../tests/lab-gallery/verdict.mjs";
import { tagClaims } from "../../../tests/lab-gallery/name-tags.mjs";
import { readReferenceEvidence } from "../../../tests/lab-gallery/reference-evidence.mjs";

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

function readMeasured(dir, check, pin) {
	if (!check?.observationSha256) throw new Error("No recorded Gallery readings");
	if (check.engine !== pin) throw new Error("The run used a different Factorio version");
	const bytes = readFileSync(join(dir, "properties.json"));
	if (createHash("sha256").update(bytes).digest("hex") !== check.observationSha256) {
		throw new Error("Gallery readings changed after the run");
	}
	return JSON.parse(bytes);
}

function readFault(folder, check, pin) {
	if (!check) return unknown("This run did not include a broken restore");
	try {
		const data = readMeasured(join(folder, "negative"), check, pin);
		const verdict = galleryVerdict(data, pin, true);
		if (verdict.verification === "unknown") return verdict;
		if (verdict.verification !== check.status) return unknown("The restore check and its readings disagree");
		return { ...verdict, data };
	} catch (error) {
		return unknown("Could not verify fault evidence (" + error.message + ")");
	}
}

// One snapshot for the checklist and the checkpoint view. Never pair readings from different runs.
export function galleryEvidence(pin, {
	artifacts = join(REPO_ROOT, "ci-artifacts"), runDirectory, current,
} = {}) {
	let tags = { ...unknown("No matching same-save evidence"), claims: tagClaims({}) };
	const missing = reason => ({
		tags,
		properties: requirements.properties.map(c => ({ ...c, ...unknown(reason) })),
		control: unknown(reason), fault: unknown(reason),
	});
	if (!runDirectory && !existsSync(artifacts)) return missing("No local Gallery run");
	try {
		const run = runDirectory
			? readRun(runDirectory)
			: latestRun(artifacts, r => r.checks.some(c => ["gallery", "negative", "reference"].includes(c.name)));
		if (!run) return missing("No local Gallery run");
		if (run.status === "incomplete") return missing("The latest run has not finished");
		if (typeof run.source.head !== "string" || !Number.isFinite(Date.parse(run.started))) {
			return missing("The run is missing its revision or start time");
		}
		const source = current ?? sourceIdentity(REPO_ROOT);
		if (!source.sourceSha256 || run.source.sourceSha256 !== source.sourceSha256) {
			return missing("The project files have changed since the last run");
		}
		const check = run.checks.find(c => c.name === "gallery");
		const negative = run.checks.find(c => c.name === "negative");
		if (new Set(run.checks.map(c => c.name)).size !== run.checks.length) return missing("Duplicate checks in the run");
		const folder = runDirectory ?? join(artifacts, run.directory);
		const reference = run.checks.find(c => c.name === "reference");
		if (run.status === "passed" && reference?.status === "passed" && reference.evidence?.sha256 &&
			reference.engine === pin && source.head === run.source.head) {
			try { tags = readReferenceEvidence(folder, pin, run.source, reference.evidence.sha256); }
			catch (error) { tags.reason = error.message; }
		}
		if (!check) return missing("No Gallery control in this run");
		const faultFailed = run.status === "failed" && check?.status === "passed" && negative?.status === "failed";
		if (!["passed", "failed"].includes(run.status) || (!faultFailed && check?.status !== run.status)) {
			return missing("Gallery did not finish on a stable checkout");
		}
		const data = readMeasured(folder, check, pin);
		const verdict = galleryVerdict(data, pin);
		if (verdict.verification === "unknown") return missing(verdict.reason);
		if (verdict.verification !== check.status) return missing("The transfer check and its readings disagree");
		const properties = assessProperties(run, source, pin, data.observations);
		const record = { head: run.source.head, dirty: run.source.dirty, started: run.started, directory: run.directory };
		const control = faultFailed ? unknown("Round trip recorded. The broken restore check failed.") : verdict;
		const fault = check.status === "passed" ? readFault(folder, negative, pin) : unknown("A passing round trip is required");
		return { record, properties, control: { ...control, data }, fault, tags };
	} catch (error) {
		return missing("Could not load Gallery evidence (" + error.message + ")");
	}
}

export function faultEvidence(artifacts, current, pin) {
	const { verification, reason } = galleryEvidence(pin, { artifacts, current }).fault;
	return { verification, reason };
}
