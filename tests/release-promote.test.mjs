import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {
	assertPublishableBeta,
	highestReleaseBaseVersion,
	latestStableVersion,
	nextBetaVersion,
	nextCanaryVersion,
	nextStableVersion,
	packageName,
	parseStableVersion,
	repackPluginTarball,
	resolveTargetVersion,
} from "../tools/release/promote.mjs";

test("parseStableVersion accepts X.Y.Z and rejects prereleases or garbage", () => {
	assert.equal(parseStableVersion("0.13.0"), "0.13.0");
	assert.equal(parseStableVersion("v0.13.0"), "0.13.0");
	for (const bad of ["0.13.0-beta.1", "latest", "0.13", ""]) {
		assert.throws(() => parseStableVersion(bad));
	}
});

test("nextBetaVersion increments above both npm versions and git tags", () => {
	assert.equal(nextBetaVersion("0.13.0", [], []), "0.13.0-beta.1");
	assert.equal(nextBetaVersion("0.13.0", ["0.13.0-beta.8"], ["v0.13.0-beta.9"]), "0.13.0-beta.10");
});

test("nextStableVersion and resolveTargetVersion compute patch/minor/major from latest stable", () => {
	assert.equal(latestStableVersion(["0.12.4", "0.13.0-beta.1"], ["v0.12.3", "v0.13.0-beta.2"]), "0.12.4");
	assert.equal(nextStableVersion("patch", ["0.12.4", "0.13.0-beta.1"], []), "0.12.5");
	assert.equal(nextStableVersion("minor", ["0.12.4", "0.13.0-beta.1"], []), "0.13.0");
	assert.equal(nextStableVersion("major", ["0.12.4"], ["v0.12.5"]), "1.0.0");
	assert.equal(resolveTargetVersion({bump: "minor", version: ""}, ["0.12.4"], []), "0.13.0");
	assert.equal(resolveTargetVersion({bump: "patch", version: "0.14.0"}, ["0.12.4"], []), "0.14.0");
	assert.equal(nextCanaryVersion(["0.12.4"], [], 15), "0.0.1-canary.15");
	assert.equal(nextCanaryVersion(["0.12.4", "0.0.1-canary.20"], [], 15), "0.0.1-canary.21");
	assert.equal(nextCanaryVersion(["0.9.82", "0.9.83-canary.1903"], [], 15), "0.0.1-canary.1904");
	assert.throws(() => nextStableVersion("none", ["0.12.4"], []));
});

test("resolveTargetVersion refuses targets below the highest non-canary release line", () => {
	assert.equal(highestReleaseBaseVersion(["0.9.82", "0.13.0-beta.8", "0.0.1-canary.1921"], ["v0.13.0-beta.8"]), "0.13.0");
	assert.equal(highestReleaseBaseVersion(["0.9.82", "0.9.83-canary.1903"], ["v0.0.1-canary.1"]), "0.9.82");
	assert.equal(highestReleaseBaseVersion([], []), null);

	const published = ["0.9.82", "0.13.0-beta.8", "0.0.1-canary.1921"];
	assert.throws(() => resolveTargetVersion({bump: "patch"}, published, []), /below existing release line 0\.13\.0.*promote_version=0\.13\.0/);
	assert.throws(() => resolveTargetVersion({bump: "minor"}, published, []), /below existing release line 0\.13\.0.*promote_version=0\.13\.0/);
	assert.throws(() => resolveTargetVersion({bump: "patch", version: "0.12.0"}, published, []), /below existing release line 0\.13\.0/);
	assert.throws(
		() => resolveTargetVersion({bump: "patch", version: "0.12.9"}, ["0.13.0"], []),
		err => /below existing release line 0\.13\.0/.test(err.message)
			&& /version > 0\.13\.0/.test(err.message)
			&& !err.message.includes("promote_version=0.13.0"),
	);
	assert.equal(resolveTargetVersion({bump: "patch", version: "0.13.0"}, published, []), "0.13.0");
	assert.equal(resolveTargetVersion({bump: "major"}, published, []), "1.0.0");

	// Tag-only beta lines enforce the same floor.
	assert.throws(() => resolveTargetVersion({bump: "patch"}, ["0.9.82"], ["v0.13.0-beta.8"]), /below existing release line 0\.13\.0/);
	assert.throws(() => resolveTargetVersion({bump: "minor"}, ["0.9.82"], ["v0.13.0-beta.8"]), /below existing release line 0\.13\.0/);
	assert.equal(resolveTargetVersion({bump: "patch", version: "0.13.0"}, ["0.9.82"], ["v0.13.0-beta.8"]), "0.13.0");

	// Canary-only versions do not raise the release-line floor.
	assert.equal(resolveTargetVersion({bump: "patch"}, ["0.9.82", "0.9.83-canary.1903"], []), "0.9.83");
});

test("assertPublishableBeta refuses stale or superseded betas and accepts the next valid beta", () => {
	assert.deepEqual(assertPublishableBeta("0.13.0-beta.9", ["0.9.82", "0.13.0-beta.8"], []), {base: "0.13.0", version: "0.13.0-beta.9"});
	assert.deepEqual(assertPublishableBeta("v0.13.0-beta.9", ["0.9.82"], ["v0.13.0-beta.8"]), {base: "0.13.0", version: "0.13.0-beta.9"});
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.9.82", "1.0.0-beta.1"], []), /below existing release line 1\.0\.0/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.9.82", "1.0.0"], []), /below existing release line 1\.0\.0/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.9.82"], ["v1.0.0-beta.1"]), /below existing release line 1\.0\.0/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.13.0-beta.9"], []), /already published/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.13.0-beta.10"], []), /already exists/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", [], ["v0.13.0-beta.10"]), /already exists/);
	assert.throws(() => assertPublishableBeta("0.13.0-beta.9", ["0.13.0"], []), /already published/);
	assert.throws(() => assertPublishableBeta("0.13.0", [], []), /Expected a beta semantic version/);
	assert.throws(() => assertPublishableBeta("", [], []), /Expected a beta semantic version/);
});

test("CLI resolve rejects missing or empty arguments before querying npm", () => {
	const script = fileURLToPath(new URL("../tools/release/promote.mjs", import.meta.url));
	for (const args of [["resolve"], ["resolve", ""]]) {
		const run = spawnSync(process.execPath, [script, ...args], {encoding: "utf8"});
		assert.notEqual(run.status, 0);
		assert.match(run.stderr, /Expected a stable semantic version/);
	}
});

test("repackPluginTarball re-stamps package and module version files while preserving built files verbatim", async () => {
	const work = await mkdtemp(join(tmpdir(), "surface-export-promote-test-"));
	try {
		const pkgDir = join(work, "src", "package");
		await mkdir(join(pkgDir, "dist"), {recursive: true});
		await mkdir(join(pkgDir, "module"), {recursive: true});
		await writeFile(join(pkgDir, "package.json"), JSON.stringify({name: packageName, version: "0.13.0-beta.8"}, null, 2));
		await writeFile(join(pkgDir, "module", "module.json"), JSON.stringify({name: "surface_export", version: "0.13.0-beta.8", load: ["control.lua"]}, null, 2));
		await writeFile(join(pkgDir, "module", "version.lua"), 'return "0.13.0-beta.8"\n');
		await writeFile(join(pkgDir, "dist", "index.js"), "export const ok = true;\n");
		const srcTgz = join(work, "source.tgz");
		execFileSync("tar", ["-czf", srcTgz, "-C", join(work, "src"), "package"]);

		const canaryTgz = join(work, "out", "canary.tgz");
		const canary = await repackPluginTarball(srcTgz, "0.0.1-canary.42", canaryTgz);
		assert.deepEqual(canary, {name: packageName, version: "0.0.1-canary.42", tag: "v0.0.1-canary.42"});

		const betaTgz = join(work, "out", "beta.tgz");
		const res = await repackPluginTarball(srcTgz, "0.13.0-beta.9", betaTgz);
		assert.deepEqual(res, {name: packageName, version: "0.13.0-beta.9", tag: "v0.13.0-beta.9"});

		const prodTgz = join(work, "out", "prod.tgz");
		const prod = await repackPluginTarball(betaTgz, "0.13.0", prodTgz);
		assert.deepEqual(prod, {name: packageName, version: "0.13.0", tag: "v0.13.0"});

		for (const [label, tgz, expected] of [["canary", canaryTgz, "0.0.1-canary.42"], ["prod", prodTgz, "0.13.0"]]) {
			const extracted = join(work, `check-${label}`);
			await mkdir(extracted, {recursive: true});
			execFileSync("tar", ["-xzf", tgz, "-C", extracted]);
			const pkg = JSON.parse(await readFile(join(extracted, "package", "package.json"), "utf8"));
			const mod = JSON.parse(await readFile(join(extracted, "package", "module", "module.json"), "utf8"));
			const lua = await readFile(join(extracted, "package", "module", "version.lua"), "utf8");
			assert.equal(pkg.version, expected);
			assert.equal(mod.version, expected);
			assert.equal(lua, `return "${expected}"\n`);
			assert.equal(await readFile(join(extracted, "package", "dist", "index.js"), "utf8"), "export const ok = true;\n");
		}
	} finally {
		await rm(work, {recursive: true, force: true});
	}
});

test("ci.yml enforces two-button promotion with no direct tag-push publish bypass", async () => {
	const ci = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
	assert.doesNotMatch(ci, /^\s+tags:/m);
	assert.doesNotMatch(ci, /^\s+publish:/m);
	assert.doesNotMatch(ci, /refs\/tags\/v/);
	assert.match(ci, /promote_bump:[\s\S]*type:\s+choice[\s\S]*-\s+none[\s\S]*-\s+patch[\s\S]*-\s+minor[\s\S]*-\s+major/);
	assert.match(ci, /publish-canary:[\s\S]*github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'[\s\S]*environment:\s+npm-publish[\s\S]*origin\/main[\s\S]*--tag canary/);
	assert.match(ci, /environment:\s+approve-beta/);
	assert.match(ci, /environment:\s+approve-production/);
	assert.match(ci, /publish-beta:[\s\S]*needs:\s*\[[^\]]*approve-beta[^\]]*\][\s\S]*environment:\s+npm-publish/);
	assert.match(ci, /publish-production:[\s\S]*needs:\s*\[[^\]]*approve-production[^\]]*\][\s\S]*environment:\s+npm-publish/);
	const publishBeta = ci.slice(ci.indexOf("  publish-beta:"), ci.indexOf("  release-beta:"));
	assert.match(publishBeta, /fetch-depth:\s*0/);
	const checkAt = publishBeta.indexOf('promote.mjs check-beta "$BETA_VERSION"');
	const publishAt = publishBeta.indexOf("npm publish ./beta-package/package.tgz");
	assert.ok(checkAt >= 0 && publishAt > checkAt, "publish-beta must re-check the floor before npm publish");
	const plan = ci.slice(ci.indexOf("  plan-promotion:"), ci.indexOf("  approve-beta:"));
	assert.match(plan, /promote\.mjs repack "\$BETA_VERSION"/);
	assert.match(plan, /release-notes\.mjs --tag "\$BETA_TAG" --package "\$TMPDIR\/beta\.tgz" --allow-unreleased/);
	assert.match(plan, /promote\.mjs repack "\$BASE_VERSION"/);
	assert.match(plan, /release-notes\.mjs --tag "\$PROD_TAG" --package "\$TMPDIR\/prod\.tgz" --allow-unreleased/);
	for (const [job, nextJob, tagVar, pkg] of [
		["  release-beta:", "  approve-production:", "$BETA_TAG", "beta-package/package.tgz"],
		["  release-production:", null, "$PROD_TAG", "prod-package/package.tgz"],
	]) {
		const body = nextJob ? ci.slice(ci.indexOf(job), ci.indexOf(nextJob)) : ci.slice(ci.indexOf(job));
		const notesAt = body.indexOf(`release-notes.mjs --tag "${tagVar}" --package ${pkg} --allow-unreleased`);
		const pushAt = body.indexOf(`git push origin "refs/tags/${tagVar}"`);
		assert.ok(notesAt >= 0 && pushAt > notesAt, `${job} must generate release notes before pushing the tag`);
	}
	const promotionJobs = [
		["  approve-beta:", "  publish-beta:", ["plan-promotion"]],
		["  publish-beta:", "  release-beta:", ["package-acceptance", "plan-promotion", "approve-beta"]],
		["  release-beta:", "  approve-production:", ["plan-promotion", "publish-beta"]],
		["  approve-production:", "  publish-production:", ["plan-promotion", "release-beta"]],
		["  publish-production:", "  release-production:", ["package-acceptance", "plan-promotion", "approve-production"]],
		["  release-production:", null, ["plan-promotion", "publish-production"]],
	];
	for (const [job, nextJob, required] of promotionJobs) {
		const body = nextJob ? ci.slice(ci.indexOf(job), ci.indexOf(nextJob)) : ci.slice(ci.indexOf(job));
		assert.match(body, /^\s+if:[\s>-]*(?:\$\{\{\s*)?!cancelled\(\)/m, `${job} must guard against transitive skips with !cancelled()`);
		for (const dep of required) {
			assert.match(body, new RegExp(`needs\\.${dep}\\.result == 'success'`), `${job} must check needs.${dep}.result == 'success'`);
		}
	}
});
