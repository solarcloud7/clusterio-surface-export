import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { REPO_ROOT } from "../../shared/seeded-instances.mjs";
import { latestRun, readRun } from "../../shared/verification-run.mjs";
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
		return verdict.verification === "passed" ? { ...verdict, data } : unknown(verdict.reason);
	} catch (error) {
		return unknown("Could not verify fault evidence (" + error.message + ")");
	}
}

// One snapshot for the checklist and the checkpoint view. Never pair readings from different runs.
export function galleryEvidence(pin, {
	artifacts = join(REPO_ROOT, "ci-artifacts"), runDirectory, current, latestCheck = "gallery",
} = {}) {
	const missing = reason => ({
		properties: requirements.properties.map(c => ({ ...c, ...unknown(reason) })),
		control: unknown(reason), fault: unknown(reason),
	});
	if (!runDirectory && !existsSync(artifacts)) return missing("No local Gallery run");
	try {
		const run = runDirectory
			? readRun(runDirectory)
			: latestRun(artifacts, r => r.checks.some(c => c.name === latestCheck));
		if (!run) return missing("No local Gallery run");
		if (run.status === "incomplete") return missing("The latest run has not finished");
		const source = current ?? sourceIdentity(REPO_ROOT);
		if (!source.sourceSha256 || run.source.sourceSha256 !== source.sourceSha256) {
			return missing("The project files have changed since the last run");
		}
		const check = run.checks.find(c => c.name === "gallery");
		const negative = run.checks.find(c => c.name === "negative");
		if (new Set(run.checks.map(c => c.name)).size !== run.checks.length) return missing("Duplicate checks in the run");
		if (negative?.status === "failed") return missing("The broken restore check failed");
		if (!["passed", "failed"].includes(run.status) || check?.status !== run.status) {
			return missing("Gallery did not finish on a stable checkout");
		}
		const folder = runDirectory ?? join(artifacts, run.directory);
		const data = readMeasured(folder, check, pin);
		const verdict = galleryVerdict(data, pin);
		if (run.status === "passed" && verdict.verification !== "passed") return missing(verdict.reason);
		const properties = assessProperties(run, source, pin, data.observations);
		const record = { head: run.source.head, dirty: run.source.dirty, started: run.started, directory: run.directory };
		if (run.status !== "passed") {
			const control = verdict.verification === "passed" ? unknown("The run failed before completion") : verdict;
			return { record, properties, control, fault: unknown("A passing round trip is required") };
		}
		return { record, properties, control: { ...verdict, data }, fault: readFault(folder, negative, pin) };
	} catch (error) {
		return missing("Could not load Gallery evidence (" + error.message + ")");
	}
}

export function localEvidence(pin, runDirectory) {
	return galleryEvidence(pin, { runDirectory }).properties;
}

export function faultEvidence(artifacts, current, pin) {
	const { verification, reason } = galleryEvidence(pin, { artifacts, current, latestCheck: "negative" }).fault;
	return { verification, reason };
}
