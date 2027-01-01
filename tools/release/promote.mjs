// requires: Node 24, tar, git (for resolve/check-beta), network access to registry.npmjs.org (for resolve/check-beta)
// produces: GITHUB_OUTPUT beta/prod version metadata (resolve), live floor check (check-beta), or version-stamped package.tgz (repack)
// does not: publish to npm, push git tags, modify the working tree, or rebuild plugin artifacts
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

export const packageName = "@solarcloud7/plugin-surface-export";
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const releaseVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(alpha|beta|canary|rc)\.(?:0|[1-9]\d*))?$/;
const nonCanaryRelease = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))?$/;
const betaRelease = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-beta\.([1-9]\d*)$/;
const bumpKinds = new Set(["patch", "minor", "major"]);

export function parseStableVersion(raw) {
	const version = String(raw ?? "").trim().replace(/^v/, "");
	assert.ok(stableVersion.test(version), `Expected a stable semantic version like 0.13.0, got ${JSON.stringify(raw)}`);
	return version;
}

function compareStable(a, b) {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
	return 0;
}

export function latestStableVersion(publishedVersions = [], existingTags = [], fallbackVersion = "0.0.0") {
	const stables = [];
	for (const raw of [...publishedVersions, ...existingTags.map(t => t.replace(/^v/, ""))]) {
		if (stableVersion.test(raw)) stables.push(raw);
	}
	if (!stables.length) return parseStableVersion(fallbackVersion);
	stables.sort(compareStable);
	return stables.at(-1);
}

export function nextStableVersion(bump, publishedVersions = [], existingTags = [], fallbackVersion = "0.0.0") {
	assert.ok(bumpKinds.has(bump), `Expected bump kind patch, minor or major, got ${JSON.stringify(bump)}`);
	const [major, minor, patch] = latestStableVersion(publishedVersions, existingTags, fallbackVersion).split(".").map(Number);
	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

export function highestReleaseBaseVersion(publishedVersions = [], existingTags = []) {
	const bases = [];
	for (const raw of [...publishedVersions, ...existingTags.map(t => t.replace(/^v/, ""))]) {
		const match = nonCanaryRelease.exec(raw);
		if (match) bases.push(match[1]);
	}
	if (!bases.length) return null;
	bases.sort(compareStable);
	return bases.at(-1);
}

export function resolveTargetVersion(
	{bump = "patch", version = ""} = {},
	publishedVersions = [],
	existingTags = [],
	fallbackVersion = "0.0.0",
) {
	const override = String(version ?? "").trim();
	const target = override
		? parseStableVersion(override)
		: nextStableVersion(bump, publishedVersions, existingTags, fallbackVersion);
	const floor = highestReleaseBaseVersion(publishedVersions, existingTags);
	if (floor && compareStable(target, floor) < 0) {
		const hint = publishedVersions.includes(floor)
			? `pass an explicit version > ${floor}`
			: `pass an explicit version >= ${floor} (e.g. promote_version=${floor})`;
		assert.fail(`Resolved target version ${target} is below existing release line ${floor}; ${hint}`);
	}
	return target;
}

function maxBetaNumber(baseVersion, publishedVersions = [], existingTags = []) {
	const prefix = `${baseVersion}-beta.`;
	let max = 0;
	for (const entry of [...publishedVersions, ...existingTags.map(t => t.replace(/^v/, ""))]) {
		if (!entry.startsWith(prefix)) continue;
		const rest = entry.slice(prefix.length);
		if (/^[1-9]\d*$/.test(rest)) max = Math.max(max, Number(rest));
	}
	return max;
}

export function nextBetaVersion(baseVersion, publishedVersions = [], existingTags = []) {
	const base = parseStableVersion(baseVersion);
	return `${base}-beta.${maxBetaNumber(base, publishedVersions, existingTags) + 1}`;
}

export function assertPublishableBeta(betaVersion, publishedVersions = [], existingTags = []) {
	const version = String(betaVersion ?? "").trim().replace(/^v/, "");
	const match = betaRelease.exec(version);
	assert.ok(match, `Expected a beta semantic version like 0.13.0-beta.9, got ${JSON.stringify(betaVersion)}`);
	const base = match[1];
	const betaNum = Number(match[2]);
	assert.ok(!publishedVersions.includes(version), `${packageName}@${version} is already published on npm`);
	assert.ok(!publishedVersions.includes(base), `${packageName}@${base} is already published on npm; refusing to publish ${version}`);
	const floor = highestReleaseBaseVersion(publishedVersions, existingTags);
	assert.ok(
		!floor || compareStable(base, floor) >= 0,
		`Refusing to publish ${version} below existing release line ${floor}`,
	);
	const maxBeta = maxBetaNumber(base, publishedVersions, existingTags);
	assert.ok(
		betaNum > maxBeta,
		`Refusing to publish ${version}; ${base}-beta.${maxBeta} already exists`,
	);
	return {base, version};
}

const canaryPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-canary\.([1-9]\d*)$/;

// Canary uses 0.0.1-canary.<N> so it never satisfies ^<nextPatch>-beta.1 (in SemVer
// "beta" < "canary" alphabetically) and stays above any legacy 0.0.0-stage release.
export function nextCanaryVersion(publishedVersions = [], existingTags = [], runNumber = 1) {
	let max = 0;
	for (const entry of publishedVersions) {
		const match = canaryPattern.exec(entry);
		if (match) max = Math.max(max, Number(match[1]));
	}
	const run = Number.isInteger(Number(runNumber)) && Number(runNumber) > 0 ? Number(runNumber) : 1;
	return `0.0.1-canary.${Math.max(max + 1, run)}`;
}

// Re-stamp package/package.json, package/module/module.json and package/module/version.lua inside an
// already-built package.tgz so promoted channels keep the exact same built dist/ and Lua runtime files.
export async function repackPluginTarball(sourceTarball, targetVersion, outTarball) {
	const version = String(targetVersion ?? "").trim().replace(/^v/, "");
	assert.ok(releaseVersion.test(version), `Unsupported release version: ${JSON.stringify(targetVersion)}`);
	const work = await mkdtemp(join(tmpdir(), "surface-export-repack-"));
	try {
		execFileSync("tar", ["-xzf", sourceTarball, "-C", work]);
		const pkgPath = join(work, "package", "package.json");
		const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
		assert.equal(pkg.name, packageName, `Unexpected package name: ${pkg.name}`);
		pkg.version = version;
		await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

		const modPath = join(work, "package", "module", "module.json");
		const mod = JSON.parse(await readFile(modPath, "utf8"));
		assert.equal(mod.name, "surface_export", `Unexpected module name: ${mod.name}`);
		mod.version = version;
		await writeFile(modPath, JSON.stringify(mod, null, 2) + "\n");

		const versionLuaPath = join(work, "package", "module", "version.lua");
		await readFile(versionLuaPath, "utf8");
		await writeFile(versionLuaPath, `return "${version}"\n`);

		const repacked = join(work, "package.tgz");
		execFileSync("tar", ["-czf", repacked, "-C", work, "package"]);
		await mkdir(join(outTarball, ".."), {recursive: true});
		await copyFile(repacked, outTarball);
		return {name: pkg.name, version, tag: `v${version}`};
	} finally {
		await rm(work, {recursive: true, force: true});
	}
}

async function fetchNpmVersions() {
	const response = await fetch("https://registry.npmjs.org/" + packageName.replace("/", "%2f"), {
		redirect: "error", signal: AbortSignal.timeout(15_000), headers: {"Cache-Control": "no-cache"},
	});
	if (response.status === 404) return [];
	assert.ok(response.ok, `${packageName} returned HTTP ${response.status}`);
	const data = await response.json();
	return Object.keys(data.versions ?? {});
}

function listGitTags() {
	return execFileSync("git", ["tag", "--list"], {encoding: "utf8"})
		.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	if (command === "resolve") {
		const [arg0, arg1] = args;
		const explicitBase = bumpKinds.has(arg0) ? null : parseStableVersion(arg0);
		const npmVersions = await fetchNpmVersions();
		const gitTags = listGitTags();
		const base = explicitBase === null
			? resolveTargetVersion({bump: arg0, version: arg1 ?? ""}, npmVersions, gitTags)
			: resolveTargetVersion({version: explicitBase}, npmVersions, gitTags);
		assert.ok(!npmVersions.includes(base), `${packageName}@${base} is already published on npm`);
		const betaVersion = nextBetaVersion(base, npmVersions, gitTags);
		const outputs = [
			`base_version=${base}`,
			`beta_version=${betaVersion}`,
			`beta_tag=v${betaVersion}`,
			`prod_tag=v${base}`,
		];
		if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, outputs.join("\n") + "\n");
		console.log(outputs.join("\n"));
	} else if (command === "check-beta") {
		const npmVersions = await fetchNpmVersions();
		const gitTags = listGitTags();
		const result = assertPublishableBeta(args[0], npmVersions, gitTags);
		console.log(`Verified ${packageName}@${result.version} against live npm and git tags`);
	} else if (command === "canary") {
		const npmVersions = await fetchNpmVersions();
		const gitTags = listGitTags();
		const canaryVersion = nextCanaryVersion(npmVersions, gitTags, args[0] ?? process.env.GITHUB_RUN_NUMBER ?? 1);
		const outputs = [
			`canary_version=${canaryVersion}`,
			`canary_tag=v${canaryVersion}`,
		];
		if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, outputs.join("\n") + "\n");
		console.log(outputs.join("\n"));
	} else if (command === "repack") {
		const [targetVersion, sourceTarball, outTarball] = args;
		assert.ok(targetVersion && sourceTarball && outTarball,
			"Usage: node tools/release/promote.mjs repack <X.Y.Z[-beta.N]> <sourceTarball> <outTarball>");
		const result = await repackPluginTarball(sourceTarball, targetVersion, outTarball);
		console.log(`Repacked ${result.name}@${result.version} (${result.tag})`);
	} else {
		throw new Error("Usage: node tools/release/promote.mjs <resolve|check-beta|canary|repack> ...");
	}
}
