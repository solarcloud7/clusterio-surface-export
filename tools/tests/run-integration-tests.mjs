#!/usr/bin/env node
// requires: the running development cluster passing tools/tests/cluster-readiness.mjs, pwsh when a selected suite is a run-tests.ps1 (exit 2 without it), and each suite's own dependencies; --only and --skip take regular expressions, --list shows the selection
// produces: each tests/integration/<suite>/run-tests.mjs or .ps1 run in turn from the repository root, which MUTATES the development cluster's game state, a pass, skip, fail or interrupted summary, and exit 1 on a failure, interruption, suite left unrun, disallowed skip or no matching suite; exit 3 when readiness fails before any suite
// does not: run suites in parallel, clean up after an interrupted suite (it stops and reports its state unverified), or count a skip without a written reason as a skip

import { spawnSync } from "node:child_process";
import { readdirSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runReadinessGate } from "./cluster-readiness.mjs";
import { SKIP_EXIT_CODE, SKIP_REASON_ENV, ciSkipFailure } from "./integration-skip.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const integrationDir = join(repoRoot, "tests", "integration");

const SKIP = {};
const ARGS = {
};

const argv = process.argv.slice(2);
const flagValue = (name) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
const onlyRe = flagValue("--only") ? new RegExp(flagValue("--only")) : null;
const skipRe = flagValue("--skip") ? new RegExp(flagValue("--skip")) : null;
const failFast = argv.includes("--fail-fast");
const listOnly = argv.includes("--list");
const isCI = !!process.env.GITHUB_ACTIONS;

function discover() {
	const tests = [];
	for (const name of readdirSync(integrationDir).sort()) {
		if (name === "lib") continue;
		const dir = join(integrationDir, name);
		if (!statSync(dir).isDirectory()) continue;
		const mjs = join(dir, "run-tests.mjs");
		const ps1 = join(dir, "run-tests.ps1");
		if (existsSync(mjs)) tests.push({ name, script: mjs, kind: "mjs" });
		else if (existsSync(ps1)) tests.push({ name, script: ps1, kind: "ps1" });
	}
	return tests;
}

function pwshAvailable() {
	const r = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
	return r.status === 0;
}

const skipped = [];
const tests = discover().filter((t) => {
	if (SKIP[t.name]) { skipped.push({ ...t, reason: SKIP[t.name] }); return false; }
	if (onlyRe && !onlyRe.test(t.name)) return false;
	if (skipRe && skipRe.test(t.name)) return false;
	return true;
});

if (listOnly) {
	console.log(`Integration tests under tests/integration/ — ${tests.length} would run:`);
	for (const t of tests) console.log(`  • ${t.name} (${t.kind})${ARGS[t.name] ? `  args: ${ARGS[t.name].join(" ")}` : ""}`);
	if (skipped.length) {
		console.log(`\nSkip-listed (${skipped.length}):`);
		for (const s of skipped) console.log(`  • ${s.name} — ${s.reason}`);
	}
	process.exit(0);
}

if (tests.length === 0) { console.error("No integration tests matched."); process.exit(1); }

if (tests.some((t) => t.kind === "ps1") && !pwshAvailable()) {
	console.error("ERROR: PowerShell 7+ (`pwsh`) is required to run the .ps1 integration tests, but it was not found on PATH.");
	console.error("  macOS:   brew install powershell");
	console.error("  Linux:   https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-linux");
	console.error("  Windows: winget install Microsoft.PowerShell");
	process.exit(2);
}

const readiness = await runReadinessGate();
if (!readiness.ok) {
	if (process.env.SX_GALLERY_PROJECT) {
		console.error("Disposable Gallery readiness failed. Check the failing seed or module above and rerun npm run gallery. "
			+ "The private project will be torn down. Leave development saves and data untouched.");
		process.exit(3);
	}
	console.error("ERROR: cluster readiness preflight FAILED — refusing to run any suite. Read the FAIL lines above; "
		+ "each names what is wrong. Leftover test platforms name their dry-run cleanup audit; refused source recovery "
		+ "quotes the host-log refusal to repair. A wrong or blank world or a stale module version is fixed by "
		+ "./tools/clusterio/deploy.ps1 -Scope lua -ResetSaves -SkipIncrement, which resets the worlds to the seed saves and keeps every save. "
		+ "Only as a last resort, when the cluster's data itself must be rebuilt, use "
		+ "./tools/clusterio/deploy.ps1 -Scope cluster -ResetData -SkipIncrement: it deletes the cluster's existing data.");
	process.exit(3);
}

console.log(`Running ${tests.length} integration test(s) sequentially (shared cluster — not parallelizable)...`);
const results = [];
let abortReason = "";
for (const t of tests) {
	if (isCI) console.log(`::group::${t.name}`);
	else console.log(`\n${"=".repeat(60)}\n  ${t.name}\n${"=".repeat(60)}`);

	const extra = ARGS[t.name] || [];
	const cmd = t.kind === "ps1"
		? ["pwsh", ["-NoProfile", "-File", t.script, ...extra]]
		: [process.execPath, [t.script, ...extra]];
	const reasonFile = join(tmpdir(), `se-integration-skip-${process.pid}-${t.name}.txt`);
	rmSync(reasonFile, { force: true });
	const startedAt = Date.now();
	const r = spawnSync(cmd[0], cmd[1], {
		stdio: "inherit",
		cwd: repoRoot,
		env: { ...process.env, [SKIP_REASON_ENV]: reasonFile },
	});
	const durationS = ((Date.now() - startedAt) / 1000).toFixed(1);
	if (r.error) console.error(`  spawn error: ${r.error.message}`);

	let status = r.status === 0 ? "pass" : "fail";
	let reason = "";
	if (r.signal) {
		status = "interrupted";
		reason = `terminated by ${r.signal}; its cluster state and cleanup are unverified`;
	} else if (r.status === SKIP_EXIT_CODE) {
		reason = existsSync(reasonFile) ? readFileSync(reasonFile, "utf8").trim() : "";
		if (reason) {
			status = "skip";
		} else {
			reason = `exited ${SKIP_EXIT_CODE} without writing a reason to $${SKIP_REASON_ENV} — `
				+ "an unexplained skip is a failure";
		}
	}
	rmSync(reasonFile, { force: true });

	if (isCI) console.log("::endgroup::");
	results.push({ name: t.name, status, reason, durationS });
	if (status === "interrupted") { abortReason = `${t.name} was ${reason}`; break; }
	if (status === "fail" && failFast) { console.log("  (--fail-fast: stopping)"); break; }
	if (status === "fail") {
		console.log(`\n  ${t.name} failed; re-checking cluster readiness before the next suite...`);
		const after = await runReadinessGate();
		if (!after.ok) {
			abortReason = `cluster readiness failed after ${t.name}: `
				+ after.results.filter(c => !c.ok).map(c => `${c.instance}/${c.checkId}`).join(", ");
			break;
		}
	}
}
const notRun = tests.slice(results.length).map(t => t.name);

const failed = results.filter((r) => r.status === "fail");
const interrupted = results.filter((r) => r.status === "interrupted");
const skippedRuns = results.filter((r) => r.status === "skip");
const passed = results.filter((r) => r.status === "pass");
const skipFailure = ciSkipFailure(skippedRuns.map((s) => s.name));
if (process.env.SX_GALLERY_PROJECT && process.env.SX_GALLERY_SCENARIO === "reference"
	&& tests.length === 1 && passed[0]?.name === "gallery-suite") {
	console.log("Gallery observations complete. Review comparison.json for differences and unknowns. No fidelity verdict.");
	process.exit(0);
}
const LABEL = { pass: "PASS", fail: "FAIL", skip: "SKIP", interrupted: "INTR" };
console.log(`\n${"=".repeat(60)}\n  Integration suite summary\n${"=".repeat(60)}`);
for (const r of results) console.log(`  ${LABEL[r.status]}  ${r.name}  (${r.durationS}s)${r.reason ? `  —  ${r.reason}` : ""}`);
console.log("=".repeat(60));
console.log(`  ${passed.length}/${results.length} passed`
	+ (skippedRuns.length ? `  —  SKIPPED (did not run, did not pass): ${skippedRuns.map((s) => s.name).join(", ")}` : "")
	+ (failed.length ? `  —  FAILED: ${failed.map((f) => f.name).join(", ")}` : "")
	+ (interrupted.length ? `  —  INTERRUPTED: ${interrupted.map((f) => f.name).join(", ")}` : ""));
if (abortReason) console.log(`  ABORTED: ${abortReason}`);
if (notRun.length) console.log(`  NOT RUN (${notRun.length}): ${notRun.join(", ")}`);
if (skipFailure) console.log(`  ${skipFailure}`);
console.log("=".repeat(60));
if (isCI) {
	for (const s of skippedRuns) console.log(`::warning::integration suite SKIPPED — ${s.name}: ${s.reason}`);
	if (skipFailure) console.log(`::error::${skipFailure}`);
}
process.exit(failed.length || interrupted.length || notRun.length || skipFailure ? 1 : 0);
