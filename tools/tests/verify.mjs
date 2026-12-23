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
import { comparisonBase, scopeReview } from "./scope-review.mjs";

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
	const crossRuntime = touches(/^tests\/tools\/(lineage-seams|lineage-carry|probe-transfer|check-cluster-drift|transaction-log-tools)\./)
		|| touches(/^tests\/lab-gallery\/|^tools\/surface-export\//)
		|| touches(/^tools\/(tests\/run-lua-tests\.ps1|shared\/cluster-utils\.ps1|clusterio\/check-cluster-drift\.mjs)$/);
	const runtime = files.some(file => file.startsWith(plugin + "/") && /\.(ts|lua)$/.test(file));
	const lua = full || pause || crossRuntime || runtime || touches(/\.lua$|^tests\/(lua|mods)\/|^tools\/clusterio\/lua-tests\.Dockerfile$/);
	const galleryTools = touches(/^tools\/(tests\/testkit\/(property-evidence|coverage)|shared\/verification-(run|evidence))\.mjs$/) ||
		touches(/^tools\/(tests\/measure-rig[.]|shared\/(cluster-transport|cluster-instances|seeded-instances)\.|surface-export\/pack-gateway-mod\.)|^\.env\.example$/);
	const integration = full || galleryTools || touches(/^(tests\/(lab-gallery|integration)\/|tools\/tests\/(disposable-gallery|ci-gallery|cluster-readiness|run-integration-tests)|docker\/seed-data\/)/);
	const surface = full || integration || lua || files.some(file => file.startsWith(plugin + "/"));
	const root = full || !files.length || files.some(file => !file.endsWith(".md"));
	return [
		"integrity",
		...(root ? ["repository"] : []),
		...(surface || touches(/^tools\//) ? ["lint"] : []),
		...(surface ? ["plugin", "web"] : []),
		...(pause ? ["pause"] : []),
		...(lua ? ["lua"] : []),
		// Callers can disable rejection even if the property mapping is unchanged.
		...(integration ? galleryChecks : []),
	];
}

// The reference pair has its own servers, so it can run beside the other two.
const galleryLanes = [["gallery", "negative"], ["reference"]];
export const galleryChecks = galleryLanes.flat();

export async function referencePair(dir, dist = join(dir, "surface_export/dist")) {
	const fixture = JSON.parse(readFileSync(join(REPO_ROOT, "tests/lab-gallery/reference-save.json")));
	const root = join(dir, "reference");
	mkdirSync(root);
	const collision = join(root, "collision");
	mkdirSync(collision);
	const { gallery } = await import("./disposable-gallery.mjs");
	await gallery(collision, false, dist, fixture);
	await gallery(root, false, dist, { ...fixture, distinctResidentTags: true });
}

function checks(dir) {
	const run = (group, command, args) => runLogged(join(dir, group + ".log"), command, args);
	const build = (group, target, name = "surface_export") => run(group, "pwsh", ["-NoProfile", "-File",
		"tools/clusterio/build-plugin.ps1", "-Target", target, "-Plugin", name, "-OutputDirectory", join(dir, name, "dist")]);
	return {
		integrity: () => run("integrity", process.execPath, ["tools/tests/testkit/cli.mjs", "check"]),
		repository: () => run("repository", process.execPath, ["--test", "tests/**/*.test.mjs"]),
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
				const { coverageOffline, renderChecklist } = await import("./testkit/coverage.mjs");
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
	} });
	if (values.reference && (!values.gallery || values.negative)) throw new Error("Use npm run gallery -- --reference");
	if (values.negative && !values.gallery) throw new Error("Use npm run gallery -- --negative");
	if (values.all && values.base) throw new Error("Choose --all or --base <ref>");
	if (values.gallery && (values.base || values.all)) throw new Error("Use --gallery alone");
	const source = values.plan ? null : sourceIdentity(REPO_ROOT);
	const review = scopeReview(REPO_ROOT, values.base);
	if (values.base && review.unavailable) throw new Error(review.unavailable + " Check --base or use --all.");
	const full = values.all || !!review.unavailable;
	const files = full || values.gallery ? [] : changes(REPO_ROOT, values.base);
	const plan = values.gallery ? ["plugin", "web", values.reference ? "reference" : "gallery"] : selectChecks(files, full);
	if (values.negative) plan.push("negative");
	if (values.plan) return console.log(JSON.stringify({ files, plan, review }, null, 2));
	mkdirSync(join(REPO_ROOT, "ci-artifacts"), { recursive: true });
	const dir = mkdtempSync(join(REPO_ROOT, "ci-artifacts/verify-"));
	writeFileSync(join(dir, "scope.json"), JSON.stringify(review, null, 2) + "\n");
	if (review.unavailable || review.owner) console.warn(review.unavailable || "Owner review required. See scope.json");
	const tasks = checks(dir);
	console.log("Selected checks:", plan.join(", "));
	console.log("Verification evidence:", dir);
	await withHandoff(() => executePlan(dir, source, plan, tasks, galleryLanes), () => writeHandoff({ offline: true, review, dir }));
	console.log("Completed:", plan.join(", "));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { await main(); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}
