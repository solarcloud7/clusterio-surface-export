import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopeReview } from "../../tools/tests/scope-review.mjs";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=test@example.org",
		"-c", "commit.gpgsign=false", "-c", "core.hooksPath=disabled", ...args], { cwd: root });
	const write = (path, data) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), JSON.stringify(data) + "\n");
	};
	const save = entries => write("tools/tests/testkit/coverage-triage.json", { entries });
	const commit = () => { git("add", "."); git("commit", "-qm", "snapshot"); };
	const entries = ["a", "b"].map(attribute => ({ class: "LuaEntity", attribute, disposition: "track", reason: "wanted" }));
	git("init", "-q", "-b", "main");
	save(entries);
	return { root, git, write, save, commit, entries, review: () => scopeReview(root, "main") };
}

test("compare with the fork point even after main moves, including a local reduction after a committed rationale edit", t => {
	const { git, save, commit, entries: [a, b], review } = fixture(t);
	commit();
	git("branch", "work");
	save([a]);
	commit();
	git("switch", "-q", "work");
	save([b, a]);
	assert.deepEqual(review().changed, []);
	const clarified = { ...a, reason: "preserve false" };
	save([b, clarified]);
	commit();
	assert.equal(review().owner, false);
	save([{ ...b, disposition: "derived" }, clarified]);
	assert.deepEqual(review().changed.map(c => [c.kind, c.owner]), [["rationale", false], ["disposition", true]]);
	for (const [disposition, owner] of [["track", false], ["derived", true], ["ignore", true], ["defer", true]]) {
		save([b, clarified, { class: "LuaEntity", attribute: "c", disposition, reason: "new" }]);
		assert.equal(review().owner, owner, disposition);
	}
	save([clarified]);
	const removed = review().changed[1];
	assert.equal(removed.key, "LuaEntity.b");
	assert.equal(removed.before.disposition, "track");
	assert.equal(removed.after, null);
	assert.ok(removed.owner);
});

test("extending an arrival ruling to resident drift needs owner review", t => {
	const { save, commit, entries: [a], review } = fixture(t);
	const arrival = { ...a, disposition: "derived" };
	save([arrival]);
	commit();
	save([{ ...arrival, residentDrift: true }]);
	assert.deepEqual(review().changed.map(c => [c.kind, c.owner]), [["resident drift", true]]);
});

test("removing a fixture, changing its expectation or skipping refusal needs owner review", t => {
	const { write, commit, review } = fixture(t);
	const path = "tests/lab-gallery/requirements.json";
	const contract = { property: "LuaEntity.a", fixture: "fixture", expected: false };
	const data = { checkpoints: [["source", 1], ["refusal", 1]], properties: [contract] };
	write(path, data);
	commit();
	assert.equal(review().owner, false);
	for (const change of [{ properties: [] }, { properties: [{ ...contract, expected: true }] },
		{ checkpoints: [["source", 1]] }]) {
		write(path, { ...data, ...change });
		assert.ok(review().owner);
	}
});

test("a new chest contract is visible and a removed or changed stack requires the owner", t => {
	const { write, commit, review } = fixture(t);
	const path = "tests/lab-gallery/requirements.json";
	const base = { checkpoints: [["source", 1]], properties: [] };
	const stack = { slot: 47, name: "firearm-magazine", quality: "rare", count: 1, rounds: 7 };
	write(path, base);
	commit();
	write(path, { ...base, sourceChest: [stack] });
	assert.deepEqual(review().changed.map(c => [c.key, c.owner]), [["sourceChest", false]]);
	commit();
	for (const change of [{}, { sourceChest: [] }, { sourceChest: [{ ...stack, rounds: 3 }] }]) {
		write(path, { ...base, ...change });
		assert.equal(review().owner, true);
	}
});

test("removing a board fixture or newly allowing a skip, omitted field or failure needs the owner", t => {
	const { write, commit, review } = fixture(t);
	const save = fixtures => write("tests/lab-gallery/manifest.json", { fixtures });
	const chest = { id: "chest", pasteExclude: ["old"], note: "original" };
	save([chest]);
	commit();
	for (const patch of [{ runnerExcluded: "flaky" }, { destinationGap: "lost a stack" },
		{ pasteExclude: ["old", "battEnergy"] }, { auditAggregateOnly: true }]) {
		save([{ ...chest, ...patch }]);
		assert.deepEqual(review().changed.map(c => [c.key, c.owner]), [["chest", true]]);
	}
	save([]);
	assert.equal(review().owner, true);
	save([{ ...chest, note: "documentation only" }]);
	assert.deepEqual(review().changed, []);
	save([{ id: "chest" }]);
	assert.equal(review().owner, false);
	save([chest, chest]);
	assert.ok(review().unavailable);
});

test("the board cannot silently redirect a reading, remove an assertion or stop performing the action", t => {
	const { write, commit, review } = fixture(t);
	const save = f => write("tests/lab-gallery/manifest.json", { fixtures: [f] });
	const anchor = { entity: "burner-inserter", x: 15, y: 1 };
	const fuel = { check: "physical_read", read: "property", path: "burner.currently_burning.name.name", op: "eq", expected: "solid-fuel" };
	const count = { check: "physical_read", read: "item_count", item: "coal", op: "between", expected: [0, 10] };
	const fixtureData = { id: "burner", padKind: "pad", platformName: "state", anchors: [anchor],
		fingerprint: { active: false, coal: 10 }, lifecycle: { act: "copy-paste", verify: [fuel, count] } };
	save(fixtureData);
	commit();
	for (const patch of [
		{ platformName: "different" }, { anchors: [{ ...anchor, x: 5 }, anchor] },
		{ fingerprint: { coal: 10 } }, { fingerprint: { active: true, coal: 10 } },
		{ lifecycle: { verify: [count] } }, { lifecycle: { verify: [{ ...fuel, expected: "coal" }, count] } },
		{ lifecycle: { ...fixtureData.lifecycle, act: [] } }, { lifecycle: { ...fixtureData.lifecycle, expect: "gate-failure" } },
		{ lifecycle: { verify: [fuel, count, { check: "fingerprint", enabled: false }] } },
	]) {
		save({ ...fixtureData, ...patch });
		assert.equal(review().owner, true, JSON.stringify(patch));
	}
	save({ ...fixtureData, fingerprint: { ...fixtureData.fingerprint, remaining: 2000000 },
		lifecycle: { verify: [count, fuel, { ...count, item: "wood" }] } });
	assert.equal(review().owner, false);
});

test("unreadable decisions or missing history never masquerade as an empty comparison", t => {
	const { root, commit, save, review } = fixture(t);
	commit();
	assert.ok(scopeReview(root, "missing").unavailable);
	save([]);
	assert.ok(review().owner);
	save(null);
	assert.ok(review().unavailable);
});

test("goals restored on the feature branch are protected before the first merge", t => {
	const { save, commit, entries: [a, b], review, git } = fixture(t);
	save([a]);
	commit();
	git("switch", "-qc", "recovery");
	save([a, b]);
	commit();
	assert.equal(review().changed[0].kind, "restored");
	assert.equal(review().owner, false);
	save([a]);
	assert.equal(review().owner, true);
	save([a, { ...b, disposition: "ignore" }]);
	assert.equal(review().owner, true);
});

test("the local plan flags the same changes to owner review as the pull request", t => {
	const { commit, write, review } = fixture(t);
	commit();
	write(".github/workflows/scope.yml", {});
	assert.equal(review().owner, true);
	assert.deepEqual(review().safeguards, [".github/workflows/scope.yml"]);
});
