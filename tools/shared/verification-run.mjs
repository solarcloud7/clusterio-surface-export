import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { REPO_ROOT } from "./seeded-instances.mjs";
import { sourceIdentity } from "./verification-evidence.mjs";

import requirements from "../../tests/lab-gallery/requirements.json" with { type: "json" };
import { rejectionCheckpoints } from "../../tests/lab-gallery/roundtrip.mjs";
import { galleryVerdict } from "../../tests/lab-gallery/verdict.mjs";
import { loadIndex } from "../tests/testkit/api-oracle.mjs";
import fixture from "../../tests/lab-gallery/reference-save.json" with { type: "json" };

import { readReferenceEvidence } from "../../tests/lab-gallery/reference-evidence.mjs";

// Show a group's output and keep a copy, so the handoff can say why it failed.
export function runLogged(log, command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd: REPO_ROOT, ...options, stdio: ["ignore", "pipe", "pipe"] });
		child.on("error", reject);
		for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
			try {
				appendFileSync(log, chunk);
				process.stdout.write(chunk);
			} catch (error) {
				child.kill();
				reject(error);
			}
		});
		child.on("close", code => code === 0 ? resolve() : reject(new Error("Failed with exit " + code + ". See " + log)));
	});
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

export async function recordChecks(dir, plan, tasks, source, identify = () => sourceIdentity(REPO_ROOT), full = false, lanes = []) {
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
		// Windows can refuse the rename for a moment while another process reads the record.
		for (let tries = 1; ; tries++) {
			try { return renameSync(path + ".tmp", path); }
			catch (error) {
				if (tries === 20 || !["EACCES", "EBUSY", "EPERM"].includes(error.code)) throw error;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
			}
		}
	};
	const perform = async check => {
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
					try {
						check.evidence = assessGallery(folder, check);
						// Without measurements, the only cause is the error that stopped the run.
						if (!check.observationSha256) check.evidence.reason = error.message + " — " + check.evidence.reason;
					}
					catch (problem) {
						console.error("Gallery evidence unavailable", problem.message);
						check.evidence = { verification: "unknown", reason: "Evidence could not be evaluated" };
					}
				}
				throw error;
			}
			if (check.name === "reference") {
				check.evidence = readReferenceEvidence(dir, check.engine, source);
				console.log(check.evidence.coverage);
				if (check.evidence.verification !== "passed") throw new Error(check.evidence.reason);
				for (const claim of check.evidence.claims) console.log(claim.verification, claim.behavior);
			}
			if (check.required) {
				check.evidence = assessGallery(folder, check);
				if (check.evidence.verification !== "passed") throw new Error(check.evidence.reason);
			}
			check.status = "passed";
		} catch (error) {
			if (check.name === "reference") check.evidence ??= { verification: "unknown", reason: error.message };
			check.status = "failed";
			throw error;
		} finally {
			check.elapsedMs = Date.now() - start;
			save();
		}
	};
	const failures = [];
	const inTurn = async checks => {
		try { for (const check of checks) await perform(check); }
		catch (error) { failures.push(error); }
	};
	await inTurn(run.checks.filter(c => !lanes.flat().includes(c.name)));
	// Every lane finishes and removes its own servers before a failure ends the run.
	if (!failures.length) await Promise.all(lanes.map(names => inTurn(run.checks.filter(c => names.includes(c.name)))));
	if (failures.length) {
		run.status = "failed";
		if (run.checks.some(c => c.status === "failed" && (c.required || c.name === "reference"))) {
			try {
				if (identify().sourceSha256 !== source.sourceSha256) run.status = "source changed";
			} catch (error) {
				console.error("Could not confirm source", error.message);
				run.status = "source unknown";
			}
		}
		save();
		for (const error of failures.slice(1)) console.error("Also failed:", error.message);
		throw failures[0];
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
