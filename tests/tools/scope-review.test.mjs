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
	save([clarified]);
	const removed = review().changed[1];
	assert.equal(removed.key, "LuaEntity.b");
	assert.equal(removed.before.disposition, "track");
	assert.equal(removed.after, null);
	assert.ok(removed.owner);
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
