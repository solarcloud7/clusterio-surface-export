import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const ROSTER_FIELDS = [
	"id", "name", "padKind", "platformName", "surfaceName", "origin", "anchors",
	"fingerprint", "runnerExcluded", "lifecycle", "pasteExclude", "auditAggregateOnly",
];

function trimFixture(fixture) {
	const out = {};
	for (const key of ROSTER_FIELDS) {
		if (fixture[key] !== undefined) out[key] = fixture[key];
	}
	return out;
}

function stableStringify(value) {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value).sort();
		return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function galleryRoster(manifest) {
	const fixtures = manifest.fixtures.map(trimFixture);
	const json = stableStringify({ schema: manifest.schema, fixtures });
	const hash = createHash("sha256").update(json, "utf8").digest("hex").slice(0, 12);
	return { schema: manifest.schema, fixtures, json, hash };
}

// The hash is supplied by the writer. Check what the board will actually use on both servers.
export function verifyRosters(cluster, manifest) {
	const expected = galleryRoster(manifest);
	for (const host of [1, 2]) {
		const saved = cluster.lua(host, `local r=storage.surface_export_test_roster
			assert(r and not storage.surface_export_test_roster_staging,"missing or incomplete roster")
			return {success=true,schema=r.schema,hash=r.hash,fixtures=r.fixtures}`.replace(/\s+/g, " "));
		assert.equal(saved?.success, true, `Host ${host}: ${saved?.error ?? "no roster reading"}`);
		assert.equal(saved.schema, expected.schema, `Host ${host}: unexpected roster schema`);
		assert.equal(saved.hash, expected.hash, `Host ${host}: stale saved roster`);
		assert.deepEqual(saved.fixtures, expected.fixtures, `Host ${host}: saved fixtures differ from the manifest`);
	}
	return `${expected.fixtures.length} saved fixtures match the manifest on both hosts (${expected.hash})`;
}
