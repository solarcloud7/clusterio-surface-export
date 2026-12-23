import assert from "node:assert/strict";
import { differences, differingMembers } from "./reference-diff.mjs";

function reader(rows) {
	return (path, kind = "value") => {
		const row = rows.get(path);
		assert.equal(row?.[0], kind, path + " absent or unreadable");
		return row[1];
	};
}

// Both bacteria live for one minute, so a slow run can outlast them.
const spoiled = { "copper-bacteria": "copper-ore", "iron-bacteria": "iron-ore" };

// The earlier reading of the same platform. The game clock limits how far its food can have aged since.
// The original and the arrival use different clocks. The resident was read before one and with the other.
export function earlierReading(key, samples, readings) {
	const before = { original: "sourceEarly", twin: "twinEarly", reference: "twin", arrival: "original" }[key];
	if (!before) return;
	const crossed = key === "arrival";
	const [first, last] = crossed ? ["twin", "reference"] : [before, key];
	return { rows: readings[before], tick: samples[before].tick, now: samples[key].tick,
		clock: samples[last].tick - samples[first].tick, crossed };
}

// Every pinned item is still there. Bacteria may be ore only when the elapsed time proves they ran out.
export function checkItems(rows, items, earlier) {
	const read = reader(rows);
	const slots = items.present.map((name, i) =>
		[name, `entity["container/steel-chest@${3.5 + Math.floor(i / 48)},-8.5"].get_inventory[1].slot[${i % 48 + 1}]`]);
	let aged, left;
	if (earlier) {
		const was = reader(earlier.rows);
		left = slot => was(slot + ".spoil_tick") - earlier.tick;
		const ages = slots.filter(([, slot]) => was(slot + ".spoil_tick") && was(slot + ".name") === read(slot + ".name"))
			.map(([, slot]) => left(slot) - (read(slot + ".spoil_tick") - earlier.now));
		assert.ok(ages.length, "No perishable shows the elapsed time");
		aged = Math.max(...ages);
		// Restoring a percentage can move a stack by one tick.
		assert.ok(aged - Math.min(...ages) <= 1, "Perishables aged by different times: " + ages);
		assert.ok(aged <= earlier.clock + 1 && Math.min(...ages) >= (earlier.crossed ? 0 : earlier.clock - 1),
			"Perishables aged " + aged + " ticks, the game clock allows " + earlier.clock);
	}
	for (const [name, slot] of slots) {
		const found = read(slot + ".name");
		if (earlier && spoiled[name] && found === spoiled[name]) {
			if (reader(earlier.rows)(slot + ".name") === name) {
				assert.ok(left(slot) <= aged + 1, slot + " spoiled early: " + left(slot) + " ticks left, " + aged + " passed");
			}
		} else {
			assert.equal(found, name, slot);
			assert.ok(!earlier || !spoiled[name] || left(slot) >= aged - 1, slot + " outlived its time");
		}
		assert.equal(read(slot + ".count"), 1, slot);
		assert.equal(read(slot + ".quality", "reference"), "LuaQualityPrototype[normal]", slot);
		if (name === "blueprint") {
			assert.equal(read(slot + ".label"), "reference-layout", slot);
		} else if (name === "blueprint-book" || read(slot + ".is_item_with_label")) {
			read(slot + ".label", "nil");
		}
	}
}

const within = (row, least, most) => row.after[1] - row.before?.[1] >= least && row.after[1] - row.before?.[1] <= most;
// What may differ although it has to be kept, each with its limit. The ledger holds the reasons.
const accepted = {
	"LuaSpacePlatform.name": row => row.after[1] === row.before?.[1] + " #1",
	"LuaArithmeticCombinatorControlBehavior.parameters": row =>
		row.status === "added" && row.path.endsWith(".first_constant") && row.after[1] === 0,
	"LuaBurner.remaining_burning_fuel": row => row.path.startsWith('entity["inserter/burner-inserter@') && within(row, -14000, 0),
	// wrongTimes limits how long food aged. Transfer checks compare charge before the ship runs again.
	"LuaItemStack.spoil_percent": row => row.seenBeforeTransfer && within(row, 0, 1),
	"LuaItemStack.name": row => spoiled[row.before?.[1]] === row.after[1],
	"LuaEntity.energy": row => row.seenBeforeTransfer && row.path.startsWith('entity["accumulator/') && row.after[1] >= row.before?.[1],
	"LuaEntity.status": row => row.path.startsWith('entity["accumulator/'),
	"LuaEntity.orientation": row => row.path.startsWith('entity["fish/'),
	// Only a test ship has this under its foundation.
	"LuaTile.hidden_tile": row => row.before?.[1] === "tutorial-grid" && row.after[1] === "empty-space",
	entity: row => row.status === "added" && /^entity\["[^"]*demolisher[^"]*trail[^"]*"\]$/.test(row.path),
};
// The game lists a demolisher's segments only where the map is generated, so a slower computer lists fewer.
// The owner set creatures aside for phase 2 (2026-12-22). A value read on both sides still has to match.
const unlisted = row => /^entity\["segment(ed-unit)?\/[^"]*demolisher[^"]*"\](\.segmented_unit|$)/.test(row.path) &&
	!(row.before?.[0] === "value" && row.after?.[0] === "value");
const clock = /\.(tick_grown|character_corpse_tick_of_death|spoil_tick)$/;

// These are ticks of two games with different clocks. The time left may only shrink, by no more than what passed.
export function wrongTimes(before, after, ticks) {
	return [...before].flatMap(([path, was]) => {
		if (!clock.test(path) || was[0] !== "value" || !was[1]) return [];
		const name = path.replace(clock, ".name"), now = after.get(path);
		if (spoiled[before.get(name)?.[1]] && before.get(name)[1] !== after.get(name)?.[1]) return [];
		const aged = (was[1] - ticks.original) - (now?.[1] - ticks.arrival);
		return aged >= 0 && aged <= ticks.passed + 1 ? [] : [{ member: "time left", path, before: was, after: now, aged }];
	});
}

// Everything has to match. Returns each difference that neither a ruling nor a limit above explains.
// On the resident ship both readings use one clock, and only rulings about natural drift apply.
export function unexplained(changes, rulings, resident = false) {
	if (resident) rulings = new Map([...rulings].filter(([, ruling]) => ruling.residentDrift));
	const open = differingMembers(changes, rulings).filter(group => !group.ruling || group.ruling === "track");
	const ore = changes.filter(r => r.member === "LuaItemStack.name" && r.before && spoiled[r.before[1]] === r.after?.[1]);
	return open.flatMap(({ member, rows }) => rows.filter(row => {
		// A table that grew or shrank has its own row for the entry that did it.
		if (row.before?.[0] === "table" && row.after?.[0] === "table") return false;
		if (unlisted(row)) return false;
		if (!resident && row.before && row.after && clock.test(row.path)) return false;
		if (row.status !== "added" && (!row.before || !row.after)) return true;
		if (member === "LuaInventory.weight") return !ore.some(r => r.path.startsWith(row.path.slice(0, -".weight".length)));
		return !accepted[member]?.(row);
	}).map(row => ({ member, path: row.path, before: row.before, after: row.after })));
}

// The fixture is a set of non-default witnesses, never the input to differences().
export function checkFixture(rows, { items, readings }, earlier) {
	const read = reader(rows);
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
	checkItems(rows, items, earlier);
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
