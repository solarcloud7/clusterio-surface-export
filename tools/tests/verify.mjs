#!/usr/bin/env node
// requires: npm run verify on Node 24 and Git. The plugin and Lua suites use pwsh and Docker.
// produces: a plan or checks for the branch and working tree. A failed check stops the run, but the
//           reference comparison runs beside the other Gallery checks and both finish first.
// does not: fetch a base, write to the mounted development plugin's dist, deploy or publish.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { sourceIdentity } from "../shared/verification-evidence.mjs";
import { recordChecks, runLogged } from "../shared/verification-run.mjs";
import { writeHandoff } from "./handoff.mjs";
import { removeOldReadings } from "./old-readings.mjs";
import { comparisonBase, scopeReview } from "./scope-review.mjs";
import { linuxTests, noUnlistedSkips } from "./skipped-tests.mjs";

export const plugin = "docker/seed-data/external_plugins/surface_export";

export function changes(root, base) {
	const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
	const commit = comparisonBase(root, base);
	const names = [
		git("diff", "--name-only", "--no-renames", "-z", commit + "...HEAD"),
		git("diff", "--name-only", "--no-renames", "-z", "HEAD"),
		git("ls-files", "--others", "--exclude-standard", "-z"),
	];
	return [...new Set(names.flatMap(s => s.split("\0")).filter(Boolean))].sort();
}

export function selectChecks(files, all = false) {
	const touches = pattern => files.some(file => pattern.test(file));
	const full = all || touches(/^(\.github\/workflows\/|tools\/tests\/verify\.mjs|package(-lock)?\.json$)/);
	const pause = full || touches(/^plugins\/cluster_pause\//);
	// These tools generate Lua or shell commands that the native Node suite may skip.
	const inLinux = linuxTests();
	const crossRuntime = files.some(file => inLinux.includes(file))
		|| touches(/^tests\/(lab-gallery\/|tools\/.*\.harness\.mjs$)|^tools\/(surface-export|clusterio|shared)\//)
		|| touches(/^tools\/tests\/(run-lua-tests\.ps1|skipped-tests\.mjs)$/);
	const runtime = files.some(file => file.startsWith(plugin + "/") && /\.(ts|lua)$/.test(file));
	const lua = full || pause || crossRuntime || runtime || touches(/\.lua$|^tests\/(lua|mods)\/|^tools\/clusterio\/lua-tests\.Dockerfile$/);
	const galleryTools = touches(/^tools\/(tests\/testkit\/(property-evidence|coverage(-text)?)|shared\/verification-(run|evidence))\.mjs$/) ||
		touches(/^tools\/(tests\/measure-rig[.]|shared\/(cluster-transport|cluster-instances|seeded-instances)\.|surface-export\/pack-gateway-mod\.)|^\.env\.example$/);
	const integration = full || galleryTools || touches(/^(tests\/(lab-gallery|integration)\/|tools\/tests\/(disposable-gallery|ci-gallery|cluster-readiness)|docker\/seed-data\/)/);
	const surface = full || integration || lua || files.some(file => file.startsWith(plugin + "/"));
	return [
		"repository",
		...(surface || touches(/^tools\//) ? ["lint"] : []),
		...(surface ? ["plugin", "web"] : []),
		...(pause ? ["pause"] : []),
		...(lua ? ["lua"] : []),
		// Callers can disable rejection even if the property mapping is unchanged.
		...(integration ? galleryChecks : []),
	];
}

// Each of these has its own servers, so they run side by side. A failed control fails the whole run, so a refusal
// in the negative case never counts without it.
export const galleryChecks = ["gallery", "negative", "reference"];
const lanes = [["lua"], ...galleryChecks.map(name => [name])];

export async function referencePair(dir, dist = join(dir, "surface_export/dist")) {
	const fixture = JSON.parse(readFileSync(join(REPO_ROOT, "tests/lab-gallery/reference-save.json")));
	const root = join(dir, "reference");
	mkdirSync(root);
	const collision = join(root, "collision");
	mkdirSync(collision);
	const { gallery } = await import("./disposable-gallery.mjs");
	// Both remove their own servers before a failure ends the run.
	const runs = await Promise.allSettled([gallery(collision, false, dist, fixture),
		gallery(root, false, dist, { ...fixture, distinctResidentTags: true })]);
	const failures = runs.filter(r => r.status === "rejected").map(r => r.reason);
	for (const error of failures.slice(1)) console.error("Also failed:", error.message);
	if (failures.length) throw failures[0];
}

function checks(dir) {
	const run = (group, command, args) => runLogged(join(dir, group + ".log"), command, args);
	const build = (group, target, name = "surface_export") => run(group, "pwsh", ["-NoProfile", "-File",
		"tools/clusterio/build-plugin.ps1", "-Target", target, "-Plugin", name, "-OutputDirectory", join(dir, name, "dist")]);
	return {
		repository: () => run("repository", process.execPath, ["--test", ...noUnlistedSkips, "tests/**/*.test.mjs"]),
		lint: () => build("lint", "lint"),
		plugin: () => build("plugin", "test"),
		web: () => build("web", "web"),
		pause: async () => {
			await build("pause", "lint", "cluster_pause");
			await build("pause", "test", "cluster_pause");
		},
		gallery: async () => (await import("./disposable-gallery.mjs")).gallery(dir),
		negative: async () => (await import("./disposable-gallery.mjs")).gallery(dir, true),
		reference: () => referencePair(dir),
		lua: () => run("lua", "pwsh", ["-NoProfile", "-File", "tools/tests/run-lua-tests.ps1",
			"-PluginDist", join(dir, "surface_export/dist")]),
	};
}

export async function executePlan(dir, source, plan, tasks, lanes) {
	let completed = false;
	try {
		const full = selectChecks([], true).every(name => plan.includes(name));
		await recordChecks(dir, plan, tasks, source, undefined, full, lanes);
		completed = true;
	} finally {
		if (plan.includes("gallery") || plan.includes("reference")) {
			try {
				const { coverageOffline } = await import("./testkit/coverage.mjs");
				const { renderChecklist } = await import("./testkit/coverage-text.mjs");
				writeFileSync(join(dir, "support.md"), renderChecklist(coverageOffline({ runDirectory: dir })));
				if (completed && plan.includes("reference")) {
					// Only publish a completed comparison from an unchanged checkout.
					const tmp = join(dir, "history.tmp");
					copyFileSync(join(dir, "reference/observations.json"), tmp);
					renameSync(tmp, join(dir, "../gallery-history.json"));
				}
			} catch (error) {
				try {
					const file = join(dir, "verification.json");
					const run = JSON.parse(readFileSync(file));
					if (completed) run.status = "failed";
					run.checks.push({ name: "support report", status: "failed" });
					writeFileSync(file, JSON.stringify(run, null, 2) + "\n");
				} catch (recordError) { console.error("Could not record report failure", recordError.message); }
				if (completed) throw error;
				console.error("Could not write support report:", error.message);
			}
		}
	}
}

// Old readings that stay cost only space, so a problem here never changes the result of the checks.
export function tidy(artifacts, remove = removeOldReadings) {
	try {
		const { runs, bytes } = remove(artifacts);
		if (runs.length) console.log("Removed the raw readings of " + runs.length + " older runs, " + (bytes / 1e9).toFixed(1) + " GB. Their reports and logs stay.");
	} catch (error) { console.error("Could not remove old readings:", error.message); }
}

export async function withHandoff(verify, refresh) {
	let verified = false;
	try {
		await verify();
		verified = true;
	} finally {
		try { await refresh(); }
		catch (error) {
			if (verified) throw error;
			console.error("Also failed to refresh the handoff:", error.message);
		}
	}
}

async function main() {
	const { values } = parseArgs({ options: {
		reference: { type: "boolean" },
		negative: { type: "boolean" }, gallery: { type: "boolean" }, all: { type: "boolean" }, plan: { type: "boolean" }, base: { type: "string" },
		quick: { type: "boolean" },
	} });
	if (values.reference && (!values.gallery || values.negative)) throw new Error("Use npm run gallery -- --reference");
	if (values.negative && !values.gallery) throw new Error("Use npm run gallery -- --negative");
	if (values.all && values.base) throw new Error("Choose --all or --base <ref>");
	if (values.gallery && (values.base || values.all || values.quick)) throw new Error("Use --gallery alone");
	const source = values.plan ? null : sourceIdentity(REPO_ROOT);
	const review = scopeReview(REPO_ROOT, values.base);
	if (values.base && review.unavailable) throw new Error(review.unavailable + " Check --base or use --all.");
	const full = values.all || !!review.unavailable;
	const files = full || values.gallery ? [] : changes(REPO_ROOT, values.base);
	const needed = values.gallery ? ["plugin", "web", values.reference ? "reference" : "gallery"] : selectChecks(files, full);
	if (values.negative) needed.push("negative");
	const later = values.quick ? needed.filter(name => galleryChecks.includes(name)) : [];
	const plan = needed.filter(name => !later.includes(name));
	if (values.plan) return console.log(JSON.stringify({ files, plan, review }, null, 2));
	mkdirSync(join(REPO_ROOT, "ci-artifacts"), { recursive: true });
	const dir = mkdtempSync(join(REPO_ROOT, "ci-artifacts/verify-"));
	writeFileSync(join(dir, "scope.json"), JSON.stringify(review, null, 2) + "\n");
	if (review.unavailable || review.owner) console.warn(review.unavailable || "Owner review required. See scope.json");
	const tasks = checks(dir);
	console.log("Selected checks:", plan.join(", "));
	if (later.length) console.log("Left to CI:", later.join(", "));
	console.log("Verification evidence:", dir);
	try { await withHandoff(() => executePlan(dir, source, plan, tasks, lanes), () => writeHandoff({ offline: true, review, dir })); }
	finally { if (plan.includes("reference")) tidy(join(REPO_ROOT, "ci-artifacts")); }
	console.log("Completed:", plan.join(", "));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { await main(); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}
