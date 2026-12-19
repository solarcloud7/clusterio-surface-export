"use strict";


const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const moduleRoot = path.join(__dirname, "..", "module");

function functionBody(source, header, nextHeader) {
	const start = source.indexOf(header);
	assert.notEqual(start, -1, `${header} must exist`);
	const end = source.indexOf(nextHeader, start + header.length);
	return source.slice(start, end === -1 ? source.length : end);
}

function accumulatorSource() {
	return fs.readFileSync(
		path.join(moduleRoot, "export_scanners", "source-cargo-integrity.lua"),
		"utf8",
	);
}

test("verdict compares items EXACTLY and fluids within the 1e-6 epsilon constant", () => {
	const src = accumulatorSource();
	assert.match(src, /(?:EXACT_EPSILON|epsilon)\s*=\s*1e-6/,
		"the fluid comparison must use the 1e-6 epsilon constant (mirrors the transfer gate)");
	assert.match(src, /math\.abs\([^)]*\)\s*>\s*EXACT_EPSILON/,
		"fluid names compare with |delta| > EXACT_EPSILON");
});

function exportPipelineSource() {
	return fs.readFileSync(path.join(moduleRoot, "core", "export-pipeline.lua"), "utf8");
}

test("a transfer is refused before locking when a linked belt is connected to another surface", () => {
	const body = functionBody(exportPipelineSource(), "function ExportPipeline.queue(", "function ExportPipeline.process_batch(");
	const refusal = body.indexOf("GameUtils.cross_surface_linked_belts(surface)");
	const lock = body.indexOf("SurfaceLock.lock_platform(platform, force, lock_opts)");
	assert.notEqual(refusal, -1, "queue must count linked belts whose partner is on another surface");
	assert.notEqual(lock, -1, "queue must lock the platform");
	assert.ok(refusal < lock, "the cross-surface refusal must come before the platform is locked and frozen");
	assert.match(body.slice(refusal - 80, refusal), /if destination_instance_id then\s+local crossing = $/, "only transfers (source deletion) are refused; clones and file exports keep their source");
	assert.match(body.slice(refusal, refusal + 400), /if crossing > 0 then[\s\S]*?return nil,/, "a crossing must return the refusal, not log and continue");
});

test("an export is refused before locking while another transfer holds the platform's belt cargo", () => {
	const body = functionBody(exportPipelineSource(), "function ExportPipeline.queue(", "function ExportPipeline.process_batch(");
	const held = body.indexOf("held_lock.cleared_belts");
	const lock = body.indexOf("SurfaceLock.lock_platform(platform, force, lock_opts)");
	assert.notEqual(held, -1, "queue must check the existing lock for cleared belt cargo");
	assert.ok(held < lock, "the refusal must come before the 'already locked, continuing' path, which would read the emptied belts");
	assert.match(body.slice(held, held + 400), /then[\s\S]*?return nil,/, "held belt cargo must return the refusal, not log and continue");
	assert.match(body.slice(held - 80, held), /if not resolution and type\(held_lock\) == "table" and $/,
		"a resolution export must still run on a committed tombstone holding cargo, or its delete action is refused and only 'keep both' remains");
	assert.ok(body.indexOf("local resolution = purpose == \"resolution\"") < held, "the purpose must be known before the held-cargo check");
});

test("census verdict is computed BEFORE the export is stored/sent, and the transfer abort references it", () => {
	const src = exportPipelineSource();
	const verdictIdx = src.indexOf("SourceCargoIntegrity.verdict(job.census)");
	const storeIdx = src.indexOf("ExportCache.record(export_id");
	assert.notEqual(verdictIdx, -1, "complete() must compute SourceCargoIntegrity.verdict(job.census)");
	assert.notEqual(storeIdx, -1, "complete() must store the export somewhere");
	assert.ok(verdictIdx < storeIdx,
		"the census verdict must be computed BEFORE the export is stored/compressed/sent");
	assert.match(src, /if\s+not\s+job\.census_verdict\.ok\s+then/,
		"a failed verdict must gate the abort path");
	assert.match(src, /job\.destination_instance_id[\s\S]*?abort_transfer_on_census_mismatch/,
		"only TRANSFER exports (destination_instance_id set) abort on a failed verdict");
});

test("the census mismatch bundle is always-on (NOT debug-gated) and the abort preserves the source", () => {
	const body = functionBody(
		exportPipelineSource(),
		"function ExportPipeline.abort_transfer_on_census_mismatch(",
		"return ExportPipeline",
	);
	assert.match(body, /DebugExport\.write_failure_black_box\s*\(/,
		"the mismatch bundle must use write_failure_black_box (always-on, bypasses debug_mode)");
	assert.doesNotMatch(body, /DebugExport\.is_enabled|debug_mode/,
		"the census mismatch bundle must NOT be gated on debug_mode / is_enabled");
	assert.match(body, /SurfaceLock\.unlock_platform\s*\(\s*job\.platform_index/,
		"the abort must unlock (preserve) the source platform");
});
