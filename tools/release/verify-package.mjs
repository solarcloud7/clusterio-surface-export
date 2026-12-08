// requires: one workflow run's package tarball and npm's pack listing for it, from the same immutable artifact
// produces: a verdict that the tarball's bytes, name, version and channel match the listing and the checkout, with the npm dist-tag as a step output
// does not: install or run the package, publish, or certify a tarball that was rebuilt or repacked
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

import versionFormat from "../../docker/seed-data/external_plugins/surface_export/scripts/release-version.cjs";
export const releaseChannel = versionFormat.releaseChannel;

// The listing and tarball come from one immutable artifact in this workflow run.
export function verifyPackage(directory, { commit, version }) {
  assert.match(commit, /^[a-f0-9]{40}$/, "expected full commit SHA required");
  assert.ok(version, "expected package version required");
  const listing = JSON.parse(readFileSync(join(directory, "pack.json"), "utf8"));
  assert.ok(Array.isArray(listing) && listing.length === 1, "expected one package in the pack listing");
  const [packed] = listing;
  assert.equal(packed.name, "@solarcloud7/plugin-surface-export");
  assert.equal(packed.version, version, "package version does not match release");
  for (const file of ["dist/node/index.js", "dist/web/manifest.json", "module/module.json"])
    assert.ok(packed.files?.some(entry => entry.path === file), `required packed file missing: ${file}`);
  const bytes = readFileSync(join(directory, "package.tgz"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  assert.equal(integrity, packed.integrity, "tarball npm integrity changed after packing");
  return { name: packed.name, version, commit, sha256, integrity, distTag: releaseChannel(version) };
}

export function verifyPublishPreview(preview, accepted) {
  assert.ok(preview && typeof preview === "object" && !Array.isArray(preview), "invalid npm preview");
  // npm 11.6 emits a flat package; npm 11.19 keys output by package name.
  let published = preview;
  if (typeof preview.name !== "string") {
    assert.deepEqual(Object.keys(preview), [accepted.name], "expected one package in npm preview");
    published = preview[accepted.name];
  }
  for (const key of ["name", "version", "integrity"])
    assert.equal(published?.[key], accepted[key], `npm preview ${key} differs from accepted package`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = new URL("../../", import.meta.url);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const manifest = JSON.parse(readFileSync(new URL("docker/seed-data/external_plugins/surface_export/package.json", root)));
  const ref = process.env.GITHUB_REF ?? "";
  // Manual branch runs rehearse the package version; release tags must match it exactly.
  if (ref.startsWith("refs/tags/")) assert.equal(ref, `refs/tags/v${manifest.version}`, "tag/package version mismatch");
  assert.ok(process.argv[2], "usage: node tools/release/verify-package.mjs <artifact-directory> [npm-preview.json]");
  const accepted = verifyPackage(process.argv[2], { commit, version: manifest.version });
  if (process.argv[3]) verifyPublishPreview(JSON.parse(readFileSync(process.argv[3], "utf8")), accepted);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `dist-tag=${accepted.distTag}\n`);
  console.log(JSON.stringify(accepted, null, 2));
}
