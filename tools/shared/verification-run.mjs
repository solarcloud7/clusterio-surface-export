import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { REPO_ROOT } from "./seeded-instances.mjs";
import { sourceIdentity } from "./verification-evidence.mjs";

export async function recordChecks(dir, plan, tasks, source, identify = () => sourceIdentity(REPO_ROOT)) {
	const run = {
		started: new Date().toISOString(), directory: basename(dir), source,
		status: "incomplete", checks: plan.map(name => ({ name, status: "pending" })),
	};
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
			await tasks[check.name]();
			check.status = "passed";
		} catch (error) {
			check.status = "failed";
			run.status = "failed";
			throw error;
		} finally {
			check.elapsedMs = Date.now() - start;
			const readings = join(dir, "properties.json");
			if (check.name === "gallery" && existsSync(readings)) {
				check.observationSha256 = createHash("sha256").update(readFileSync(readings)).digest("hex");
				if (check.status === "failed" && identify().sourceSha256 !== source.sourceSha256) {
					run.status = "source changed";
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
