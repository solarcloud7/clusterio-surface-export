import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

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

// Give both worlds the current list. A changed expectation then never needs a new save.
function loadRoster(cluster, host, { json, hash }) {
	assert.ok(!json.includes("]==]"));
	const send = body => {
		const r = cluster.lua(host, body + " return {success=true}");
		assert.equal(r?.success, true, `Host ${host}: ${r?.error ?? "no roster reading"}`);
	};
	for (let i = 0; i < json.length; i += 12_000) {
		send(`storage.sx_roster=(storage.sx_roster or "")..[==[${json.slice(i, i + 12_000)}]==]`);
	}
	send(`local r=helpers.json_to_table(storage.sx_roster) storage.sx_roster=nil
		storage.surface_export_test_roster={schema=r.schema,fixtures=r.fixtures,hash="${hash}"}`.replace(/\s+/g, " "));
}

// Check what the board will actually use on both servers.
export function verifyStartingWorlds(cluster, manifest) {
	const expected = galleryRoster(manifest);
	const pin = loadIndex().application_version;
	const readings = [];
	assert.match(pin, /^\d+\.\d+\.\d+$/);
	for (const host of [1, 2]) {
		loadRoster(cluster, host, expected);
		const saved = cluster.lua(host, `local r=storage.surface_export_test_roster
			assert(r,"missing roster")
			local count=0 for _,f in pairs(game.forces) do count=count+table_size(f.platforms) end
			return {success=true,engine=script.active_mods.base,platforms=count,
				schema=r.schema,hash=r.hash,fixtures=r.fixtures}`.replace(/\s+/g, " "));
		assert.equal(saved?.success, true, `Host ${host}: ${saved?.error ?? "no roster reading"}`);
		assert.equal(saved.engine, pin, `Host ${host}: engine differs from the API pin`);
		if (host === 2) assert.equal(saved.platforms, 0, "Destination must start without platforms");
		else assert.ok(Number.isSafeInteger(saved.platforms) && saved.platforms > 0, "Missing source platform census");
		assert.equal(saved.schema, expected.schema, `Host ${host}: unexpected roster schema`);
		assert.equal(saved.hash, expected.hash, `Host ${host}: another roster was loaded`);
		assert.deepEqual(saved.fixtures, expected.fixtures, `Host ${host}: loaded fixtures differ from the manifest`);
		readings.push({ host, engine: saved.engine, platforms: saved.platforms, roster: saved.hash });
	}
	return readings;
}
