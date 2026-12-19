// Print one RCON command for a standalone copy of the previous public archive.
// Never run this as part of verification. A wrong starting world must stay observable.
import assert from "node:assert/strict";
import { loadGalleryManifest, validateGalleryManifest } from "./manifest.mjs";
import { galleryRoster } from "./roster.mjs";

const role = process.argv[2];
assert.ok(["source", "destination"].includes(role), "Expected source or destination");
const manifest = loadGalleryManifest(new URL("../../", import.meta.url));
validateGalleryManifest(manifest);
const { json, hash } = galleryRoster(manifest);
assert.ok(!json.includes("]===]"));
const source = `
	local p
	for _,v in pairs(game.forces.player.platforms) do
		if v.name=="lab-omnibus-state-v1" then assert(not p) p=v end
	end
	local function entity(name,x,y)
		local found=p.surface.find_entities_filtered{name=name,area={{x-0.6,y-0.6},{x+0.6,y+0.6}}}
		assert(#found==1) return found[1]
	end
	local e=entity("burner-inserter",15,1)
	local inv=entity("steel-chest",13,-17).get_inventory(defines.inventory.chest)
	assert(e.pickup_from_left_lane==true and #inv==48 and not inv[47].valid_for_read and not inv[48].valid_for_read)
	for i,rounds in ipairs({7,3}) do
		local s=inv[46+i]
		assert(s.set_stack{name="firearm-magazine",quality="rare",count=1})
		s.ammo=rounds
	end
	e.pickup_from_left_lane=false`;
const destination = "for _,f in pairs(game.forces) do assert(table_size(f.platforms)==0) end";
console.log(`/sc
	assert(not remote.interfaces.surface_export and not storage.source_recovery_journal and not storage.source_recovery_epoch)
	assert(#game.connected_players==0 and script.active_mods.base=="${manifest.engineVersion}")
	local r=helpers.json_to_table([===[${json}]===])
	${role === "source" ? source : destination}
	storage.surface_export_test_roster={schema=r.schema,fixtures=r.fixtures,hash="${hash}",pushed_tick=game.tick}
	game.server_save("lab-gallery-${role}")
	rcon.print("Requested ${role} save with roster ${hash}")`.replace(/[\n\t]+/g, " "));
