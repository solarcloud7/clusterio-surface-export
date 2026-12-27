"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const distNode = path.join(__dirname, "..", "dist", "node");
const {
	buildAuditRow,
	appendAuditRow,
	loadAuditLedger,
	AUDIT_ERROR_MAX_CHARS,
} = require(path.join(distNode, "lib", "history", "audit-ledger.js"));

function ledgerPath(t, label) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `surface-export-${label}-`));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, "surface_export_transaction_audit.jsonl");
}

function row(transferId, overrides = {}) {
	return buildAuditRow({
		transferId,
		rowKind: overrides.rowKind || "terminal",
		savedAt: overrides.savedAt ?? 1_000,
		eventCount: overrides.eventCount ?? 2,
		lastEventAt: overrides.lastEventAt ?? 1_010,
		info: {
			platformName: "pad",
			operationType: "transfer",
			sourceInstanceId: 1,
			targetInstanceId: 2,
			status: overrides.status || "completed",
			startedAt: overrides.savedAt ?? 1_000,
			...(overrides.info || {}),
		},
	});
}

test("a well-formed line that is not an audit row is rejected, not half-loaded", async t => {
	const file = ledgerPath(t, "notarow");
	await appendAuditRow(file, row("1:001"));
	await fsp.appendFile(file, '{"hello":"world"}\n', "utf8");

	const { rows, skipped } = await loadAuditLedger(file);
	assert.deepEqual(rows.map(r => r.transferId), ["1:001"]);
	assert.equal(skipped[0].reason, "not an audit row");
});

test("a long error is truncated and says so", async () => {
	const long = "x".repeat(AUDIT_ERROR_MAX_CHARS + 500);
	const built = row("1:001", { info: { error: long } });

	assert.ok(built.error.length <= AUDIT_ERROR_MAX_CHARS + 1, "must be capped");
	assert.equal(built.errorTruncated, true);

	const short = row("1:002", { info: { error: "brief" } });
	assert.equal(short.error, "brief");
	assert.equal(short.errorTruncated, undefined, "the flag must not appear when nothing was cut");
});

for (const [what, cut] of Object.entries({ "a cut-off line": '{"transferId":"1:cut","pla', "a file that ends without content after a power cut": "\0\0\0\0", "an empty file": "" })) {
	test(`the row after ${what} is read at the next start`, async t => {
		const file = ledgerPath(t, "cut");
		await appendAuditRow(file, row("1:001"));
		await fsp.appendFile(file, cut);
		await appendAuditRow(file, row("1:002"));
		await appendAuditRow(file, row("1:003"));
		const { rows, skipped } = await loadAuditLedger(file);
		assert.deepEqual(rows.map(entry => entry.transferId), ["1:001", "1:002", "1:003"]);
		assert.equal(skipped.length, cut ? 1 : 0);
		assert.equal((await fsp.readFile(file, "utf8")).includes("\n\n"), false);
	});
}

const {
	generationPath,
} = require(path.join(distNode, "lib", "history", "audit-ledger.js"));

test("ROTATED ROWS ARE STILL LOADED — the property rotation must never break", async t => {
	const file = ledgerPath(t, "rotate-load");
	await appendAuditRow(file, row("1:001"), { maxBytes: 1 });
	await appendAuditRow(file, row("1:002"), { maxBytes: 1 });
	await appendAuditRow(file, row("1:003"), { maxBytes: 1 });

	assert.ok(fs.existsSync(generationPath(file, 1)), "a rotated generation must exist");
	const { rows } = await loadAuditLedger(file);
	assert.deepEqual(rows.map(r => r.transferId), ["1:001", "1:002", "1:003"],
		"every transfer must load, in chronological order, across the rotation boundary");
});

test("generations shift down and the oldest beyond the cap is dropped", async t => {
	const file = ledgerPath(t, "rotate-shift");
	for (const id of ["1:001", "1:002", "1:003", "1:004"]) {
		await appendAuditRow(file, row(id), { maxBytes: 1, maxFiles: 2 });
	}

	assert.ok(!fs.existsSync(generationPath(file, 3)), "nothing may be kept beyond maxFiles");
	const { rows } = await loadAuditLedger(file, { maxFiles: 2 });
	assert.ok(rows.length >= 3 && rows.length <= 4);
	assert.equal(rows[rows.length - 1].transferId, "1:004", "the newest row is always present");
});
