import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";
import { history } from "./preservation.mjs";

const probe = readFileSync(new URL("state-cases.lua", import.meta.url), "utf8").replace(/^--.*$/gm, "").replace(/\s+/g, " ");

export async function exerciseState(cluster, destinationId, pin, record) {
	const destination = cluster.lua(2, "return {tick=game.tick,user=game.players[1].name}");
	assert.ok(destination.tick >= 8000);
	const age = Math.min(300000, Math.floor(destination.tick / 2));
	const read = (host, create = false) => {
		const start = performance.now();
		const r = cluster.lua(host, `local create=${create} local deathAge=${age} ` + probe);
		assert.equal(r.engine, pin, r.error);
		return { ...r, ms: Math.round(performance.now() - start) };
	};
	const armed = read(1, true);
	const before = read(1);
	const proof = { armed, before, destination };
	record(proof);
	checkState(proof, pin, true);
	const marker = cluster.dropMarker(2, "state-cases");
	const start = performance.now();
	cluster.rcon(1, `/transfer-platform ${before.index} ${destinationId}`);
	const { result } = await cluster.waitForImportResult(2, marker);
	assert.equal(result.validation_success, true, result.validation_result?.mismatchDetails);
	proof.writes = result.validation_result.exportStringWrites;
	proof.ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index: before.index,
		name: "gallery-preservation", result });
	proof.transferMs = Math.round(performance.now() - start);
	proof.after = read(2);
	record(proof);
	checkState(proof, pin);
	return proof;
}

export const expectedState = {
	ghost_a_requests: ["assembling-machine-3", 2, "efficiency-module/uncommonx1,speed-module/normalx1"],
	ghost_b_requests: ["assembling-machine-3", 1, "productivity-module/rarex2"],
	proxy_requests: [true, 1, "iron-plate/normalx10"],
	pickup_from_left_lane: false, pickup_from_right_lane: false, loader_filter_mode: ["blacklist", "blacklist"],
	name_tag: ["fixture-wall", "fixture-loader"], override_logistic_mode: true,
	storage_filter: ["iron-plate", "rare"], valve_threshold_override: 0.25, result_quality: "rare",
	display_panel_icon: ["item", "iron-plate", "normal"],
	alert_parameters: [true, false, "fixture-alert", ["item", "iron-plate", "normal"]],
	custom_status: [true, ["", "fixture-status"]], character_corpse_death_cause: ["", "fixture-death"],
	saved_request_filters: [true, 1, 2, true, 1, "iron-plate", "normal", 42],
	saved_storage_filters: [false, 1, 3, true, 1, "copper-plate", "normal", 7],
	entity_color: [1, 0, 0.5, 1], entity_enable_logistics_while_moving: false, entity_logistics_enabled: false,
	entity_request_from_buffers: false, entity_logistic_sections: [2, 1, 3, 2, 7],
	linked_belt_type: "output", link_id: 4242, proxy_target_entity: [true, "steel-chest", 33.5, 4.5, true],
	direction: true, corpse_loot: [25, 123], book_label: "fixture-book", page_count: 2,
	proxy_target_inventory: true, bar: 20, planner: { name: "steel-chest" },
	book: [["page-1", 1, "transport-belt", 0.5, 0.5], ["page-2", 1, "inserter", 0.5, 0.5]],
};

const toggles = ["send_to_orbit_automatically", "use_transitional_requests", "saved_request_from_buffers", "saved_set_requests"];
const screens = history.filter(c => c.group === "applicability").map(c => c.property.split(".")[1]);

export class StateMismatch extends Error {
	constructor(field, before, after) {
		super(`${field} changed from ${JSON.stringify(before)} to ${JSON.stringify(after)} on arrival`);
		this.field = field;
	}
}

export function checkState(proof, pin, setup = false) {
	assert.ok(proof, "Missing Gallery state cases");
	const { armed, before, after, ownership, destination } = proof;
	assert.ok(Number.isSafeInteger(destination.tick) && destination.tick >= 8000);
	assert.ok(typeof destination.user === "string" && destination.user);
	assert.ok(Number.isSafeInteger(armed.index) && armed.index > 0 && before.index === armed.index);
	const expected = { ...expectedState, last_user: destination.user };
	for (const key of toggles) {
		const initial = armed.defaults[key];
		assert.ok(typeof initial === "boolean" || (key.startsWith("saved_") && initial === "unset"), key);
		expected[key] = initial === "unset" || !initial;
	}
	for (const key of screens) {
		assert.ok(Number.isSafeInteger(armed.values[key]) && armed.values[key] >= 0, key);
		expected[key] = armed.values[key];
	}
	const age = Math.min(300000, Math.floor(destination.tick / 2));
	assert.equal(armed.values.tick_grown, 400000);
	assert.equal(armed.values.character_corpse_tick_of_death, age);
	for (const row of [armed, before]) {
		assert.equal(row.engine, pin);
		assert.ok(Number.isSafeInteger(row.ms) && row.ms >= 0 && Number.isSafeInteger(row.tick));
		const { tick_grown: growth, character_corpse_tick_of_death: elapsed, ...values } = row.values;
		assert.deepEqual(values, expected);
		assert.ok(Number.isSafeInteger(growth) && growth <= 400000 && growth >= 340000, "remaining growth ticks");
		assert.ok(Number.isSafeInteger(elapsed) && elapsed >= age && elapsed <= age + 60000, "elapsed death ticks");
	}
	if (setup) return;
	assert.deepEqual(proof.writes, { failed: 0, declined: 0 }, "incomplete inventory restoration");
	assert.ok(ownership?.source === 1 && ownership.destination === 2 && ownership.index === before.index &&
		settled(ownership, false) && after.index === ownership.to.platform && typeof ownership.transfer === "string" &&
		ownership.transfer && Number.isSafeInteger(proof.transferMs) && proof.transferMs > 0, "missing specimen transfer");
	assert.equal(after.engine, pin);
	assert.ok(Number.isSafeInteger(after.ms) && after.ms >= 0 && Number.isSafeInteger(after.tick));
	const values = after.values;
	for (const [key, required] of Object.entries(expected)) {
		const got = values[key];
		if (["ghost_a_requests", "ghost_b_requests", "proxy_requests"].includes(key)) {
			assert.ok(Array.isArray(got) && typeof got[0] === typeof required[0] && Number.isSafeInteger(got[1]) &&
				got[1] >= 0 && typeof got[2] === "string", "Missing " + key);
		}
		assert.ok(got != null && typeof got === typeof required && (!Array.isArray(required) ||
			(Array.isArray(got) && got.length === required.length)), "Missing " + key);
		if (!isDeepStrictEqual(got, required)) throw new StateMismatch(key, required, got);
	}
	const growth = values.tick_grown, elapsed = values.character_corpse_tick_of_death;
	assert.ok(Number.isSafeInteger(growth) && Number.isSafeInteger(elapsed), "Missing time measurements");
	if (growth > 400000 || growth < 340000) throw new StateMismatch("tick_grown", before.values.tick_grown, growth);
	if (elapsed < age || elapsed > age + 60000) throw new StateMismatch("character_corpse_tick_of_death", age, elapsed);
}
