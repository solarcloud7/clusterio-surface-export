import { test } from "node:test";
import assert from "node:assert/strict";
import { entityFlags, flagDrift } from "../../docker/seed-data/external_plugins/surface_export/scripts/entity-flags.mjs";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";

test("repinning cannot silently move a required inserter flag to another subclass or make it read-only", () => {
	const current = loadIndex();
	const flags = entityFlags();
	const required = "pickup_from_left_lane";
	assert.equal(flags.get(required), "inserter");
	assert.deepEqual(flagDrift(flags, current), []);
	for (const change of [{ write: false }, { read: false }, { subclasses: ["Loader"] }, { subclasses: "NotAnInserter" }]) {
		const next = structuredClone(current);
		next.application_version = "test-pin";
		Object.assign(next.classes.LuaEntity[required], change);
		assert.match(flagDrift(flags, current, next).join("\n"), /pickup_from_left_lane.*test-pin/);
	}
});
