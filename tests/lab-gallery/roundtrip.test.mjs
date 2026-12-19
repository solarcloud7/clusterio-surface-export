import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIndex } from "../../tools/tests/testkit/api-oracle.mjs";
import { recordChecks } from "../../tools/shared/verification-run.mjs";
import { loadGalleryManifest } from "./manifest.mjs";
import { observeRoundTrip } from "./roundtrip.mjs";

// Test the observer against deliberately damaged readings. Only Gallery can test Factorio.
function measuredSource(file = null) {
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const { fingerprint: f, platformName } = manifest.fixtures.find(r => r.id === "omnibus-adversarial-inventory");
	const magazine = (slot, rounds) => ({ slot, name: "firearm-magazine", count: 1, quality: "rare", rounds });
	const reply = { success: true, engine: loadIndex().application_version, leftLane: false,
		chest: [
			{ slot: 1, name: "power-armor-mk2", quality: "normal", count: 1, grid: {
				"0,0": { name: "battery-mk2-equipment", quality: f.battQuality, energy: f.battEnergy },
				"3,0": { name: "energy-shield-mk2-equipment", quality: f.shieldQuality, shield: f.shieldValue, maxShield: f.shieldMax },
			} },
			magazine(47, 7), magazine(48, 3),
		] };
	const hosts = [];
	const cluster = { lua(host) { hosts.push(host); return reply; } };
	return { reply, hosts, ...observeRoundTrip(cluster, manifest, platformName, () => {}, file) };
}

test("equal totals cannot hide swapped magazine rounds or a reset inserter setting", () => {
	const swap = measuredSource();
	swap.reply.chest[1].rounds = 3;
	swap.reply.chest[2].rounds = 7;
	assert.throws(() => swap.check("transfer"), /transfer.chest/);
	const reset = measuredSource();
	reset.check("transfer");
	reset.reply.leftLane = true;
	assert.throws(() => reset.check("refusal"), /refusal.leftLane/);
});

test("a missing reading cannot stand in for false and a return cannot stand in for a refusal", () => {
	const run = measuredSource();
	run.check("transfer");
	assert.throws(() => run.check("return"), /stage/);
	run.check("refusal");
	delete run.reply.leftLane;
	assert.throws(() => run.check("return"), /unknown LuaEntity.pickup_from_left_lane/);
	assert.throws(run.complete, /missing world/);
	assert.deepEqual(run.hosts, [1, 2, 2, 1]);
});

test("Gallery requires the complete physical round trip even when the runner returns success", async t => {
	const root = mkdtempSync(join(tmpdir(), "gallery-record-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "sample.json");
	const world = measuredSource(file);
	const gone = { success: true, original: false, platform: -1, live: -1, held: false };
	const live = { success: true, platform: 4, live: 4, receiptMatches: true, held: false };
	world.check("transfer", { transfer: "a", index: 3, source: 1, destination: 2, from: gone, to: live });
	world.check("refusal", { transfer: "b", index: 4, source: 2, destination: 1, from: { ...live, original: true, locked: false }, to: gone });
	world.check("return", { transfer: "c", index: 4, source: 2, destination: 1, from: gone, to: live });
	world.complete();
	assert.deepEqual(world.hosts, [1, 2, 2, 1]);
	const source = { head: "revision", sourceSha256: "checkout" };
	const run = async (alter, pattern, verdict) => {
		const dir = mkdtempSync(join(root, "verify-"));
		const data = JSON.parse(readFileSync(file));
		const result = recordChecks(dir, ["gallery"], { gallery() {
			if (!alter) return;
			alter(data);
			writeFileSync(join(dir, "properties.json"), JSON.stringify(data));
		} }, source, () => source);
		if (pattern) await assert.rejects(result, pattern);
		else await result;
		const record = JSON.parse(readFileSync(join(dir, "verification.json")));
		assert.equal(record.status, pattern ? "failed" : "passed");
		assert.equal(record.checks[0].evidence.verification, verdict);
	};
	await run(() => {}, null, "passed");
	await run(null, /Missing/, "unknown");
	await run(d => d.observations.pop(), /Incomplete/, "unknown");
	await run(d => { d.observations[2].engine = "old"; }, /incompatible/, "unknown");
	await run(d => { d.observations[1].value = true; }, /Changed/, "failed");
	await run(d => { d.measurements[3].chest[1].rounds = 3; }, /Chest changed/, "failed");
	await run(d => { delete d.measurements[2].ownership; }, /ownership/, "unknown");
	await run(d => { d.measurements[2].ownership.from.locked = true; }, /ownership/, "unknown");
	await run(d => { d.measurements[3].ownership.to.live = -1; }, /ownership/, "unknown");
});
