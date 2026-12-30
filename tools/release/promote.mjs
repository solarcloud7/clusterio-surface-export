// requires: Node 24, tar, git (for resolve), network access to registry.npmjs.org (for resolve)
// produces: GITHUB_OUTPUT beta/prod version metadata (resolve) or version-stamped package.tgz (repack)
// does not: publish to npm, push git tags, modify the working tree, or rebuild plugin artifacts
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

export const packageName = "@solarcloud7/plugin-surface-export";
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const releaseVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(alpha|beta|rc)\.(?:0|[1-9]\d*))?$/;

export function parseStableVersion(raw) {
	const version = String(raw ?? "").trim().replace(/^v/, "");
	assert.ok(stableVersion.test(version), `Expected a stable semantic version like 0.13.0, got ${JSON.stringify(raw)}`);
	return version;
}

export function nextBetaVersion(baseVersion, publishedVersions = [], existingTags = []) {
	const base = parseStableVersion(baseVersion);
	const prefix = `${base}-beta.`;
	let max = 0;
	for (const entry of [...publishedVersions, ...existingTags.map(t => t.replace(/^v/, ""))]) {
		if (!entry.startsWith(prefix)) continue;
		const rest = entry.slice(prefix.length);
		if (/^[1-9]\d*$/.test(rest)) max = Math.max(max, Number(rest));
	}
	return `${base}-beta.${max + 1}`;
}

// Re-stamp ONLY package/package.json's "version" inside an already-verified package.tgz
// so production ships the exact same built files that soaked in beta.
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
		const base = parseStableVersion(args[0]);
		const npmVersions = await fetchNpmVersions();
		assert.ok(!npmVersions.includes(base), `${packageName}@${base} is already published on npm`);
		const betaVersion = nextBetaVersion(base, npmVersions, listGitTags());
		const outputs = [
			`base_version=${base}`,
			`beta_version=${betaVersion}`,
			`beta_tag=v${betaVersion}`,
			`prod_tag=v${base}`,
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
		throw new Error("Usage: node tools/release/promote.mjs <resolve|repack> ...");
	}
}
