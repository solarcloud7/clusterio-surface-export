import assert from "node:assert/strict";
import requirements from "./requirements.json" with { type: "json" };

// Read the physical chest through RCON, independently of the export, importer and cargo counters.
// Distinct rounds in two otherwise identical stacks expose swaps that preserve every aggregate.
export function chestProbe() {
	return `
		local inv=anchor().get_inventory(defines.inventory.chest)
		local rows={}
		for i=1,#inv do
			local s=inv[i]
			if s.valid_for_read then
				local row={slot=i,name=s.name,quality=s.quality.name,count=s.count}
				if s.name=="firearm-magazine" then row.rounds=s.ammo end
				if s.name=="piercing-rounds-magazine" then row.rounds=s.ammo end
				if s.name=="repair-pack" then row.durability=s.durability end
				if s.name=="blueprint" then row.label=s.label row.layout=s.get_blueprint_entities() end
				if s.name=="blueprint-book" then
					local pages=s.get_inventory(defines.inventory.item_main)
					row.pages={}
					for j=1,#pages do
						local page=pages[j]
						if page.valid_for_read then row.pages[#row.pages+1]={slot=j,label=page.label,layout=page.get_blueprint_entities()} end
					end
				end
				if s.name=="deconstruction-planner" then
					row.planner={entities=s.entity_filters,tiles=s.tile_filters,entityMode=s.entity_filter_mode,
						tileMode=s.tile_filter_mode,trees=s.trees_and_rocks_only}
				end
				if s.name=="power-armor-mk2" then
					row.grid={}
					for _,e in ipairs(s.grid.equipment) do
						local eq={name=e.name,quality=e.quality.name}
						if e.name=="battery-mk2-equipment" then eq.energy=e.energy end
						if e.name=="energy-shield-mk2-equipment" then eq.shield=e.shield eq.maxShield=e.max_shield end
						row.grid[e.position.x..","..e.position.y]=eq
					end
				end
				rows[#rows+1]=row
			end
		end
		return rows`;
}

export function validateChest(rows, fixture, source) {
	assert.ok(Array.isArray(rows) && rows.length, "empty fixture chest");
	let previous = 0;
	for (const item of rows) {
		assert.ok(Number.isSafeInteger(item?.slot) && item.slot > previous, "missing, duplicate or unordered inventory slot");
		previous = item.slot;
		assert.ok(typeof item.name === "string" && item.name && typeof item.quality === "string" && item.quality,
			"unknown item or quality");
		assert.ok(Number.isSafeInteger(item.count) && item.count > 0, "unknown item count");
		if (["firearm-magazine", "piercing-rounds-magazine"].includes(item.name)) {
			assert.ok(Number.isSafeInteger(item.rounds) && item.rounds > 0, "unknown rounds");
		}
		if (item.name === "repair-pack") assert.ok(Number.isFinite(item.durability), "unknown durability");
		if (item.name === "blueprint") assert.ok(item.label && item.layout?.length, "unknown layout");
		if (item.name === "blueprint-book") assert.ok(item.pages?.length && item.pages.every(p => p.label && p.layout?.length));
		if (item.name === "deconstruction-planner") assert.ok(item.planner?.entities && item.planner.tiles);
		if (item.name === "power-armor-mk2") {
			assert.ok(item.grid && typeof item.grid === "object" && !Array.isArray(item.grid), "unknown armor grid");
			for (const [position, equipment] of Object.entries(item.grid)) {
				assert.match(position, /^\d+,\d+$/);
				assert.ok(equipment?.name && equipment.quality, "unknown equipment");
				if (equipment.name === "battery-mk2-equipment") assert.ok(Number.isFinite(equipment.energy));
				if (equipment.name === "energy-shield-mk2-equipment") {
					assert.ok(Number.isFinite(equipment.shield) && Number.isFinite(equipment.maxShield));
				}
			}
		}
	}
	if (source) {
		const grid = Object.values(rows.find(r => r.name === "power-armor-mk2")?.grid ?? {});
		const f = fixture.fingerprint;
		assert.ok(grid.some(e => e.name === "battery-mk2-equipment" && e.quality === f.battQuality &&
			e.energy === f.battEnergy), "expected charged battery");
		assert.ok(grid.some(e => e.name === "energy-shield-mk2-equipment" && e.quality === f.shieldQuality &&
			e.shield === f.shieldValue && e.maxShield === f.shieldMax), "expected charged shield");
		assert.deepEqual(rows.map(({ grid: equipment, ...stack }) => stack), requirements.sourceChest,
			"starting chest does not match the saved fixture");
	}
}
