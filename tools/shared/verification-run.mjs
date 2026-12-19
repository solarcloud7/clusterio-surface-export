import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { REPO_ROOT } from "./seeded-instances.mjs";
import { sourceIdentity } from "./verification-evidence.mjs";

import requirements from "../../tests/lab-gallery/requirements.json" with { type: "json" };
import { galleryVerdict } from "../../tests/lab-gallery/verdict.mjs";
import { loadIndex } from "../tests/testkit/api-oracle.mjs";

function assessGallery(dir, check) {
	try {
		const bytes = readFileSync(join(dir, "properties.json"));
		check.observationSha256 = createHash("sha256").update(bytes).digest("hex");
		return galleryVerdict(JSON.parse(bytes), check.engine);
	} catch (error) {
		if (error.code === "ENOENT" || error instanceof SyntaxError) {
			return { verification: "unknown", reason: "Missing or unreadable Gallery measurements" };
		}
		throw error;
	}
}

export async function recordChecks(dir, plan, tasks, source, identify = () => sourceIdentity(REPO_ROOT)) {
	const run = {
		started: new Date().toISOString(), directory: basename(dir), source,
		status: "incomplete", checks: plan.map(name => ({ name, status: "pending" })),
	};
	const gallery = run.checks.find(c => c.name === "gallery");
	if (gallery) {
		gallery.required = requirements;
		gallery.engine = loadIndex().application_version;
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
		try {
			if (check === gallery && existsSync(join(dir, "properties.json"))) throw new Error("Gallery needs a fresh directory");
			try {
				await tasks[check.name]();
			} catch (error) {
				if (check === gallery) {
					try { check.evidence = assessGallery(dir, check); }
					catch { check.evidence = { verification: "unknown", reason: "Evidence could not be evaluated" }; }
				}
				throw error;
			}
			if (check === gallery) {
				check.evidence = assessGallery(dir, check);
				if (check.evidence.verification !== "passed") throw new Error(check.evidence.reason);
			}
			check.status = "passed";
		} catch (error) {
			check.status = "failed";
			run.status = "failed";
			throw error;
		} finally {
			check.elapsedMs = Date.now() - start;
			if (check === gallery && check.status === "failed") {
				try {
					if (identify().sourceSha256 !== source.sourceSha256) run.status = "source changed";
				} catch { run.status = "source unknown"; }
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

export function latestRun(artifacts, include = () => true) {
	let latest;
	for (const entry of readdirSync(artifacts, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith("verify-")) continue;
		let run;
		try {
			run = JSON.parse(readFileSync(join(artifacts, entry.name, "verification.json"), "utf8"));
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
		if (include(run) && (!latest || run.started > latest.started)) {
			latest = { ...run, directory: entry.name };
		}
	}
	return latest;
}
