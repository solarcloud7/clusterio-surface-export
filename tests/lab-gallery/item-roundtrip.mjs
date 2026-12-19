import assert from "node:assert/strict";

// Read the physical chest through RCON, independently of the export, importer and cargo counters.
// Distinct rounds in two otherwise identical stacks expose swaps that preserve every aggregate.
export function readChest(cluster, host, fixture, seed = false) {
	const { x, y } = fixture.anchors.find(a => a.entity === "steel-chest");
	assert.ok(Number.isFinite(x) && Number.isFinite(y));
	const reply = cluster.lua(host, `
		local surface
		for _,p in pairs(game.forces.player.platforms) do
			if p.valid and p.name=="lab-omnibus-state-v1" then
				assert(not surface, "duplicate platform")
				surface=p.surface
			end
		end
		local x,y=${x},${y}
		local chests=surface.find_entities_filtered{name="steel-chest", area={{x-0.6,y-0.6},{x+0.6,y+0.6}}}
		assert(#chests==1, "expected one fixture chest, found "..#chests)
		local inv=chests[1].get_inventory(defines.inventory.chest)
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
		return {success=true,rows=rows}`.replace(/\s+/g, " "));
	assert.equal(reply.success, true, reply.error);
	assert.ok(Array.isArray(reply.rows) && reply.rows.length, "empty fixture chest");
	if (seed) {
		const grid = Object.values(reply.rows.find(r => r.grid)?.grid ?? {});
		const f = fixture.fingerprint;
		assert.ok(grid.some(e => e.name === "battery-mk2-equipment" && e.quality === f.battQuality &&
			e.energy === f.battEnergy), "expected charged battery");
		assert.ok(grid.some(e => e.name === "energy-shield-mk2-equipment" && e.quality === f.shieldQuality &&
			e.shield === f.shieldValue && e.maxShield === f.shieldMax), "expected charged shield");
		assert.deepEqual(reply.rows.slice(-2).map(r => [r.name, r.quality, r.count, r.rounds]),
			[["firearm-magazine", "rare", 1, 7], ["firearm-magazine", "rare", 1, 3]]);
	}
	return reply.rows;
}
