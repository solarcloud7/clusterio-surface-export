// requires: the ci-artifacts folder. verify.mjs calls this after every run with a reference comparison.
// produces: space on the disk. One comparison writes about 300 MB of raw readings, and nothing deleted them.
// does not: touch reports, logs or saves, or the readings of a run that is unfinished, has no record, is cited in
//           a tracked file or is the last one in which everything passed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { latestRun, readRun } from "../shared/verification-run.mjs";

const DAY = 24 * 60 * 60 * 1000;

export function citedRuns(root = REPO_ROOT) {
	const found = spawnSync("git", ["grep", "-hoE", "verify-[A-Za-z0-9]{6}"], { cwd: root, encoding: "utf8" });
	// Git exits with 1 when nothing matches. Anything else means the citations are unknown.
	if (found.status !== 0 && found.status !== 1) throw new Error("Could not look for cited runs: " + (found.stderr || found.error?.message));
	return new Set(found.stdout.split("\n").filter(Boolean));
}

export function removeOldReadings(artifacts, { cited = citedRuns(), now = Date.now(), keep = 2 } = {}) {
	const runs = [];
	for (const entry of readdirSync(artifacts, { withFileTypes: true })) {
		const dir = join(artifacts, entry.name), folder = join(dir, "reference");
		if (!entry.isDirectory() || !entry.name.startsWith("verify-") || !existsSync(folder) || !existsSync(join(dir, "verification.json"))) continue;
		const files = readdirSync(folder, { recursive: true }).filter(file => file.endsWith(".jsonl")).map(file => join(folder, file));
		const run = readRun(dir);
		// Another session may still be writing. After a day such a run was stopped.
		if (files.length && (run.status !== "incomplete" || now - Date.parse(run.started) > DAY)) runs.push({ run, files });
	}
	runs.sort((a, b) => a.run.started < b.run.started ? 1 : -1);
	const accepted = latestRun(artifacts, r => r.status === "passed"
		&& ["gallery", "negative", "reference"].every(k => r.checks.some(c => c.name === k && c.status === "passed")))?.directory;
	const old = runs.slice(keep).filter(({ run }) => run.directory !== accepted && !cited.has(run.directory));
	let bytes = 0;
	for (const file of old.flatMap(r => r.files)) {
		bytes += statSync(file).size;
		rmSync(file);
	}
	return { runs: old.map(r => r.run.directory), bytes };
}
