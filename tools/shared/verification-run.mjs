import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { REPO_ROOT } from "./seeded-instances.mjs";
import { sourceIdentity } from "./verification-evidence.mjs";

import requirements from "../../tests/lab-gallery/requirements.json" with { type: "json" };
import { rejectionCheckpoints } from "../../tests/lab-gallery/roundtrip.mjs";
import { galleryVerdict } from "../../tests/lab-gallery/verdict.mjs";
import { loadIndex } from "../tests/testkit/api-oracle.mjs";
import fixture from "../../tests/lab-gallery/reference-save.json" with { type: "json" };

function assessReference(dir, check) {
	const read = file => JSON.parse(readFileSync(join(dir, "reference", file + ".json")));
	if (read("fixture").sha256 !== fixture.sha256 || read("collision/fixture").sha256 !== fixture.sha256 ||
		read("fixture").engineVersion !== check.engine || !read("comparison").complete ||
		!read("collision/comparison").after || !read("tags").arrivedTags) {
		throw new Error("Missing or incomplete same-save measurements");
	}
	return { verification: "passed", reason: "Collision refused and distinct tags preserved. Review other differences separately." };
}

function assessGallery(dir, check) {
	try {
		const bytes = readFileSync(join(dir, "properties.json"));
		check.observationSha256 = createHash("sha256").update(bytes).digest("hex");
		return galleryVerdict(JSON.parse(bytes), check.engine, check.name === "negative");
	} catch (error) {
		if (error.code === "ENOENT" || error instanceof SyntaxError) {
			return { verification: "unknown", reason: "Missing or unreadable Gallery measurements" };
		}
		throw error;
	}
}

export async function recordChecks(dir, plan, tasks, source, identify = () => sourceIdentity(REPO_ROOT), full = false) {
	const run = {
		started: new Date().toISOString(), directory: basename(dir), source, full,
		status: "incomplete", checks: plan.map(name => ({ name, status: "pending" })),
	};
	for (const check of run.checks) {
		if (check.name === "reference") {
			check.engine = loadIndex().application_version;
			check.archive = fixture.sha256;
		}
		if (!["gallery", "negative"].includes(check.name)) continue;
		check.required = check.name === "negative" ? { ...requirements, checkpoints: rejectionCheckpoints } : requirements;
		check.engine = loadIndex().application_version;
	}
	const save = () => {
		const path = join(dir, "verification.json");
		writeFileSync(path + ".tmp", JSON.stringify(run, null, 2) + "\n");
		renameSync(path + ".tmp", path);
	};
	for (const check of run.checks) {
		check.status = "running";
		save();
		const start = Date.now();
		const folder = check.name === "negative" ? join(dir, "negative") : dir;
		try {
			if (check.name === "reference" && existsSync(join(dir, "reference"))) throw new Error("Reference needs a fresh directory");
			if (check.name === "negative" && !run.checks.some(c => c.name === "gallery" && c.status === "passed")) {
				throw new Error("The negative case needs a passing control");
			}
			if (check.required && existsSync(join(folder, "properties.json"))) throw new Error("Gallery needs a fresh directory");
			try {
				await tasks[check.name]();
			} catch (error) {
				if (check.required) {
					try { check.evidence = assessGallery(folder, check); }
					catch (problem) {
						console.error("Gallery evidence unavailable", problem.message);
						check.evidence = { verification: "unknown", reason: "Evidence could not be evaluated" };
					}
				}
				throw error;
			}
			if (check.name === "reference") check.evidence = assessReference(dir, check);
			if (check.required) {
				check.evidence = assessGallery(folder, check);
				if (check.evidence.verification !== "passed") throw new Error(check.evidence.reason);
			}
			check.status = "passed";
		} catch (error) {
			if (check.name === "reference") check.evidence = { verification: "unknown", reason: error.message };
			check.status = "failed";
			run.status = "failed";
			throw error;
		} finally {
			check.elapsedMs = Date.now() - start;
			if ((check.required || check.name === "reference") && check.status === "failed") {
				try {
					if (identify().sourceSha256 !== source.sourceSha256) run.status = "source changed";
				} catch (error) {
					console.error("Could not confirm source", error.message);
					run.status = "source unknown";
				}
			}
			save();
		}
	}
	const end = identify();
	const changed = run.source.sourceSha256 !== end.sourceSha256 || run.source.head !== end.head;
	run.status = changed ? "source changed" : "passed";
	save();
	if (changed) throw new Error("The checkout changed during verification. Rerun on the intended revision.");
}

export function readRun(dir) {
	const directory = basename(dir);
	const run = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
	if (!run?.source?.head || !run.source.sourceSha256 || !run.started || !run.status ||
		!Array.isArray(run.checks) || !run.checks.length ||
		run.checks.some(c => !c?.name || !c.status || (run.status === "passed" && c.status !== "passed") ||
			(c.status === "passed" && c.evidence && c.evidence.verification !== "passed"))) {
		throw new Error("Incomplete or contradictory verification record in " + directory);
	}
	return { ...run, directory };
}

export function latestRun(artifacts, include = () => true) {
	let latest;
	for (const entry of readdirSync(artifacts, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith("verify-")) continue;
		let run;
		try {
			run = readRun(join(artifacts, entry.name));
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
		if (include(run) && (!latest || run.started > latest.started)) {
			latest = run;
		}
	}
	return latest;
}
