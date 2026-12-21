import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preservationInventory } from "../lab-gallery/preservation.mjs";
import { allRows, applyDecisions, coverageOffline, loadTriage, renderChecklist } from "../../tools/tests/testkit/coverage.mjs";

test("historical cases and current decisions remain distinct from measured fixture results", () => {
	const report = coverageOffline({ evidence: [] });
	const rows = preservationInventory(allRows(report));
	const prior = rows.filter(r => r.origin.includes("config-attrs/case.mjs:") && r.group !== "existing behavior");
	assert.equal(new Set(prior.map(r => r.property)).size, 32);
	assert.ok(prior.every(r => r.decision && r.decision !== "review decision"));
	assert.equal(prior.filter(r => r.group === "applicability").length, 2);
	assert.equal(rows.filter(r => r.group === "reclassified").length, 6);
	assert.ok(rows.every(r => r.rule && r.origin && r.implementation && r.verification === "unknown"));
	const measured = preservationInventory(allRows(report), new Map([["Gallery/gate-item-loss", "passed"]]));
	assert.deepEqual(measured.filter(r => r.verification === "passed").map(r => r.property), ["gate-item-loss"]);
});

const cli = fileURLToPath(new URL("../../tools/tests/testkit/cli.mjs", import.meta.url));

test("editing one property keeps other decisions visible through source references and API changes", () => {
	const prior = [
		{ class: "LuaEntity", attribute: "energy", disposition: "track", reason: "Keep charged batteries" },
		{ class: "LuaEntity", attribute: "removed_flag", disposition: "track", reason: "Needs migration" },
		{ class: "LuaTrain", attribute: "manual_mode", disposition: "ignore", reason: "Out of scope" },
	];
	const edit = { class: "LuaEntity", attribute: "direction", disposition: "track", reason: "Preserve orientation" };
	const triage = applyDecisions(prior, [edit], ["LuaEntity"]);
	assert.deepEqual(triage, [...prior, edit]);
	const report = coverageOffline({ triage });
	const rows = allRows(report);
	for (const entry of triage) {
		const row = rows.find(r => r.class === entry.class && r.attribute === entry.attribute);
		assert.equal(row.disposition, entry.disposition);
		assert.equal(row.reason, entry.reason);
		assert.equal(row.verification, "unknown");
	}
	assert.equal(rows.find(r => r.attribute === "removed_flag").api, "review");
	assert.match(renderChecklist(report), /removed_flag.*Review API change/);
	assert.throws(() => applyDecisions(prior, [edit], ["LuaTrain"]));
	assert.throws(() => applyDecisions(prior, [{ ...edit, reason: "" }], ["LuaEntity"]));
});

test("offline coverage produces a usable checklist from the checked-in API and triage decisions", t => {
	const dir = mkdtempSync(join(tmpdir(), "sx-coverage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const md = join(dir, "checklist.md");
	const json = join(dir, "report.json");
	const result = spawnSync(process.execPath, [cli, "coverage", "--md", md, "--json", json],
		{ encoding: "utf8" });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(readFileSync(json, "utf8"));
	assert.equal(report.mode, "offline");
	const checklist = readFileSync(md, "utf8");
	const rows = allRows(report);
	for (const decision of loadTriage().filter(d => report.classes.includes(d.class))) {
		const key = decision.class + "." + decision.attribute;
		const matches = rows.filter(row => row.class + "." + row.attribute === key);
		assert.equal(matches.length, 1, key);
		assert.equal(matches[0].disposition, decision.disposition, key);
		assert.ok(checklist.includes(key), key);
	}
});
