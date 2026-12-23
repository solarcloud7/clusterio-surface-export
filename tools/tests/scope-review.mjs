// requires: a Git checkout, base history and the proposed decision data
// produces: a comparison of owner goals and test requirements plus review status
// does not: execute code from another revision, grant approval or perform a merge
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { validateTriageEntries } from "./testkit/decisions.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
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

function compareRequirements(root, base, changed) {
	const file = "tests/lab-gallery/requirements.json";
	const prior = git(root, "ls-tree", "--name-only", base, "--", file);

	const initial = prior ? base : git(root, "log", "--reverse", "--format=%H", base + "..HEAD", "--", file).split("\n")[0];
	const old = initial ? JSON.parse(git(root, "show", initial + ":" + file)) : null;
	if (!old && !existsSync(join(root, file))) return;
	const current = JSON.parse(readFileSync(join(root, file), "utf8"));
	if (old && !isDeepStrictEqual(old.checkpoints, current.checkpoints)) {
		changed.push({ key: "checkpoints", kind: "sequence", before: old.checkpoints, after: current.checkpoints, owner: true });
	}
	if (!isDeepStrictEqual(old?.sourceChest, current.sourceChest)) {
		changed.push({ key: "sourceChest", kind: "contract", before: old?.sourceChest ?? null,
			after: current.sourceChest ?? null, owner: old?.sourceChest !== undefined });
	}
	const asMap = list => new Map(list.map(c => [c.property + "@" + c.fixture, c]));
	const before = asMap(old?.properties ?? []);
	const after = asMap(current.properties);
	if (after.size !== current.properties.length) throw new Error("Duplicate case");
	for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		if (isDeepStrictEqual(before.get(key), after.get(key))) continue;
		changed.push({ key, kind: "contract", before: before.get(key) ?? null, after: after.get(key) ?? null, owner: before.has(key) });
	}
}

const waivers = ["runnerExcluded", "destinationGap", "auditAggregateOnly"];

function fixtureRules(f) {
	const lc = f.lifecycle ?? {};
	const verify = lc.verify ?? [], excluded = f.pasteExclude ?? [];
	if (!Array.isArray(verify) || !Array.isArray(excluded) || !excluded.every(k => typeof k === "string")) {
		throw new Error("Invalid fixture assertions or paste exclusions");
	}
	const rules = {
		// Order matters for first-match lookups, setup operations and actions.
		target: { padKind: f.padKind, platformName: f.platformName, surfaceName: f.surfaceName,
			origin: f.origin, anchors: f.anchors ?? [], saveRole: f.saveRole },
		operation: { act: lc.act ?? "copy-paste", expect: lc.expect ?? "success",
			setup: lc.setup ?? [], mutable: lc.mutable ?? [] },
		fingerprint: f.fingerprint ?? {},
		verify: verify.filter(c => c.check !== "fingerprint"),
		fingerprintDisabled: verify.some(c => c.check === "fingerprint" && c.enabled === false),
		pasteExclude: [...new Set(excluded)].sort(),
	};
	for (const key of waivers) {
		const value = f[key];
		if (value === undefined || value === false) continue;
		if (value !== true && !(typeof value === "string" && value.trim())) throw new Error("Invalid fixture waiver");
		rules[key] = value;
	}
	return rules;
}

function needsFixtureReview(prior, next) {
	if (!next || next.pasteExclude.some(field => !prior?.pasteExclude.includes(field)) ||
		[...waivers, "fingerprintDisabled"].some(key => next[key] && !prior?.[key])) return true;
	if (!prior) return false;
	return !isDeepStrictEqual(prior.target, next.target) || !isDeepStrictEqual(prior.operation, next.operation) ||
		Object.entries(prior.fingerprint).some(([key, value]) => !isDeepStrictEqual(next.fingerprint[key], value)) ||
		prior.verify.some(check => !next.verify.some(candidate => isDeepStrictEqual(candidate, check)));
}

function compareFixtures(root, base, changed) {
	const file = "tests/lab-gallery/manifest.json";
	const tracked = git(root, "ls-tree", "--name-only", base, "--", file);
	if (!tracked && !existsSync(join(root, file))) return;
	const fixtures = text => {
		const rows = new Map();
		for (const f of JSON.parse(text).fixtures) {
			if (!f.id || rows.has(f.id)) throw new Error("Missing or duplicate fixture id");
			rows.set(f.id, fixtureRules(f));
		}
		return rows;
	};
	const before = tracked ? fixtures(git(root, "show", base + ":" + file)) : new Map();
	const after = fixtures(readFileSync(join(root, file), "utf8"));
	for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const prior = before.get(key), next = after.get(key);
		if (isDeepStrictEqual(prior, next)) continue;
		const owner = needsFixtureReview(prior, next);
		changed.push({ key, kind: "fixture", before: prior ?? null, after: next ?? null, owner });
	}
}

export function scopeReview(root, ref) {
	try {
		const base = comparisonBase(root, ref);
		const previous = decisions(git(root, "show", base + ":" + ledger));
		const current = decisions(readFileSync(join(root, ledger), "utf8"));
		// Preserve recovered goals even while the recovery itself is still on the feature branch.
		const first = git(root, "log", "--reverse", "--format=%H", base + "..HEAD", "--", ledger).split("\n")[0];
		const recovered = first ? decisions(git(root, "show", first + ":" + ledger)) : new Map();
		const changed = [];
		for (const key of [...new Set([...previous.keys(), ...current.keys(), ...recovered.keys()])].sort()) {
			const restored = !previous.has(key) && recovered.has(key);
			const before = previous.get(key) ?? recovered.get(key) ?? null;
			const after = current.get(key) ?? null;
			if (!restored && isDeepStrictEqual(before, after)) continue;
			const kind = restored && isDeepStrictEqual(before, after) ? "restored" : !before ? "new decision" : !after ? "removed" :
				before.disposition !== after.disposition ? "disposition" :
					before.residentDrift !== after.residentDrift ? "resident drift" :
					!isDeepStrictEqual(before.original, after.original) ? "history" : "rationale";
			// Anything but "track" closes a row without preserving it. That is the owner's call, new or changed.
			const owner = !before ? after.disposition !== "track" :
				!after || (kind === "disposition" && after.disposition !== "track")
				|| (after.residentDrift === true && !before.residentDrift)
				|| (!!before.original && !isDeepStrictEqual(before.original, after.original));
			changed.push({ key, kind, before: kind === "restored" ? null : before, after, owner,
				...(restored ? { recoveredAt: first } : {}) });
		}
		compareRequirements(root, base, changed);
		compareFixtures(root, base, changed);
		const paths = [...new Set([git(root, "diff", "--name-only", "--no-renames", "-z", base),
			git(root, "ls-files", "--others", "--exclude-standard", "-z")].flatMap(s => s.split("\0")))].sort();
		const api = paths.filter(p => /factorio-api(-floor)?-index\.json$/.test(p));
		const inspect = paths.filter(p => /^tests\/(lab-gallery\/|integration\/gallery-suite\/)|^tools\/tests\/testkit\/(coverage(-text)?|property-evidence)\.mjs$/.test(p));
		const safeguards = paths.filter(p => [".github/workflows/scope.yml", "tools/tests/scope-review.mjs",
			"tools/tests/testkit/decisions.mjs"].includes(p));
		return { base, head: git(root, "rev-parse", "HEAD"), changed, api, inspect, safeguards,
			owner: safeguards.length > 0 || changed.some(c => c.owner) };
	} catch (error) {
		return { unavailable: "Check the Git base and decision data. Unable to compare scope (" + error.name + ")." };
	}
}

export function reviewText(review) {
	if (review.unavailable) return review.unavailable;
	return [`Scope from ${review.base} to ${review.head} plus local edits`,
		...review.changed.map(c => `${c.owner ? "OWNER " : ""}${c.key} (${c.kind}) ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`),
		...review.safeguards.map(p => "OWNER review safeguard change in " + p),
		...review.api.map(p => "Check API drift in " + p), ...review.inspect.map(p => "Inspect behavior in " + p),
		review.owner ? "Owner review required for changes to scope or its safeguards." : "No structured reductions detected. Review behavior changes separately.",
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
