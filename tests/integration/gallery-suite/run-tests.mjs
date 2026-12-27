// Pad boards, real transfer and rollback.
import assert from "node:assert/strict";
import { waitForOwnership } from "../../lab-gallery/transfer-ownership.mjs";
import { assertRejection } from "../../lab-gallery/verdict.mjs";
import { observeRoundTrip } from "../../lab-gallery/roundtrip.mjs";
import { assertScenario, exerciseItemLoss, exerciseScenario, observeScenario, refuseNext, ScenarioMismatch, transferScenarios } from "../../lab-gallery/item-loss.mjs";
import { exerciseStateRefusals, exerciseState } from "../../lab-gallery/state-cases.mjs";
import { exerciseRestore, RestoreMismatch } from "../../lab-gallery/restore.mjs";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyStartingWorlds } from "../../lab-gallery/roster.mjs";
import { fileURLToPath } from "node:url";
import { createBatchLifecycle, inspectInitialPair } from "../../lab-gallery/batch-lifecycle.mjs";
import { loadGalleryManifest, validateGalleryManifest, verifySaveFiles } from "../../lab-gallery/manifest.mjs";
import { waitForRuntime } from "../../../tools/tests/cluster-readiness.mjs";

// These steps transfer and delete platforms, so run them only on servers made for this run.
if (!process.env.SX_GALLERY_PROJECT) throw new Error("Gallery runs only on its own servers. Use npm run gallery.");

const repoRootUrl = new URL("../../../", import.meta.url);
const repoRoot = fileURLToPath(repoRootUrl);
const L = createBatchLifecycle();

let steps = 0;
let failed = 0;
function step(name, ok, detail) {
	steps++;
	console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
}

function runBoard(host) {
	const raw = L.rcon(host, "/test-run");
	const line = raw.split(/\r?\n/).find(l => l.includes("[TESTRUN-JSON]"));
	if (!line) throw new Error(`host ${host}: no TESTRUN-JSON line in /test-run output:\n${raw.slice(-800)}`);
	return JSON.parse(line.slice(line.indexOf("{")));
}

function subjectPlatform(fixture) {
	return String(fixture.platformName || "").split("+")[0].trim();
}

function adjudicateBoard(board, manifest, onlyPlatforms) {
	const problems = [];
	const gaps = [];
	const byId = new Map(manifest.fixtures.map(f => [f.id, f]));
	const seen = new Set();
	for (const result of board.results || []) {
		if (seen.has(result.id)) problems.push(`Duplicate result for ${result.id}`);
		seen.add(result.id);
		const fixture = byId.get(result.id);
		if (!fixture) { problems.push(`${result.id}: on the board but absent from the manifest`); continue; }
		const inScope = !onlyPlatforms || onlyPlatforms.has(subjectPlatform(fixture));
		const knownGap = onlyPlatforms && inScope && fixture.destinationGap;
		const expected = fixture.runnerExcluded ? "skipped"
			: knownGap ? "fail" : !inScope ? "missing" : fixture.lifecycle?.act === "transfer" ? "ready" : "pass";
		if (result.verdict !== expected) {
			problems.push(`${result.id}: ${result.verdict} (expected ${expected})` +
				(knownGap ? ` — KNOWN GAP NOW ${result.verdict.toUpperCase()}: ${fixture.destinationGap} ` +
					`(if this is fixed, drop destinationGap and re-pin)` : "") +
				(result.detail ? ` — ${String(result.detail).slice(0, 120)}` : ""));
		} else if (knownGap) {
			gaps.push(`${result.id}: ${fixture.destinationGap}`);
		}
	}
	for (const fixture of manifest.fixtures) {
		if (!seen.has(fixture.id)) problems.push(`${fixture.id}: rostered but never adjudicated by the board`);
	}
	if (board.unknown !== 0) problems.push(`${board.unknown} unknown pad(s) discovered on the board`);
	return { problems, gaps };
}

function platformIndex(host, name) {
	const r = L.lua(host, `local index for _,p in pairs(game.forces.player.platforms) do ` +
		`if p.valid and p.name=='${name}' then assert(not index,"duplicate platform") index=p.index end end ` +
		`return {success=true,index=index}`);
	assert.ok(r.success === true && Number.isSafeInteger(r.index) && r.index > 0, `host ${host}: missing or ambiguous ${name}`);
	return r.index;
}

const research = host => L.lua(host, `local f=game.forces.player
	return {bulk=f.bulk_inserter_capacity_bonus,stack=f.inserter_stack_size_bonus}`.replace(/\s+/g, " "));

async function exerciseTransfers(manifest, platformName, ships, ids, initial) {
	const negative = process.env.SX_GALLERY_SCENARIO === "broken-restore";
	const world = observeRoundTrip(L, manifest, platformName, step, { initial, negative });
	const index = world.sourceIndex;
	const scenarios = transferScenarios(manifest);
	let scenarioFailures = 0;
	const passed = [];
	function judge(fixture, proof) {
		world.recordScenario(proof);
		try {
			assertScenario(fixture, proof);
			passed.push(fixture.id);
			step(fixture.id, true, proof.after.map(c => c.name + " " + c.detail).join(", ").slice(0, 300));
		} catch (error) {
			scenarioFailures++;
			// A changed reading explains itself. Anything else needs its stack.
			if (!(error instanceof ScenarioMismatch)) console.error(error.stack);
			step(fixture.id, false, error.message);
		}
	}
	// Whole ships use the suite's own transfer. Read their scenario before it and on arrival.
	function watch(name, shipIndex) {
		const runs = scenarios.filter(f => f.padKind === "platform" && subjectPlatform(f) === name).map(fixture => {
			try { return { fixture, ...observeScenario(L, fixture, { index: shipIndex, name }) }; }
			catch (error) { return { fixture, proof: { id: fixture.id, error: error.message } }; }
		});
		return (result, ownership) => {
			for (const { fixture, proof, finish } of runs) {
				try { finish?.(result, ownership); }
				catch (error) { proof.error = error.message; }
				judge(fixture, proof);
			}
		};
	}
	let recovery;
	if (negative) {
		// The recovery helper exists only in the disposable negative project.
		recovery = L.lua(1, 'return remote.call("surface_export","gallery_recovery")');
		assert.deepEqual(recovery, { overflow: true, readRefused: true, recoveryRounds: 3 }, recovery.error);
		step("recovery", true, "Full hub kept the magazine, failed belt read left it on the line, interrupted restore retained its record");
		for (const host of [1, 2]) {
			const counter = L.lua(host, "assert(storage.sx_gallery_target==nil and storage.sx_gallery_fault_count==nil) "
				+ "storage.sx_gallery_fault_count=0 return {success=true}");
			assert.equal(counter.success, true, counter.error);
		}
	}
	const boardA = runBoard(1);
	const verdictA = adjudicateBoard(boardA, manifest);
	step("board.host1", verdictA.problems.length === 0,
		verdictA.problems.length ? verdictA.problems.join(" | ")
			: `local checks passed=${boardA.passed} transfer scenarios=${boardA.ready} skipped=${boardA.skipped}`);
	assert.equal(verdictA.problems.length, 0, "Starting board failed. No transfer attempted.");
	if (!negative) {
		const state = await exerciseState(L, ids[2], initial[0].engine, world.recordState);
		step("state", true, `one transfer ${state.transferMs} ms, batched reads ${state.before.ms} / ${state.after.ms} ms`);
		const proof = await exerciseItemLoss(L, manifest, ids[2]);
		world.recordItemLoss(proof);
		step(proof.id, true, "Removed 5 destination plates, rejected at items, retained all 100 on unlocked source");
		for (const fixture of scenarios.filter(f => f.padKind !== "platform")) judge(fixture, await exerciseScenario(L, fixture, ids[2]));
	}
	world.confirmSource();
	if (negative) {
		await exerciseStateRefusals(L, ids[2], initial[0].engine, world.recordState, step);
		const attempts = [];
		for (const mode of ["right", "swap", "missing", "left"]) {
			const lane = mode === "left" || mode === "right";
			const fixture = manifest.fixtures.find(f => f.id === (lane ? "omnibus-burner-fuel" : "omnibus-adversarial-inventory"));
			const { x, y } = fixture.anchors.find(a => a.entity === (lane ? "burner-inserter" : "steel-chest"));
			assert.ok(Number.isFinite(x) && Number.isFinite(y));
			const armed = L.lua(2, `assert(storage.sx_gallery_fault_count==${attempts.length})
				storage.sx_gallery_target={x=${x},y=${y},mode="${mode}"} return {success=true}`.replace(/\s+/g, " "));
			assert.equal(armed.success, true, armed.error);
			const result = await L.transfer(1, index, ids[2], "broken-" + mode);
			const ownership = await waitForOwnership(L, { source: 1, destination: 2, index, name: platformName, result, rollback: true });
			const executions = host => L.lua(host, "return {count=storage.sx_gallery_fault_count,swap=storage.sx_gallery_swap}");
			const target = executions(2);
			const validation = result.validation_result;
			const attempt = { mode, sourceCount: executions(1).count, count: target.count - attempts.length,
				mismatch: validation.mismatchDetails, available: validation.measurementAvailable, stage: validation.failedStage };
			if (mode === "swap") attempt.rounds = target.swap;
			if (mode === "left") {
				const fault = { ...attempt, attempts, recovery };
				world.check("refusal", ownership, fault);
				world.complete();
				assertRejection(fault);
			} else {
				attempts.push({ ...attempt, ownership, original: world.confirmSource() });
			}
			step("refusal." + mode, true, attempt.mismatch);
		}
		return;
	}
	// The destination has no inserter research. Owner rule: a transfer never changes that.
	L.lua(2, "local f=game.forces.player f.bulk_inserter_capacity_bonus=0 f.inserter_stack_size_bonus=0 return {success=true}");
	const own = research(2);
	assert.deepEqual([research(1).bulk, own], [11, { bulk: 0, stack: 0 }]);
	const { x, y } = manifest.fixtures.find(f => f.id === "inserter-held-capacity").anchors[0];
	const hand = (host, i) => {
		const read = L.lua(host, `local p=game.forces.player.platforms[${i}]
			local e=p.surface.find_entities_filtered{name="bulk-inserter",position={${x},${y}},radius=0.6}
			assert(#e==1,"missing or ambiguous inserter") return {held=e[1].held_stack.count}`.replace(/\s+/g, " "));
		assert.ok(Number.isSafeInteger(read.held), read.error);
		return read.held;
	};
	const full = hand(1, index);
	assert.ok(full > 1, "Without research a hand takes one item, so the original must hold more");
	const arrived = watch(platformName, index);
	const result = await L.transfer(1, index, ids[2], "gallery-transfer");
	step("transfer.gate", result.validation_success === true,
		`validation_success=${result.validation_success}` +
		(result.validation_result && result.validation_result.mismatchDetails
			? ` — ${result.validation_result.mismatchDetails}` : ""));
	const arrival = await waitForOwnership(L, { source: 1, destination: 2, index, name: platformName, result });
	step("transfer.sourceDeleted", true,
		"two-phase commit removes the source on success");

	world.check("transfer", arrival);
	arrived(result, arrival);
	const held = hand(2, platformIndex(2, platformName));
	const after = research(2);
	step("transfer.research", held === full && after.bulk === own.bulk && after.stack === own.stack,
		`a full hand arrived with ${held} of ${full}, destination bonuses ${own.bulk}/${own.stack} before and ${after.bulk}/${after.stack} after`);

	for (const [n, ship] of ships.entries()) {
		const shipIndex = platformIndex(1, ship);
		const docked = watch(ship, shipIndex);
		const started = Date.now();
		const reply = await L.transfer(1, shipIndex, ids[2], `ship-transfer-${n + 1}`);
		const v = reply.validation_result || {};
		step(`transfer.ship.${n + 1}.gate`, reply.platform_name === ship && reply.validation_success === true,
			`${reply.platform_name}: validation_success=${reply.validation_success}, ` +
			`items ${v.totalActualItems}/${v.totalExpectedItems} (loss ${v.totalItemLoss}), ` +
			`fluids ${v.totalActualFluids}/${v.totalExpectedFluids}, entities ${v.entityCount}, ` +
			`${Math.round((Date.now() - started) / 1000)} s` +
			(v.mismatchDetails ? ` — ${v.mismatchDetails}` : ""));
		const landed = await waitForOwnership(L, { source: 1, destination: 2, index: shipIndex, name: ship, result: reply });
		step(`transfer.ship.${n + 1}.sourceDeleted`, true,
			`${ship} is gone from the source after a passed transfer`);
		docked(reply, landed);
	}
	const pending = scenarios.map(f => f.id).filter(name => !passed.includes(name));
	if (pending.length) scenarioFailures++;
	step("scenarios", pending.length === 0, `${passed.length + 1} of ${scenarios.length + 1} transfer scenarios passed` +
		(pending.length ? `, failed: ${pending.join(", ")}` : ""));

	const transferred = new Set([platformName, ...ships]);
	const boardC = runBoard(2);
	const outOfScope = manifest.fixtures.filter(f => !transferred.has(subjectPlatform(f))).map(f => f.id);
	const verdictC = adjudicateBoard(boardC, manifest, transferred);
	step("board.host2.transferred", verdictC.problems.length === 0,
		verdictC.problems.length ? verdictC.problems.join(" | ")
			: `local checks passed=${boardC.passed} transfer scenarios=${boardC.ready} skipped=${boardC.skipped}` +
				`, out-of-scope (must be missing): ${outOfScope.join(", ") || "none"}`);
	for (const gap of verdictC.gaps) console.log(`  KNOWN DESTINATION GAP — ${gap}`);

	const backIndex = platformIndex(2, platformName);
	refuseNext(L, 1);
	let rollback;
	try {
		const refusal = await L.transfer(2, backIndex, ids[1], "refusal-transfer");
		step("refusal.verdict", refusal.validation_success === false
			&& refusal.validation_result && refusal.validation_result.testForcedFailure === true,
			`validation_success=${refusal.validation_success}`);
		rollback = await waitForOwnership(L, { source: 2, destination: 1, index: backIndex, name: platformName,
			result: refusal, rollback: true });
		step("refusal.sourcePreserved", true,
			"fail => revert keeps the source platform");
		step("refusal.destDiscarded", true,
			"the refused destination copy is discarded after black-box banking");
	} finally {
		refuseNext(L, 1, false);
	}

	world.check("refusal", rollback);
	if (failed === scenarioFailures) {
		assert.equal(platformIndex(2, platformName), backIndex, "refused platform identity changed");
		const returned = await L.transfer(2, backIndex, ids[1], "return-transfer");
		step("return.gate", returned.platform_name === platformName && returned.validation_success === true);
		const home = await waitForOwnership(L, { source: 2, destination: 1, index: backIndex, name: platformName, result: returned });
		step("return.sourceDeleted", true);
		world.check("return", home);
		world.complete();
	}
}

// A stored copy can be the last one of a ship.
async function exerciseStoredCopies(destinationId, engine) {
	const evidence = join(dirname(process.env.SX_GALLERY_EVIDENCE), "restore.json");
	const started = Date.now();
	try {
		await exerciseRestore(L, destinationId, engine, proof => writeFileSync(evidence, JSON.stringify(proof, null, 2) + "\n"));
		step("restore", true, "A stored copy and an export file of format 2.0.0 came back complete, and a machine that was left out "
			+ `is named, ${Math.round((Date.now() - started) / 1000)} s`);
	} catch (error) {
		// A changed reading explains itself. Anything else needs its stack.
		if (!(error instanceof RestoreMismatch)) console.error(error.stack);
		step("restore", false, error.message);
	}
}

async function main() {
	const manifest = loadGalleryManifest(repoRootUrl);
	validateGalleryManifest(manifest);
	const platformName = "lab-omnibus-state-v1";
	const ships = ["test-v3", "The COMMON man 2.5"];

	const files = verifySaveFiles(manifest, repoRoot);
	console.log("preflight: both archives and their host copies match the manifest");

	// Servers can answer before they finish recovering, and the first check below refuses that.
	await waitForRuntime();
	const ids = L.instanceIds();
	inspectInitialPair(L, files);
	if (process.env.SX_GALLERY_SCENARIO === "reference") {
		const { runReference } = await import("../../lab-gallery/reference.mjs");
		await runReference(L, ids, dirname(process.env.SX_GALLERY_EVIDENCE));
		console.log("Gallery observations complete. Review comparison.json for differences and unknowns. No fidelity verdict.");
		return true;
	}
	step("first boot", true, `${files[1]} and ${files[2]} with empty transfer history`);

	const initial = verifyStartingWorlds(L, manifest);
	step("starting worlds", true, `${manifest.fixtures.length} fixtures on both hosts, empty destination, engine ${initial[0].engine}`);
	if (initial[0].engine !== manifest.engineVersion) {
		console.log(`Saves migrated from ${manifest.engineVersion}. Verify the new engine before re-banking.`);
	}

	await exerciseTransfers(manifest, platformName, ships, ids, initial);
	// Last, because it adds four ships that no board knows. Its faults exist only on the normal pair.
	if (process.env.SX_GALLERY_SCENARIO === "control") await exerciseStoredCopies(ids[2], initial[0].engine);

	console.log(`\n=== gallery-suite: ${failed === 0 ? "ALL PASS" : failed + " FAILED"} (${steps} steps) ===`);
	return failed === 0;
}

// A run that stops early for any reason must not read as a pass.
process.exitCode = 1;
try { if (await main()) process.exitCode = 0; }
catch (error) { console.error(error.stack || error.message); }
