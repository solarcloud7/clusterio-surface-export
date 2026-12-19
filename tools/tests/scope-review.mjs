// Compare the proposed checkout to data at the merge base. Never load executable code from a ref.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { REPO_ROOT } from "../shared/seeded-instances.mjs";
import { validateTriageEntries } from "./testkit/coverage.mjs";

const ledger = "tools/tests/testkit/coverage-triage.json";
function git(root, ...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

export function comparisonBase(root, ref) {
	const target = ref || (git(root, "branch", "--list", "-r", "origin/main") ? "origin/main" : "main");
	const commit = git(root, "rev-parse", "--verify", "--end-of-options", target + "^{commit}");
	return git(root, "merge-base", commit, "HEAD");
}

function decisions(data) {
	const { entries } = JSON.parse(data);
	if (!Array.isArray(entries) || validateTriageEntries(entries).length) throw new Error("Invalid decisions");
	return new Map(entries.map(({ class: cls, attribute, ...decision }) => [cls + "." + attribute, decision]));
}

export function scopeReview(root, ref) {
	try {
		const base = comparisonBase(root, ref);
		const previous = decisions(git(root, "show", base + ":" + ledger));
		const current = decisions(readFileSync(join(root, ledger), "utf8"));
		const changed = [];
		for (const key of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
			const before = previous.get(key) ?? null;
			const after = current.get(key) ?? null;
			if (isDeepStrictEqual(before, after)) continue;
			const kind = !before ? "new decision" : !after ? "removed" :
				before.disposition !== after.disposition ? "disposition" :
					!isDeepStrictEqual(before.original, after.original) ? "history" : "rationale";
			const owner = !!before && (!after || (kind === "disposition" && after.disposition !== "track")
				|| (!!before.original && !isDeepStrictEqual(before.original, after.original)));
			changed.push({ key, kind, before, after, owner });
		}
		const paths = [...new Set([git(root, "diff", "--name-only", "--no-renames", "-z", base),
			git(root, "ls-files", "--others", "--exclude-standard", "-z")].flatMap(s => s.split("\0")))].sort();
		const api = paths.filter(p => /factorio-api(-floor)?-index\.json$/.test(p));
		const inspect = paths.filter(p => /^tests\/(lab-gallery\/|integration\/gallery-suite\/)|^tools\/tests\/testkit\/(coverage|property-evidence)\.mjs$/.test(p));
		return { base, head: git(root, "rev-parse", "HEAD"), changed, api, inspect, owner: changed.some(c => c.owner) };
	} catch {
		return { unavailable: "Check the Git base and decision data. Unable to compare scope." };
	}
}

export function reviewText(review) {
	if (review.unavailable) return review.unavailable;
	return [`Scope from ${review.base} to ${review.head} plus local edits`,
		...review.changed.map(c => `${c.owner ? "OWNER " : ""}${c.key} (${c.kind}) ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`),
		...review.api.map(p => "Check API drift in " + p), ...review.inspect.map(p => "Inspect behavior in " + p),
		review.owner ? "Owner review required for possible reductions." : "No structured reductions detected. Review behavior changes separately.",
	].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const review = scopeReview(REPO_ROOT, process.argv[2]);
	const text = reviewText(review);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, "## Scope review\n\n" + text.split("\n").map(s => "    " + s).join("\n") + "\n");
	} else console.log(text);
	if (review.unavailable) process.exitCode = 1;
	else if (review.owner) process.exitCode = 2;
}
