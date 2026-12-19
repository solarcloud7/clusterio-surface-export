import assert from "node:assert/strict";

// Read the physical chest through RCON, independently of the export, importer and cargo counters.
// Distinct rounds in two otherwise identical stacks expose swaps that preserve every aggregate.
export function chestProbe(seed) {
	return `
		local inv=anchor().get_inventory(defines.inventory.chest)
		if ${seed ? "true" : "false"} then
			for i,ammo in ipairs({3,7}) do
				local s=inv[#inv-i+1]
				assert(not s.valid_for_read, "fixture slot occupied")
				assert(s.set_stack{name="firearm-magazine",quality="rare",count=1})
				s.ammo=ammo
			end
		end
		local rows={}
		for i=1,#inv do
			local s=inv[i]
			if s.valid_for_read then
				local row={slot=i,name=s.name,quality=s.quality.name,count=s.count}
				if s.name=="firearm-magazine" then row.rounds=s.ammo end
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

export function validateChest(rows, fixture, seed) {
	assert.ok(Array.isArray(rows) && rows.length, "empty fixture chest");
	let previous = 0;
	for (const item of rows) {
		assert.ok(Number.isSafeInteger(item?.slot) && item.slot > previous, "missing, duplicate or unordered inventory slot");
		previous = item.slot;
		assert.ok(typeof item.name === "string" && item.name && typeof item.quality === "string" && item.quality,
			"unknown item or quality");
		assert.ok(Number.isSafeInteger(item.count) && item.count > 0, "unknown item count");
		if (item.name === "firearm-magazine") assert.ok(Number.isSafeInteger(item.rounds) && item.rounds > 0, "unknown rounds");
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
	if (seed) {
		const grid = Object.values(rows.find(r => r.name === "power-armor-mk2")?.grid ?? {});
		const f = fixture.fingerprint;
		assert.ok(grid.some(e => e.name === "battery-mk2-equipment" && e.quality === f.battQuality &&
			e.energy === f.battEnergy), "expected charged battery");
		assert.ok(grid.some(e => e.name === "energy-shield-mk2-equipment" && e.quality === f.shieldQuality &&
			e.shield === f.shieldValue && e.maxShield === f.shieldMax), "expected charged shield");
		assert.deepEqual(rows.slice(-2).map(r => [r.name, r.quality, r.count, r.rounds]),
			[["firearm-magazine", "rare", 1, 7], ["firearm-magazine", "rare", 1, 3]]);
	}
}
