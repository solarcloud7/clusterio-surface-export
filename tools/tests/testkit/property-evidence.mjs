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

function readFault(run, dir, pin) {
	const check = run?.checks.find(c => c.name === "negative");
	if (!check) return unknown("No broken restore was tested on these files");
	if (check.status !== run.status) return unknown("The broken restore did not finish on a stable checkout");
	try {
		const data = readMeasured(join(dir, "negative"), check, pin);
		const verdict = galleryVerdict(data, pin, true);
		if (verdict.verification === "unknown") return verdict;
		if (verdict.verification !== check.status) return unknown("The restore check and its readings disagree");
		return { ...verdict, data };
	} catch (error) {
		return unknown("Could not verify fault evidence (" + error.message + ")");
	}
}

// The newest run of each kind on the same files. One that failed or never finished still counts.
export function newestRuns(artifacts, sourceSha256) {
	const newest = kind => latestRun(artifacts, r => r.source.sourceSha256 === sourceSha256 && r.checks.some(c => c.name === kind));
	return { gallery: newest("gallery"), negative: newest("negative"), reference: newest("reference") };
}

// The newest files on which every kind passed last, in one run or several.
export function acceptedRuns(artifacts) {
	const passed = r => r?.status === "passed";
	const last = latestRun(artifacts, r => passed(r) && r.checks.some(c => c.name === "reference") &&
		Object.values(newestRuns(artifacts, r.source.sourceSha256)).every(passed));
	return last && newestRuns(artifacts, last.source.sourceSha256);
}

// One snapshot for the checklist and the checkpoint view. Arrivals, refusals and name tags may come
// from separate runs, but only on the same files.
export function galleryEvidence(pin, {
	artifacts = join(REPO_ROOT, "ci-artifacts"), runDirectory, current,
} = {}) {
	let tags = { ...unknown("No matching same-save evidence"), claims: tagClaims({}) }, fault;
	const missing = reason => ({
		tags,
		properties: requirements.properties.map(c => ({ ...c, ...unknown(reason) })),
		control: unknown(reason), fault: fault ?? unknown(reason),
	});
	if (!runDirectory && !existsSync(artifacts)) return missing("No local Gallery run");
	try {
		const source = current ?? sourceIdentity(REPO_ROOT);
		const only = runDirectory && readRun(runDirectory);
		const { gallery: run, negative, reference: pair } = only ? { gallery: only, negative: only, reference: only }
			: newestRuns(artifacts, source.sourceSha256);
		for (const r of [run, negative, pair].filter(Boolean)) {
			if (r.source.sourceSha256 !== source.sourceSha256) return missing("The project files have changed since the run");
			if (typeof r.source.head !== "string" || !Number.isFinite(Date.parse(r.started))) {
				return missing("The run is missing its revision or start time");
			}
			if (new Set(r.checks.map(c => c.name)).size !== r.checks.length) return missing("Duplicate checks in the run");
		}
		const folder = r => runDirectory ?? join(artifacts, r?.directory ?? "");
		const reference = pair?.checks.find(c => c.name === "reference");
		if (pair?.status === "passed" && reference?.status === "passed" && reference.evidence?.sha256 &&
			reference.engine === pin) {
			try { tags = readReferenceEvidence(folder(pair), pin, pair.source, reference.evidence.sha256); }
			catch (error) { tags.reason = error.message; }
		}
		fault = readFault(negative, folder(negative), pin);
		const check = run?.checks.find(c => c.name === "gallery");
		if (!check) return missing("No Gallery control on these files");
		const faultFailed = run.status === "failed" && check.status === "passed" &&
			run.checks.find(c => c.name === "negative")?.status === "failed";
		if (!["passed", "failed"].includes(run.status) || (!faultFailed && check.status !== run.status)) {
			return missing("Gallery did not finish on a stable checkout");
		}
		const data = readMeasured(folder(run), check, pin);
		const verdict = galleryVerdict(data, pin);
		if (verdict.verification === "unknown") return missing(verdict.reason);
		if (verdict.verification !== check.status) return missing("The transfer check and its readings disagree");
		const properties = assessProperties(run, source, pin, data.observations);
		const record = { head: run.source.head, dirty: run.source.dirty, started: run.started, directory: run.directory };
		const control = faultFailed ? unknown("Round trip recorded. The broken restore check failed.") : verdict;
		return { record, properties, control: { ...control, data }, fault, tags };
	} catch (error) {
		return missing("Could not load Gallery evidence (" + error.message + ")");
	}
}

export function faultEvidence(artifacts, current, pin) {
	const { verification, reason } = galleryEvidence(pin, { artifacts, current }).fault;
	return { verification, reason };
}
