import assert from "node:assert/strict";
import test from "node:test";
import fixture from "./reference-save.json" with { type: "json" };
import { tagClaims } from "./name-tags.mjs";
import { allRows, coverageOffline } from "../../tools/tests/testkit/coverage.mjs";
import { renderChecklist } from "../../tools/tests/testkit/coverage-text.mjs";

function observations() {
	const pair = (prefix, unit) => ({
		wall: { tag: prefix + "-wall", owns: true, unit },
		loader: { tag: prefix + "-loader", owns: true, unit: unit + 1 },
	});
	const initial = epoch => ({ epoch, surfaces: { home: 2 }, platforms: fixture.platforms,
		subject: { uid: epoch, index: fixture.platforms[fixture.platformName] } });
	const start = { a: initial("a"), b: initial("b") };
	const clean = world => ({ state: { success: true, jobs: 0, locks: 0, holds: 0, tombstones: 0 },
		current: { ...structuredClone(world), released: 0, deleted: 0 } });
	const reason = "The name tag reference-wall of stone-wall at (4.5, 1.5) already belongs to something else on this server. Change one of the two.";
	const both = () => ({ source: pair("reference", 1), resident: pair("reference", 1) });
	return { start, refusal: { before: both(), after: both(), id: "refuse", reason,
		rollback: { 1: clean(start.a), 2: clean(start.b) } },
		attempt: { validation_success: false, transfer_id: "refuse", validation_result: {
			failedStage: "entities", measurementAvailable: true, mismatchDetails: reason } },
		ownership: { id: "success", source: { gone: true, locked: false }, destination: {
			held: false, matches: true, receipt: { transfer_id: "success", platform_index: 99 }, arrival: { index: 99 } } },
		tags: { sourceTags: pair("reference", 1), arrivedTags: pair("reference", 3),
			residentTags: pair("resident", 1), residentAfter: pair("resident", 1) } };
}

test("an intact arrival cannot hide tag theft, unrelated refusal, a lost original or a leftover copy", () => {
	assert.ok(tagClaims(observations()).every(c => c.verification === "passed"));
	for (const corrupt of [
		o => delete o.tags.arrivedTags.loader.tag, o => o.tags.residentAfter.wall.owns = false,
		o => o.refusal.after.source.wall.unit++, o => o.refusal.after.resident.loader.tag = "wrong",
		o => o.attempt.validation_result.failedStage = "items", o => o.refusal.rollback[1].state.locks++,
		o => o.refusal.rollback[2].current.surfaces.extra = 3, o => delete o.refusal.rollback[1].current.deleted,
	]) {
		const o = observations();
		corrupt(o);
		assert.ok(tagClaims(o).some(c => c.verification !== "passed"), String(corrupt));
	}
});

test("the report distinguishes two-world evidence from untested persistence and missing readings", () => {
	const row = r => allRows(r).find(c => c.class === "LuaEntity" && c.attribute === "name_tag");
	const report = coverageOffline({ gallery: { properties: [], tags: { claims: tagClaims(observations()), verification: "passed" } } });
	assert.equal(row(report).verification, "passed");
	assert.match(renderChecklist(report), /Tags survive a save and reload — \*\*unknown/);
	assert.equal(row(coverageOffline({ evidence: [] })).verification, "unknown");
});
