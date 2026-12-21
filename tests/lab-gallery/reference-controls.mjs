import assert from "node:assert/strict";
import { differences } from "./reference-diff.mjs";

// The fixture is a set of non-default witnesses, never the input to differences().
export function checkFixture(rows, { items, readings }) {
	function read(path, kind = "value") {
		const row = rows.get(path);
		assert.equal(row?.[0], kind, path + " absent or unreadable");
		return row[1];
	}
	function checkTags(path, value) {
		if (typeof value !== "object") return assert.equal(read(path), value, path);
		assert.equal(read(path, "table"), Object.keys(value).length, path);
		for (const [key, child] of Object.entries(value)) {
			checkTags(path + (Array.isArray(value) ? "[" + (Number(key) + 1) + "]" : "." + key), child);
		}
	}
	assert.equal(items.present.length, items.total);
	assert.ok(items.total > 0);
	assert.equal(new Set(items.present).size, items.total);
	for (const [i, name] of items.present.entries()) {
		const x = 3.5 + Math.floor(i / 48);
		const slot = `entity["container/steel-chest@${x},-8.5"].get_inventory[1].slot[${i % 48 + 1}]`;
		assert.equal(read(slot + ".name"), name, slot);
		assert.equal(read(slot + ".count"), 1, slot);
		assert.equal(read(slot + ".quality", "reference"), "LuaQualityPrototype[normal]", slot);
		if (name === "blueprint") {
			assert.equal(read(slot + ".label"), "reference-layout", slot);
		} else if (name === "blueprint-book" || read(slot + ".is_item_with_label")) {
			read(slot + ".label", "nil");
		}
	}
	for (const [i, x] of [9.5, 14.5].entries()) {
		const ghost = `entity["entity-ghost/entity-ghost@${x},-11.5/assembling-machine-3"]`;
		const expected = readings.ghosts[i];
		checkTags(ghost + ".tags", expected.tags);
		assert.equal(read(ghost + ".insert_plan", "table"), expected.planLength);
		for (let j = 1; j <= expected.planLength; j++) {
			const plan = ghost + ".insert_plan[" + j + "]";
			read(plan + ".id.name");
			assert.equal(read(plan + ".items.in_inventory", "table"), 1);
			read(plan + ".items.in_inventory[1].inventory");
			read(plan + ".items.in_inventory[1].stack");
		}
		const requests = [];
		const count = read(ghost + ".item_requests", "table");
		for (let j = 1; j <= count; j++) {
			const path = ghost + ".item_requests[" + j + "]";
			requests.push(read(path + ".name") + "/" + read(path + ".quality") + "x" + read(path + ".count"));
		}
		assert.deepEqual(requests.sort(), expected.requests, ghost);
	}
	const chest = 'entity["container/steel-chest@4.5,-11.5"].get_inventory[1]';
	for (const i of [47, 48]) {
		const slot = chest + ".slot[" + i + "]";
		assert.equal(read(slot + ".name"), "firearm-magazine");
		assert.equal(read(slot + ".count"), 1);
		assert.equal(read(slot + ".quality", "reference"), "LuaQualityPrototype[rare]");
		assert.equal(read(slot + ".ammo"), readings.rounds[i - 47], slot);
	}
	assert.equal(read('entity["artillery-turret/artillery-turret@146.5,-1.5"].artillery_auto_targeting'), readings.artillery);
	assert.equal(read('entity["inserter/burner-inserter@118.5,54.5"].pickup_from_left_lane'), readings.left);
	assert.equal(read('entity["inserter/burner-inserter@118.5,54.5"].pickup_from_right_lane'), readings.right);
	assert.equal(read('entity["loader/express-loader@146.5,69"].loader_filter_mode'), readings.loaderMode);
	assert.equal(read('entity["loader/express-loader@146.5,69"].name_tag'), readings.loader);
	assert.equal(read('entity["wall/stone-wall@6.5,138.5"].name_tag'), readings.wall);
}

// Only after the real observations have been saved. Change the released copy in
// the disposable game, then compare all paths before inspecting any expected ones.
export function challenge(cluster, index, before, remeasure) {
	assert.ok(Number.isSafeInteger(index));
	const result = cluster.lua(2, `
		local surface=game.forces.player.platforms[${index}].surface
		local function at(name,x,y)
			local found=surface.find_entities_filtered{name=name,position={x,y},radius=0.1}
			assert(#found==1, name)
			return found[1]
		end
		local a,b=at("entity-ghost",9.5,-11.5),at("entity-ghost",14.5,-11.5)
		local inv=at("steel-chest",4.5,-11.5).get_inventory(defines.inventory.chest)
		local plant=at("jellystem",147,83)
		assert(a.tags.label=="assembly-a" and #b.item_requests==1)
		assert(inv[47].ammo==7 and inv[48].ammo==3)
		a.tags={}
		b.insert_plan={}
		inv[47].ammo,inv[48].ammo=3,7
		local grown=plant.tick_grown
		plant.tick_grown=grown+1
		assert(plant.tick_grown==grown+1)
		return {tick=game.tick, surface=surface.index}
	`.replace(/\s+/g, " "));
	assert.ok(result.tick, result.error);
	const after = remeasure();
	const changes = new Map();
	differences(before, after, change => changes.set(change.path, change));

	const ghost = x => `entity["entity-ghost/entity-ghost@${x},-11.5/assembling-machine-3"]`;
	const ammo = i => `entity["container/steel-chest@4.5,-11.5"].get_inventory[1].slot[${i}].ammo`;
	const timer = 'entity["plant/jellystem@147,83"].tick_grown';
	const evidence = [];
	function expect(path, status, old, current) {
		const row = changes.get(path);
		assert.equal(row?.status, status, path);
		assert.deepEqual(row.before, old);
		assert.deepEqual(row.after, current);
		evidence.push(row);
	}
	expect(ghost(9.5) + ".tags.label", "missing", ["value", "assembly-a"], null);
	expect(ghost(14.5) + ".item_requests[1].name", "missing", ["value", "productivity-module"], null);
	expect(ammo(47), "changed", ["value", 7], ["value", 3]);
	expect(ammo(48), "changed", ["value", 3], ["value", 7]);
	const tick = before.get(timer)[1];
	expect(timer, "changed", ["value", tick], ["value", tick + 1]);
	const path = ammo(47);
	const failed = new Map([[path, ["unknown", "simulated read failure"]]]);
	const missing = differences(new Map([[path, before.get(path)]]), failed, row => evidence.push(row));
	assert.equal(missing.unknown, 1);
	assert.equal(missing.equal, 0);
	return { ...result, evidence };
}
