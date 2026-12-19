import test from "node:test";
import assert from "node:assert/strict";
import { loadGalleryManifest } from "./manifest.mjs";
import { observeRoundTrip } from "./roundtrip.mjs";

// Test the observer against deliberately damaged readings. Only Gallery can test Factorio.
function measuredSource() {
	const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
	const { fingerprint: f, platformName } = manifest.fixtures.find(r => r.id === "omnibus-adversarial-inventory");
	const magazine = (slot, rounds) => ({ slot, name: "firearm-magazine", count: 1, quality: "rare", rounds });
	const reply = { success: true, engine: manifest.engineVersion, leftLane: false,
		chest: [
			{ slot: 1, name: "power-armor-mk2", quality: "normal", count: 1, grid: {
				"0,0": { name: "battery-mk2-equipment", quality: f.battQuality, energy: f.battEnergy },
				"3,0": { name: "energy-shield-mk2-equipment", quality: f.shieldQuality, shield: f.shieldValue, maxShield: f.shieldMax },
			} },
			magazine(47, 7), magazine(48, 3),
		] };
	const hosts = [];
	const cluster = { lua(host) { hosts.push(host); return reply; } };
	return { reply, hosts, ...observeRoundTrip(cluster, manifest, platformName, () => {}, null) };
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
