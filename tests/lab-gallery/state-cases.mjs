import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { settled, waitForOwnership } from "./transfer-ownership.mjs";
import { refuseNext } from "./item-loss.mjs";
import { history } from "./preservation.mjs";

const probe = readFileSync(new URL("state-cases.lua", import.meta.url), "utf8").replace(/^\s*--.*$/gm, "").replace(/\s+/g, " ");

// The destination already has a list named gallery-shared, used by a combinator of its own. The ship's
// list of that name asks for 4321 wood and the destination's for 8765. The other two names are new there.
const resident = (cluster, create = false) => {
	const read = cluster.lua(2, `local f=game.forces.player if ${create} then
		for _,name in pairs{"gallery-shared","gallery-requests","gallery-signals"} do assert(not f.get_logistic_group(name),name) end
		local s=game.surfaces.nauvis local at=assert(s.find_non_colliding_position("constant-combinator",{0,0},200,1))
		local e=assert(s.create_entity{name="constant-combinator",position=at,force="player"}) e.name_tag="gallery-resident"
		e.get_or_create_control_behavior().add_section("gallery-shared").set_slot(1,{value={type="item",name="wood",quality="normal",comparator="="},min=8765}) end
		local list for _,x in pairs(game.get_entity_by_tag("gallery-resident").get_control_behavior().sections) do
		if x.group=="gallery-shared" then local v=x.get_slot(1) list=x.filters_count.." "..v.value.name.." "..v.min end end
		return {list=list,requests=f.get_logistic_group("gallery-requests")~=nil,signals=f.get_logistic_group("gallery-signals")~=nil}`.replace(/\s+/g, " "));
	assert.equal(typeof read.list, "string", read.error);
	return read;
};

function prepareState(cluster, pin, record) {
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
	// The game keeps a cancelled request until the platform leaves, then empties its slot.
	const travel = cluster.lua(1, `local p for _,x in pairs(game.forces.player.platforms) do if x.name=="gallery-preservation" then p=x end end
		local g=p.surface.find_entities_filtered{name="entity-ghost",ghost_name="transport-belt"} assert(#g==1 and g[1].destroy())
		p.space_location="vulcanus" p.space_location="nauvis" return {at=p.space_location.name}`.replace(/\s+/g, " "));
	assert.equal(travel.at, "nauvis", travel.error);
	const before = read(1);
	const proof = { armed, before, destination, residents: { before: resident(cluster, true) } };
	record(proof);
	checkState(proof, pin, true);
	return { proof, read };
}

// Generators are the only power here. A transfer stops them, so nothing feeds the copy's beacons while
// it is built. The biochamber holds 8,889 J without its beacons. Offline the plant then took only 114
// sulfur. No real transfer has lost any. One record per tick and the walls slow the rebuild, as a large
// ship does. The first three combinators remember what a constant combinator gave them before it was removed:
// two keep each other on, and one adds up everything it was sent. The other three stay empty as long as the
// belt they read is never seen empty and the selector never passes its input on to the one that adds up.
// The idle machine keeps its recipe and its one plate only if its circuit never goes quiet for it.
// The hub never stops, even on a locked ship. In the last transfer the parts for two open orders, a planned inserter
// with its part, and a landing pad that wants all the tungsten, turn up just after the lock. The parts go straight
// into slots, because an insert obeys the closed storage. The hub may only place the inserter, which then has to
// arrive. The arrived ship does the rest. Cargo needs about 500 ticks to reach the planet.
// The reactor without fuel is hot and its pipes are cold when a transfer starts. The heat flows from machine to
// machine while the ship is read one entity per tick, and none may be gained or lost. The furnace is in the middle
// of a craft and has collected a quarter of a free item. Its input has room for the plates that the craft has taken.
// The second furnace is full, so they have no room there. The recycler is blocked with more than a stack of each product.
// The research of this world gives one free steel plate for each full bar of bonus. The second furnace starts with an
// empty bar, because a free one during the trip would count as five more iron plates.
// The recycler's craft has rolled rare, which a new one would do only by chance. Its bonus is a fraction that the game's
// JSON changes in the last digit, so it is read as text that shows every digit.
// A piece of wood lies where two decimals cannot say it, and the recycler has dropped one concrete.
const generatorShip = "gallery-beacons";
const beaconProbe = `
	local p for _,x in pairs(game.forces.player.platforms) do if x.name=="${generatorShip}" then assert(not p) p=x end end
	if create then assert(not p)
		p=game.forces.player.create_space_platform{name="${generatorShip}",planet="nauvis",starter_pack="space-platform-starter-pack"}
		p.apply_starter_pack()
		local tiles={} for x=4,30 do for y=-10,10 do tiles[#tiles+1]={name="space-platform-foundation",position={x,y}} end end
		for x=31,58 do for y=-3,3 do tiles[#tiles+1]={name="space-platform-foundation",position={x,y}} end end
		p.surface.set_tiles(tiles)
	end
	local s=p.surface
	local function at(n,x,y) if create then return assert(s.create_entity{name=n,position={x,y},force="player"}) end
		local f=s.find_entities_filtered{name=n,position={x,y},radius=0.5} assert(#f==1,"missing "..n) return f[1] end
	local beacons,generators={},{}
	for i=1,4 do beacons[i]=at("beacon",15.5,i*3-7.5) generators[i]=at("burner-generator",i%2*4+23.5,i>2 and 5.5 or -5.5) end
	local chamber,plant=at("biochamber",11.5,0.5),at("cryogenic-plant",20.5,0.5)
	local memory={at("decider-combinator",5.5,7),at("decider-combinator",7.5,7),at("arithmetic-combinator",9.5,7),
		at("decider-combinator",14.5,8),at("selector-combinator",16.5,8),at("arithmetic-combinator",18.5,8)}
	local belt,chooser,maker=at("transport-belt",12.5,8.5),at("decider-combinator",9.5,4),at("assembling-machine-1",8.5,-4.5)
	local swapped,switch=at("assembling-machine-3",5.5,-4.5),at("power-switch",12,5)
	local reactor=at("nuclear-reactor",35.5,0.5) local degrees=10*reactor.temperature
	for x=38.5,57.5 do degrees=degrees+at("heat-pipe",x,0.5).temperature end
	local furnace=at("stone-furnace",41,-2) if create then furnace.insert{name="coal",count=50} furnace.insert{name="iron-plate",count=60} end
	local full=at("stone-furnace",44,-2)
	local recycler=create and s.create_entity{name="recycler",position={48,-2},direction=defines.direction.east,force="player"} or at("recycler",48,-2)
	if create then full.insert{name="coal",count=50} full.insert{name="iron-plate",count=60} recycler.insert{name="nuclear-reactor",count=3}
		script.on_nth_tick(1,function() recycler.energy=1000000
			if recycler.is_crafting() and recycler.crafting_progress<0.98 then recycler.crafting_progress=0.99 end
			if recycler.products_finished>0 and recycler.crafting_progress==1 then recycler.result_quality="rare" recycler.bonus_progress=59/60 script.on_nth_tick(1,nil) end end) end
	local function holds(e,what,item) return e.get_inventory(defines.inventory[what]).get_item_count(item) end
	local plates=holds(full,"crafter_input","iron-plate")+5*holds(full,"crafter_output","steel-plate")+(full.is_crafting() and 5 or 0)
	local recycled={"nuclear-reactor "..holds(recycler,"crafter_input","nuclear-reactor")+(recycler.is_crafting() and 1 or 0)}
	for _,name in ipairs{"concrete","steel-plate","advanced-circuit","copper-plate"} do recycled[#recycled+1]=name.." "..holds(recycler,"crafter_output",name) end
	if create then
		s.create_entity{name="entity-ghost",inner_name="stone-wall",position={11.5,-4.5},force="player"} switch.power_switch_state=false
		swapped.disabled_by_script=true
		s.create_entity{name="item-request-proxy",target=swapped,position=swapped.position,force="player",modules={{id={name="speed-module"},
			items={in_inventory={{inventory=defines.inventory.crafter_modules,stack=0,count=1}}}}}}
		local old=at("assembling-machine-1",5.5,-0.5) old.disabled_by_script=true old.set_recipe("iron-gear-wheel")
		old.get_inventory(defines.inventory.crafter_input).insert{name="iron-plate",count=1}
		assert(old.order_upgrade{target="assembling-machine-2",force="player"})
		assert(p.hub.insert{name="tungsten-plate",count=100}==100)
		assert(s.create_entity{name="item-on-ground",position={29.65234375,9.6953125},stack={name="wood",count=1}})
	end
	local loose={} for _,e in pairs(s.find_entities_filtered{type="item-entity"}) do
		loose[#loose+1]=string.format("%s %.8f %.8f",e.stack.name,e.position.x,e.position.y) end table.sort(loose)
	local built=s.find_entities_filtered{type="assembling-machine",position={5.5,-0.5},radius=0.5}[1]
	local hub=p.hub.get_inventory(defines.inventory.hub_main)
	local work={built and built.name.." "..built.get_inventory(defines.inventory.crafter_input).get_item_count("iron-plate") or "no machine",
		"returned "..hub.get_item_count("assembling-machine-1"),"modules "..swapped.get_module_inventory().get_item_count("speed-module"),
		"unused "..hub.get_item_count("assembling-machine-2")+hub.get_item_count("speed-module")+hub.get_item_count("inserter"),
		"tungsten "..hub.get_item_count("tungsten-plate"),"placed "..#s.find_entities_filtered{name="inserter",position={8.5,-0.5},radius=0.1},
		"planned "..#s.find_entities_filtered{ghost_name="stone-wall",position={11.5,-4.5},radius=0.1}}
	local input=plant.get_inventory(defines.inventory.crafter_input)
	if create then
		for x=4,30 do for y=-10,-9 do s.create_entity{name="stone-wall",position={x,y},force="player"} end end
		for i=1,4 do beacons[i].get_module_inventory().insert{name="speed-module-3",count=2,quality="legendary"} generators[i].burner.inventory.insert{name="coal",count=50} end
		chamber.disabled_by_script=true plant.disabled_by_script=true
		plant.set_recipe("sulfuric-acid") input.insert{name="sulfur",count=169}
		chamber.burner.currently_burning={name="nutrients"} chamber.burner.remaining_burning_fuel=1000000 chamber.burner.heat=46000
		local w=defines.wire_connector_id
		local function wire(a,from,b,to) assert(a.get_wire_connector(from,true).connect_to(b.get_wire_connector(to,true))) end
		local on,each={type="virtual",name="signal-S"},{type="virtual",name="signal-each"}
		for i=1,2 do memory[i].get_or_create_control_behavior().parameters={conditions={{first_signal=on,comparator=">",constant=0}},outputs={{signal=on,copy_count_from_input=false}}}
			wire(memory[i],w.combinator_output_red,memory[3-i],w.combinator_input_red) end
		wire(switch,w.circuit_red,memory[1],w.combinator_output_red) local turns=switch.get_or_create_control_behavior()
		turns.circuit_enable_disable=true turns.circuit_condition={first_signal=on,comparator=">",constant=0}
		for _,i in pairs{3,6} do
			memory[i].get_or_create_control_behavior().parameters={first_signal=each,second_constant=0,operation="+",output_signal=each}
			wire(memory[i],w.combinator_output_green,memory[i],w.combinator_input_green) end
		local reads=belt.get_or_create_control_behavior() reads.read_contents=true belt.health=75
		reads.read_contents_mode=defines.control_behavior.transport_belt.content_read_mode.hold
		for line=1,2 do for i=1,4 do assert(belt.get_transport_line(line).insert_at(i/4-0.1,{name="iron-plate",count=1})) end end
		memory[5].get_or_create_control_behavior().parameters={operation="select",select_max=true,index_constant=5}
		for _,i in pairs{4,5} do wire(belt,w.circuit_red,memory[i],w.combinator_input_red) end
		wire(memory[4],w.combinator_output_green,memory[4],w.combinator_input_green) wire(memory[5],w.combinator_output_red,memory[6],w.combinator_input_red)
		chooser.get_or_create_control_behavior().parameters={conditions={{first_signal={type="item",name="iron-plate"},comparator=">",constant=0}},
			outputs={{signal=on,copy_count_from_input=false},{signal={type="item",name="iron-gear-wheel"},copy_count_from_input=false}}}
		wire(belt,w.circuit_red,chooser,w.combinator_input_red) wire(chooser,w.combinator_output_green,chooser,w.combinator_input_green)
		wire(maker,w.circuit_green,chooser,w.combinator_output_green) maker.get_or_create_control_behavior().circuit_set_recipe=true
		local start=at("constant-combinator",7.5,4.5) local slots=start.get_or_create_control_behavior().sections[1]
		slots.set_slot(1,{value={type="virtual",name="signal-S",quality="normal"},min=1}) slots.set_slot(2,{value={type="item",name="wood",quality="rare"},min=8})
		wire(start,w.circuit_red,memory[1],w.combinator_input_red) wire(start,w.circuit_green,memory[3],w.combinator_input_green)
	end
	local working=0 for i=1,4 do if beacons[i].status==defines.entity_status.working then working=working+1 end end
	local held={} for i=1,6 do local rows={} for _,r in pairs(memory[i].get_control_behavior().signals_last_tick or {}) do
		rows[#rows+1]=r.signal.name.." "..(r.signal.quality or "normal").." "..r.count end table.sort(rows) held[i]=table.concat(rows,", ") end
	held[7]="belt "..memory[4].get_signal({type="item",name="iron-plate"},defines.wire_connector_id.combinator_input_red).." health "..belt.health
	local recipe=maker.get_recipe() held[8]=(recipe and recipe.name or "no recipe").." "..maker.get_inventory(defines.inventory.crafter_input).get_item_count("iron-plate")
		.." "..tostring(maker.get_control_behavior().circuit_set_recipe) held[9]="switch "..tostring(switch.power_switch_state)
	return {index=p.index,tick=game.tick,working=working,heat=chamber.burner.heat,sulfur=input.get_item_count("sulfur"),memory=held,work=work,degrees=degrees,reactor=reactor.temperature,bonus=furnace.bonus_progress,
		plates=plates,loose=loose,recycled=recycled,blocked=recycler.crafting_progress==1,rolled=recycler.result_quality and recycler.result_quality.name,fraction=string.format("%a",recycler.bonus_progress)}`.replace(/\s+/g, " ");

// A reactor holds ten times the heat of a pipe for each degree.
const reactorHeat = 10 * 900 + 20 * 15;
const heatUp = `for _,p in pairs(game.forces.player.platforms) do if p.name=="${generatorShip}" then
	for _,e in pairs(p.surface.find_entities_filtered{name={"nuclear-reactor","heat-pipe"}}) do e.temperature=e.name=="nuclear-reactor" and 900 or 15 end
	local f=p.surface.find_entity("stone-furnace",{41,-2}) f.insert{name="iron-plate",count=100}
	f.get_inventory(defines.inventory.crafter_input)[1].count=60 f.bonus_progress=0.25
	local g=p.surface.find_entity("stone-furnace",{44,-2}) local input=g.get_inventory(defines.inventory.crafter_input)
	g.get_inventory(defines.inventory.crafter_output).clear() repeat until input.insert{name="iron-plate",count=1000}==0 g.crafting_progress=0.05 g.bonus_progress=0
	return {ok=f.is_crafting() and f.bonus_progress==0.25 and g.is_crafting(),plates=input[1].count+5} end end`.replace(/\s+/g, " ");

const busyHub = `
	local p for _,x in pairs(game.forces.player.platforms) do if x.name=="${generatorShip}" then p=x end end
	local n=game.surfaces.nauvis assert(#n.find_entities_filtered{type="cargo-landing-pad"}==0)
	local at=assert(n.find_non_colliding_position("cargo-landing-pad",{0,0},200,1))
	local pad=assert(n.create_entity{name="cargo-landing-pad",position=at,force="player"}) game.speed=4
	local index,surface=p.index,p.surface.index
	script.on_nth_tick(1,function() local lock=(storage.locked_platforms or {})[index] if not lock then return end
		local busy=storage.sx_gallery_hub
		if busy then for _,job in pairs(storage.async_jobs or {}) do if job.completion_stage=="belt_capture" then
			script.on_nth_tick(1,nil) local _,wall=p.surface.find_entities_filtered{ghost_name="stone-wall"}[1].revive() busy.during=wall and wall.name end end return end
		local hub=p.hub.get_inventory(defines.inventory.hub_main)
		for i,name in pairs{"assembling-machine-2","speed-module","inserter"} do assert(hub[#hub-i].count==0 and hub[#hub-i].set_stack{name=name,count=1}) end
		p.surface.create_entity{name="entity-ghost",inner_name="inserter",position={8.5,-0.5},force="player"}
		pad.get_logistic_point()[1].sections[1].set_slot(1,{value={type="item",name="tungsten-plate",quality="normal"},min=100})
		storage.sx_gallery_hub={late=game.tick-lock.locked_tick,tick=game.tick} end)
	script.on_event(defines.events.on_pre_surface_deleted,function(e) local h=storage.sx_gallery_hub if h and e.surface_index==surface then h.locked=game.tick-h.tick end end)
	return {ok=true}`.replace(/\s+/g, " ");
const planetCargo = `
	local n=0 for _,s in pairs(game.surfaces) do for _,e in pairs(s.find_entities_filtered{type={"cargo-pod","cargo-landing-pad"}}) do
		for i=1,e.get_max_inventory_index() do local v=e.get_inventory(i) if v then n=n+v.get_item_count("tungsten-plate") end end end end
	local pad=game.surfaces.nauvis.find_entities_filtered{type="cargo-landing-pad"}[1]
	local h=storage.sx_gallery_hub storage.sx_gallery_hub=nil game.speed=1 script.on_event(defines.events.on_pre_surface_deleted,nil)
	return {late=h.late,during=h.during,locked=h.locked,planet=n,gone=pad.destroy()}`.replace(/\s+/g, " ");

async function exerciseBeacons(cluster, destinationId, save) {
	const read = (host, create = false) => cluster.lua(host, `local create=${create} ` + beaconProbe);
	const proof = { armed: read(1, true) };
	save(proof);
	const started = cluster.lua(1, `local p for _,x in pairs(game.forces.player.platforms) do if x.name=="${generatorShip}" then p=x end end
		local latch=p.surface.find_entity("decider-combinator",{14.5,8}) local on={type="virtual",name="signal-S"}
		latch.get_or_create_control_behavior().parameters={outputs={{signal=on,copy_count_from_input=false}},conditions={
			{first_signal={type="item",name="iron-plate"},comparator="<",constant=1},{first_signal=on,comparator=">",constant=0,compare_type="or"}}}
		local rules=p.surface.find_entity("decider-combinator",{9.5,4}).get_control_behavior() local hold=rules.parameters
		hold.conditions[2]={first_signal=on,comparator=">",constant=0,compare_type="and"} rules.parameters=hold
		assert(p.surface.find_entity("assembling-machine-1",{8.5,-4.5}).get_inventory(defines.inventory.crafter_input).insert{name="iron-plate",count=1}==1)
		local c=p.surface.find_entities_filtered{name="constant-combinator"} return {ok=#c==1 and c[1].destroy()}`.replace(/\s+/g, " "));
	assert.equal(started.ok, true, started.error);
	for (let tries = 0; !(proof.before = read(1)).blocked && tries < 50; tries++) await cluster.sleep(100);
	const { index } = proof.before;
	const transfer = async (name, rollback) => {
		const ready = cluster.lua(1, heatUp);
		assert.equal(ready.ok, true, ready.error);
		const result = await cluster.transfer(1, index, destinationId, name);
		const row = { plates: ready.plates, mismatch: result.validation_result?.mismatchDetails };
		proof[rollback ? "refused" : "moved"] = row;
		save(proof);
		row.ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index, name: generatorShip, result, rollback });
		// Circuits continue a few ticks after the ship runs again.
		await new Promise(done => setTimeout(done, 500));
		row.after = read(rollback ? 1 : 2);
		save(proof);
	};
	const configure = (host, settings) => assert.equal(cluster.lua(host, `remote.call("surface_export","configure",{${settings}}) return {ok=true}`).ok, true);
	try {
		configure(1, "batch_size=1");
		configure(2, "batch_size=1");
		refuseNext(cluster, 2);
		await transfer("beacons-refused", true);
		const busy = cluster.lua(1, busyHub);
		assert.equal(busy.ok, true, busy.error);
		await transfer("beacons-moved", false);
		proof.moved.hub = cluster.lua(1, planetCargo);
		save(proof);
	} finally {
		configure(1, "batch_size=50");
		configure(2, "batch_size=50");
		refuseNext(cluster, 2, false);
	}
}

export async function exerciseState(cluster, destinationId, pin, record) {
	const { proof, read } = prepareState(cluster, pin, record);
	const { before } = proof;
	await exerciseBeacons(cluster, destinationId, beacons => { proof.beacons = beacons; record(proof); });
	const start = performance.now();
	const result = await cluster.transfer(1, before.index, destinationId, "state-cases");
	proof.residents.after = resident(cluster);
	record(proof);
	assert.equal(result.validation_success, true, result.validation_result?.mismatchDetails);
	proof.writes = result.validation_result.exportStringWrites;
	proof.ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index: before.index,
		name: "gallery-preservation", result });
	proof.transferMs = Math.round(performance.now() - start);
	proof.after = read(2);
	// A second reading gives the charging rate. The receipt gives the tick the platform was released.
	proof.power = cluster.lua(2, `local r=storage.surface_export_transfer_receipts.destination_live.records["${proof.ownership.transfer}"]
		local p=game.forces.player.platforms[r.platform_index] local a=p.surface.find_entities_filtered{name="accumulator"} assert(#a==1)
		return {released=r.tick,tick=game.tick,charge=a[1].energy}`.replace(/\s+/g, " "));
	record(proof);
	checkState(proof, pin);
	return proof;
}

// The destination locks the place and is told to park the next arrival there (see recovery.lua). It refuses before a copy
// exists, so there is no import report to wait for. The refused upload keeps the reason.
const lockedPlace = "solar-system-edge";
async function refuseLockedPlace(cluster, destinationId, index) {
	const name = "gallery-preservation";
	const places = () => cluster.lua(2, 'return helpers.json_to_table(remote.call("surface_export","space_locations"))').locations;
	const armed = cluster.lua(2, `game.forces.player.lock_space_location("${lockedPlace}") storage.sx_gallery_place={name="${lockedPlace}",count=0} return {ok=true}`);
	assert.equal(armed.ok, true, armed.error);
	const before = places();
	const job = cluster.rcon(1, `/transfer-platform ${index} ${destinationId}`).match(/Export queued: ([\w.-]+)\s*$/m)?.[1];
	assert.ok(job, "The export was not accepted");
	const deadline = Date.now() + 120000;
	let refused;
	while (!(refused = cluster.lua(2, `for _,r in pairs(storage.import_sessions.records) do
		if r.state=="rejected" and r.operation_id:sub(-${job.length + 1})==":${job}" then return {transfer=r.operation_id,reason=r.error} end end
		return {}`.replace(/\s+/g, " "))).transfer) {
		if (Date.now() >= deadline) throw new Error(`The destination did not refuse ${job}. ${refused.error ?? ""}`);
		await cluster.sleep(500);
	}
	const ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index, name,
		result: { platform_name: name, transfer_id: refused.transfer, validation_success: false }, rollback: true });
	const { count } = cluster.lua(2, "local f=storage.sx_gallery_place storage.sx_gallery_place=nil return f");
	return { reason: refused.reason, count, ownership, places: { before, after: places() } };
}

const ghosts = [{ field: "ghost_a_requests", x: 9.5 }, { field: "ghost_b_requests", x: 14.5 }];

export async function exerciseStateRefusals(cluster, destinationId, pin, record, step) {
	const { proof, read } = prepareState(cluster, pin, record);
	const index = proof.before.index;
	const armed = cluster.lua(1, 'storage.sx_omit_loader_tag=0 return {unit=game.get_entity_by_tag("fixture-loader").unit_number}');
	assert.ok(Number.isSafeInteger(armed.unit), armed.error);
	try {
		await assert.rejects(cluster.transfer(1, index, destinationId, "missing-source-tag"), error => {
			assert.equal(error.diagnosis?.stage, "export", error.message);
			proof.sourceRefusal = { ...error.diagnosis, unit: armed.unit };
			return true;
		});
	} finally {
		const check = cluster.lua(1, 'local n=storage.sx_omit_loader_tag storage.sx_omit_loader_tag=nil return {n=n,unit=game.get_entity_by_tag("fixture-loader").unit_number}');
		if (proof.sourceRefusal) proof.sourceRefusal.after = check;
	}
	record(proof);
	checkSourceRefusal(proof);
	step("refusal.sourceTag", true, proof.sourceRefusal.reason + ", original tag owner retained and unlocked");
	const used = new Set();
	for (const { field, key, name, transfer } of losses) {
		assert.equal(cluster.lua(2, `storage.${key}={count=0} return {ok=true}`).ok, true);
		const lost = await cluster.transfer(1, index, destinationId, transfer);
		proof[field] = { ownership: await waitForOwnership(cluster, { source: 1, destination: 2, index,
			name: "gallery-preservation", result: lost, rollback: true }), original: read(1),
		available: lost.validation_result.measurementAvailable, stage: lost.validation_result.failedStage,
		mismatch: lost.validation_result.mismatchDetails,
		fault: cluster.lua(2, `local f=storage.${key} storage.${key}=nil f.left=0
				for _,p in pairs(game.forces.player.platforms) do if p.name:find("gallery-preservation",1,true) then f.left=f.left+1 end end
				return f`.replace(/\s+/g, " ")) };
		record(proof);
		checkLossRefusal(proof, field, pin, used);
		step("refusal." + name, true, proof[field].mismatch + ", source unchanged and unlocked, copy discarded");
	}
	proof.refusals = [];
	for (const { field, x } of ghosts) {
		for (const host of [1, 2]) {
			const armed = cluster.lua(host, `storage.sx_gallery_ghost={count=0${host === 2 ? ",x=" + x : ""}} return {ok=true}`);
			assert.equal(armed.ok, true, armed.error);
		}
		const result = await cluster.transfer(1, index, destinationId, field);
		const ownership = await waitForOwnership(cluster, { source: 1, destination: 2, index,
			name: "gallery-preservation", result, rollback: true });
		const trace = host => cluster.lua(host, "local f=storage.sx_gallery_ghost storage.sx_gallery_ghost=nil return f");
		const validation = result.validation_result;
		const row = { field, ownership, original: read(1), sourceCount: trace(1).count, fault: trace(2),
			available: validation.measurementAvailable, stage: validation.failedStage, mismatch: validation.mismatchDetails };
		proof.refusals.push(row);
		record(proof);
		checkGhostRefusal(proof, proof.refusals.length - 1, pin, used);
		step("refusal." + field, true, row.mismatch + ", source unchanged and unlocked, copy discarded");
	}
	proof.placeRefusal = await refuseLockedPlace(cluster, destinationId, index);
	proof.placeRefusal.original = read(1);
	record(proof);
	checkPlaceRefusal(proof, pin, used);
	step("refusal.lockedPlace", true, proof.placeRefusal.reason + " Source unchanged and unlocked, the same places unlocked");
	proof.residents.after = resident(cluster);
	record(proof);
	checkResidents(proof, false);
	step("refusal.sharedLists", true, "destination list unchanged and no list of the refused ship left behind");
}

function checkRequests(items, expected) {
	const requests = items.map(({ name, quality, count }) => {
		assert.equal(typeof name, "string");
		assert.equal(typeof quality, "string");
		assert.ok(Number.isSafeInteger(count) && count > 0);
		return `${name}/${quality}x${count}`;
	});
	assert.equal(requests.sort().join(","), expected);
}

function checkGhostRefusal(proof, index, pin, used) {
	const row = proof.refusals[index];
	const { ownership, fault } = row;
	const { field, x } = ghosts[index];
	const peer = expectedState[ghosts[1 - index].field];
	assert.equal(row.field, field);
	assert.equal(row.sourceCount, 0);
	assert.ok(Number.isSafeInteger(fault.id) && fault.id > 0);
	assert.equal(fault.x, x);
	assert.equal(fault.count, 1);
	checkRequests(fault.before, expectedState[field][2]);
	assert.equal(fault.after, 0);
	assert.equal(fault.peerPlan, peer[1]);
	checkRequests(fault.peer, peer[2]);
	assert.equal(row.stage, "entities");
	assert.equal(row.available, true);
	assert.equal(row.mismatch, `planned assembling-machine-3 at (${x}, 7.5) differs in its number of requested items: original ${fault.before.length}, copy 0`);
	assert.ok(ownership.source === 1 && ownership.destination === 2 && ownership.index === proof.before.index &&
		settled(ownership, true), "Ghost refusal did not restore ownership");
	assert.ok(typeof ownership.transfer === "string" && ownership.transfer && !used.has(ownership.transfer));
	used.add(ownership.transfer);
	checkState({ ...proof, before: row.original }, pin, true);
	const previous = proof.refusals[index - 1];
	if (previous) assert.notEqual(fault.id, previous.fault.id);
	assert.ok(row.original.tick > (previous ? previous.original : proof.before).tick, "Missing fresh source reading");
}

// A transfer never writes a list the destination already has. A refused one takes its own lists back.
function checkResidents({ residents }, arrived) {
	assert.deepEqual(residents?.before, { list: "1 wood 8765", requests: false, signals: false });
	assert.equal(typeof residents.after?.list, "string", "Missing destination list");
	if (residents.after.list !== residents.before.list) {
		throw new StateMismatch("shared_list", residents.before.list, residents.after.list, "in the destination world");
	}
	assert.deepEqual([residents.after.requests, residents.after.signals], [arrived, arrived], "The ship's own lists");
}

function checkLossRefusal(proof, field, pin, used) {
	const { before, after, refusal, stage } = losses.find(l => l.field === field);
	const { mismatch, fault } = proof[field] ?? {};
	assert.deepEqual(fault, { count: 1, before, after, left: 0 }, "The copy was not altered once and discarded");
	assert.match(mismatch, refusal);
	checkProtected(proof, proof[field], pin, used, stage);
}

// A transfer never unlocks a place on the destination, also when it is refused.
function checkPlaceRefusal(proof, pin, used) {
	const { reason, count, places } = proof.placeRefusal ?? {};
	assert.equal(count, 1, "The arrival place was not asked for once");
	assert.equal(reason, `The place '${lockedPlace}' is not unlocked on the destination server. Choose another place to arrive at.`);
	assert.deepEqual(places.before.find(p => p.name === lockedPlace), { name: lockedPlace, unlocked: false, planet: false });
	assert.deepEqual(places.after, places.before, "The refused transfer changed the unlocked places");
	checkReturned(proof, proof.placeRefusal, pin, used);
}

function checkProtected(proof, row, pin, used, stage = "entities") {
	assert.equal(row.stage, stage);
	assert.equal(row.available, true);
	checkReturned(proof, row, pin, used);
}

// The refused transfer left the original as it was, unlocked, with no copy.
function checkReturned(proof, { ownership, original }, pin, used) {
	assert.ok(ownership.source === 1 && ownership.destination === 2 && ownership.index === proof.before.index &&
		settled(ownership, true), "The refusal did not restore ownership");
	assert.ok(typeof ownership.transfer === "string" && ownership.transfer && !used.has(ownership.transfer));
	used.add(ownership.transfer);
	checkState({ ...proof, before: original }, pin, true);
	assert.ok(original.tick > proof.before.tick, "Missing fresh source reading");
}

function checkSourceRefusal(proof) {
	const row = proof.sourceRefusal;
	assert.ok(Number.isSafeInteger(row?.unit) && row.unit > 0, "Missing tag owner");
	assert.equal(row.stage, "export");
	assert.equal(row.index, proof.before.index);
	assert.equal(row.source, 1);
	assert.equal(row.present, true);
	assert.equal(row.locked, false);
	assert.match(row.reason, /^The name tag of turbo-loader at \(-?\d+\.\d, -?\d+\.\d\) was not saved as it is on the original\. Send the ship again\.$/);
	assert.deepEqual(row.after, { n: 1, unit: row.unit });
}

export function checkStateRefusals(proof, pin, used) {
	checkState(proof, pin, true);
	checkSourceRefusal(proof);
	checkResidents(proof, false);
	for (const { field } of losses) checkLossRefusal(proof, field, pin, used);
	checkPlaceRefusal(proof, pin, used);
	assert.equal(proof.refusals.length, ghosts.length);
	for (const i of ghosts.keys()) checkGhostRefusal(proof, i, pin, used);
}

export const expectedState = {
	hub_requests: "section  x1 true, section  x2 true, 1 iron-plate normal = 100 200 nauvis all 50, 3 copper-plate rare = 5 none any default default, "
		+ "section gallery-requests x1 true, 1 stone normal = 7 none any default default, "
		+ "section gallery-shared x1 true, 1 wood normal = 4321 none any default default",
	signals: [false, "section  x1 true, 1 iron-plate rare 42, 3 signal-A normal -7, section gallery-signals x1 false, 1 coal normal 9, "
		+ "section gallery-shared x3 true, 1 wood normal 4321"],
	hub_automatic_requests: "assembling-machine-3 normal 3, asteroid-collector normal 1, constant-combinator normal 1, "
		+ "decider-combinator normal 1, display-panel normal 1, efficiency-module uncommon 1, express-transport-belt normal 1, fast-inserter rare 1, gun-turret normal 1, inserter normal 1, "
		+ "iron-plate normal 10, lab normal 1, productivity-module rare 2, repair-pack normal 50, speed-module normal 1, turbo-loader normal 1, underground-belt normal 1",
	ghost_a_requests: ["assembling-machine-3", 2, "efficiency-module/uncommonx1,speed-module/normalx1"],
	ghost_b_requests: ["assembling-machine-3", 1, "productivity-module/rarex2"],
	proxy_requests: [true, 1, "iron-plate/normalx10"],
	ghost_settings: {
		machine: ["electronic-circuit", "rare"],
		inserter: [true, "blacklist", ["iron-plate any any", "empty", "steel-plate rare >", "empty"], 2, false, true],
		loader: ["output", "blacklist", ["empty", "iron-plate rare >", "empty", "empty"]],
		splitter: ["iron-plate rare >", "none", "left"], collector: ["empty", "empty", "oxide-asteroid-chunk", "empty"],
		constants: [false, "section  x1 true, 1 iron-plate rare 42, 3 signal-A normal -7, section gallery-signals x1 true, 1 coal normal 9, "
			+ "section gallery-shared x1 true, 1 wood normal 4321"],
		decider: ["signal-A", ">", 3, "iron-plate", 5, "fixture-decider"], turret: ["small-metallic-asteroid", true],
		tunnel: ["output", 4],
		panel: ["fixture-panel", "iron-plate", true], lab: "Unbuilt lab",
	},
	inserter_filter_mode: [true, "blacklist"], inserter_filters: ["iron-plate any any", "empty", "steel-plate rare >", "copper-plate normal ="],
	held_stack: ["firearm-magazine", "rare", 1, 7],
	pickup_from_left_lane: false, pickup_from_right_lane: false, loader_filter_mode: ["blacklist", "blacklist"],
	marked_circuit: [true, 1], loader_circuit: [true, 1], inserter_circuit: [true, 1, true], loader_filters: ["iron-plate any any", "iron-plate rare =", "empty", "copper-plate uncommon >"], splitter_filter: "iron-plate rare >",
	collector_filters: ["metallic-asteroid-chunk", "empty", "oxide-asteroid-chunk", "empty"],
	name_tag: ["fixture-wall", "fixture-loader"], backer_name: ["Gallery lab", "Gallery radar"], override_logistic_mode: true,
	platform_name: "gallery-preservation",
	temperature: 612.34375, craft: [1, 0.25], schedule: [1, "nauvis 1 1000000, vulcanus 0 0"],
	started_pack: [0.375, "rare"], work_orders: [["fast-inserter rare", false], ["none", true], ["none", true], true, ["express-transport-belt normal", false], ["none", true]],
	limits: [40, 12], damaged_tiles: ["34,-9 12.500"], covered_floor: ["concrete", "space-platform-foundation", "empty-space", "empty-space", "tutorial-grid", "concrete"],
	combinator_settings: [["virtual signal-A normal", "none", "true false", "<<", "none", -7, "true true", "item iron-plate rare"],
		["none", 11, "true true", "XOR", "fluid water normal", "none", "false true", "virtual signal-B normal"]],
	burner_fuel: [["coal normal", 1234567.890625, 640], ["none", 0, 0], ["none", 0, 9000], ["none", 0, 30000]],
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
	proxy_target_inventory: [true, 4], bar: 20, planner: { name: "steel-chest" },
	book: [["page-1", 1, "transport-belt", 0.5, 0.5], ["page-2", 1, "inserter", 0.5, 0.5]],
};

// On arrival the ship uses the destination's list of the same name.
export const arrivedState = values => JSON.parse(JSON.stringify(values).replaceAll("wood normal = 4321", "wood normal = 8765")
	.replaceAll("wood normal 4321", "wood normal 8765"));

export const storedCharge = 1234567.890625;

// Each alters one thing on the copy after it was restored. The transfer must refuse.
const losses = [
	{ field: "energyRefusal", key: "sx_gallery_energy", name: "storedEnergy", transfer: "lost-charge",
		before: storedCharge, after: storedCharge - 1,
		refusal: /^accumulator at \(-?\d+\.\d, -?\d+\.\d\) differs in its stored energy: original 1234567\.890625, copy 1234566\.890625$/ },
	{ field: "nameRefusal", key: "sx_gallery_name", name: "backerName", transfer: "lost-name",
		before: "Gallery lab", after: "Someone else",
		refusal: /^lab at \(33\.5, 14\.5\) differs in its name: original Gallery lab, copy Someone else$/ },
	{ field: "platformRefusal", key: "sx_gallery_platform", name: "platformName", transfer: "lost-platform-name",
		before: "gallery-preservation", after: "gallery-preservation #7",
		refusal: /^space-platform-hub at \(-?\d+\.\d, -?\d+\.\d\) differs in its platform name: original gallery-preservation, copy gallery-preservation #7$/ },
	{ field: "combinatorRefusal", key: "sx_gallery_combinator", name: "combinatorSettings", transfer: "lost-constant",
		before: -7, after: -6,
		refusal: /^arithmetic-combinator at \(16\.5, 12\.0\) differs in its circuit setting arithmetic_conditions: original .*second_constant=-7.*, copy .*second_constant=-6/ },
	{ field: "requestRefusal", key: "sx_gallery_request", name: "hubRequest", transfer: "lost-request",
		before: 7, after: 8,
		refusal: /^space-platform-hub at \(-?\d+\.\d, -?\d+\.\d\) differs in its section 3 slot 1 minimum: original 7, copy 8$/ },
	{ field: "signalRefusal", key: "sx_gallery_signal", name: "combinatorSignal", transfer: "lost-signal",
		before: 42, after: 43,
		refusal: /^constant-combinator at \(-?\d+\.\d, -?\d+\.\d\) differs in its section 1 slot 1 minimum: original 42, copy 43$/ },
	{ field: "filterRefusal", key: "sx_gallery_filter", name: "loaderFilter", transfer: "lost-filter",
		before: "rare", after: "normal",
		refusal: /^turbo-loader at \(-?\d+\.\d, -?\d+\.\d\) differs in its filters: original .*quality=rare.*, copy .*quality=normal/ },
	{ field: "armRefusal", key: "sx_gallery_arm", name: "inserterFilter", transfer: "lost-arm-filter",
		before: "rare", after: "normal",
		refusal: /^bulk-inserter at \(-?\d+\.\d, -?\d+\.\d\) differs in its filters: original .*quality=rare.*, copy .*quality=normal/ },
	{ field: "handRefusal", key: "sx_gallery_hand", name: "heldMagazine", transfer: "lost-rounds",
		before: 7, after: 10,
		refusal: /^bulk-inserter at \(-?\d+\.\d, -?\d+\.\d\) differs in its held item \(ammo\): original 7, copy 10$/ },
	{ field: "recipeRefusal", key: "sx_gallery_ghost_recipe", name: "ghostRecipe", transfer: "lost-ghost-recipe",
		before: "electronic-circuit", after: "iron-gear-wheel",
		refusal: /^planned assembling-machine-3 at \(8\.5, -4\.5\) differs in its recipe: original electronic-circuit, copy iron-gear-wheel$/ },
	{ field: "fuelRefusal", key: "sx_gallery_fuel", name: "burnerFuel", transfer: "lost-fuel",
		before: 1234567.890625, after: 1234566.890625,
		refusal: /^burner-inserter at \(16\.5, 14\.5\) differs in its remaining fuel: original 1234567\.890625, copy 1234566\.890625$/ },
	{ field: "upgradeRefusal", key: "sx_gallery_upgrade", name: "upgradeOrder", transfer: "lost-upgrade",
		before: true, after: false,
		refusal: /^burner-inserter at \(20\.5, 14\.5\) differs in its upgrade order: original fast-inserter\/rare, copy none$/ },
	{ field: "removalRefusal", key: "sx_gallery_removal", name: "removalOrder", transfer: "lost-removal",
		before: true, after: false,
		refusal: /^stone-wall at \(25\.5, -8\.5\) differs in its removal order: original yes, copy no$/ },
	{ field: "packRefusal", key: "sx_gallery_pack", name: "startedPack", transfer: "lost-started-pack",
		before: 0.375, after: 0,
		refusal: /^lab at \(33\.5, 14\.5\) differs in its started science packs: original logistic-science-pack\/rare:0\.375, copy none$/ },
	{ field: "wireRefusal", key: "sx_gallery_wire", name: "circuitWire", transfer: "lost-wire",
		before: 1, after: 0,
		refusal: /^[\w-]+ at \(-?\d+\.\d, -?\d+\.\d\) differs in its wires: original red wire to [\w-]+ at \(-?\d+\.\d, -?\d+\.\d\), copy none$/ },
	{ field: "damageRefusal", key: "sx_gallery_damage", name: "machineDamage", transfer: "lost-damage",
		before: 175, after: 350,
		refusal: /^stone-wall at \(24\.5, 1\.5\) differs in its health: original 175, copy 350$/ },
	{ field: "floorRefusal", key: "sx_gallery_floor", name: "floorDamage", transfer: "lost-floor-damage",
		before: 1, after: 0,
		refusal: /^space-platform-hub at \(-?\d+\.\d, -?\d+\.\d\) differs in its floor damage: original 34,-9:12\.5, copy none$/ },
	{ field: "pavedRefusal", key: "sx_gallery_paved", name: "coveredFoundation", transfer: "lost-covered-foundation",
		before: "space-platform-foundation", after: "empty-space",
		refusal: /^space-platform-hub at \(-?\d+\.\d, -?\d+\.\d\) differs in its floor weight: original \d+, copy \d+$/ },
	{ field: "movedRefusal", key: "sx_gallery_moved", name: "exactPlace", transfer: "lost-place",
		before: 28.5, after: 28.50390625,
		refusal: /^iron-plate at \(28\.5, -8\.5\) stands at 28\.503906, -8\.5 on the copy instead of 28\.5, -8\.5$/ },
	{ field: "buriedRefusal", key: "sx_gallery_buried", name: "floorUnderFoundation", transfer: "lost-floor-under-foundation", stage: "tiles",
		before: "concrete", after: "empty-space",
		refusal: /^Tile mismatches: under space-platform-foundation at 34,24: expected concrete, got empty-space$/ },
	{ field: "craftRefusal", key: "sx_gallery_craft", name: "craftProgress", transfer: "lost-craft",
		before: 1, after: 0.5,
		refusal: /^assembling-machine-3 at \(29\.5, 17\.5\) differs in its craft progress: original 1, copy 0\.5$/ },
	{ field: "bonusRefusal", key: "sx_gallery_bonus", name: "craftBonus", transfer: "lost-bonus",
		before: 0.25, after: 0,
		refusal: /^assembling-machine-3 at \(29\.5, 17\.5\) differs in its productivity bonus: original 0\.25, copy 0$/ },
	{ field: "heatRefusal", key: "sx_gallery_heat", name: "temperature", transfer: "lost-heat",
		before: 612.34375, after: 611.34375,
		refusal: /^heat-pipe at \(15\.5, -8\.5\) differs in its temperature: original 612\.34375, copy 611\.34375$/ },
	{ field: "stopRefusal", key: "sx_gallery_stop", name: "currentStop", transfer: "lost-current-stop",
		before: 1, after: 2,
		refusal: /^The flight schedule of the copy differs in its current stop: original 1, copy 2$/ },
	{ field: "stopsRefusal", key: "sx_gallery_stops", name: "scheduleStops", transfer: "lost-stop",
		before: 2, after: 1,
		refusal: /^The flight schedule of the copy differs in its list of stops\. The server log shows both\.$/ },
];

// The arrival charges as soon as it is released. Work back to its charge at that tick.
export function releasedCharge({ after, power }) {
	assert.ok(Number.isSafeInteger(power?.released) && Number.isSafeInteger(power.tick) &&
		power.released <= after.tick && after.tick < power.tick, "Missing charge times");
	const { charge, capacity, sun, shared } = after.power ?? {};
	assert.ok(sun === 1 && shared === true && [charge, capacity, power.charge].every(Number.isFinite), "Missing charge readings");
	assert.ok(charge < power.charge && power.charge < capacity, "The arrival was not charging");
	return charge - (power.charge - charge) / (power.tick - after.tick) * (after.tick - power.released);
}

const toggles = ["send_to_orbit_automatically", "use_transitional_requests", "saved_request_from_buffers", "saved_set_requests"];
const screens = history.filter(c => c.group === "applicability").map(c => c.property.split(".")[1]);

export class StateMismatch extends Error {
	constructor(field, before, after, where = "on arrival") {
		super(`${field} changed from ${JSON.stringify(before)} to ${JSON.stringify(after)} ${where}`);
		this.field = field;
	}
}

export const openWork = ["assembling-machine-1 1", "returned 0", "modules 0", "unused 0", "tungsten 100", "placed 0", "planned 1"];
export const finishedWork = ["assembling-machine-2 1", "returned 1", "modules 1", "unused 0", "tungsten 100", "placed 1", "planned 1"];

// Heat and ingredients that only fit beside running beacons survive a refused transfer and a completed one. So does
// the heat of a reactor and its pipes, which only spreads, the bonus of a furnace, and everything in machines that hold
// more than a script can put into a new one.
function checkBeacons(beacons) {
	assert.ok(beacons, "Missing beacon cases");
	const { armed, before, refused, moved } = beacons;
	assert.ok(Number.isSafeInteger(armed.index) && armed.index > 0 && before.index === armed.index && before.tick > armed.tick);
	assert.equal(before.working, 4, "The original's beacons were not running");
	const sum = /^signal-S normal (\d+), wood rare (\d+)$/.exec(before.memory?.[2]);
	assert.ok(sum && sum[1] > 0 && sum[2] === String(sum[1] * 8), "The original's circuits hold nothing");
	assert.deepEqual(before.memory.slice(0, 2), ["signal-S normal 1", "signal-S normal 1"]);
	assert.deepEqual(before.memory.slice(3), ["", "", "", "belt 8 health 75", "iron-gear-wheel 1 true", "switch true"], "The original's belt circuits already changed");
	for (const row of [armed, before]) assert.deepEqual([row.heat, row.sulfur, row.work], [46000, 169, openWork], "original beacon cargo");
	assert.ok(before.blocked === true && before.recycled?.length === 5 && before.recycled.filter(row => row.split(" ")[1] > 100).length === 4,
		"The original's recycler holds no more than a stack");
	assert.equal(before.rolled, "rare", "The original's recycler rolled something else");
	assert.equal(before.fraction, "0xf.bbbbbbbbbbbb8p-4", "The original's recycler has another bonus");
	assert.ok(before.loose?.includes("wood 29.65234375 9.69531250"), "The original's floor lacks its items");
	assert.match(refused?.mismatch, /^TEST: forced validation failure/);
	assert.equal(moved?.mismatch, undefined);
	for (const [row, rollback] of [[refused, true], [moved, false]]) {
		const { ownership, after } = row;
		assert.ok(ownership.source === 1 && ownership.destination === 2 && ownership.index === before.index && settled(ownership, rollback) &&
			after.index === (rollback ? before.index : ownership.to.platform) && Number.isSafeInteger(after.tick), "Missing beacon transfer");
		const where = rollback ? "on the original after a refusal" : "on arrival";
		if (after.heat !== 46000) throw new StateMismatch("burner_fuel", 46000, after.heat, where);
		assert.ok(Number.isFinite(after.degrees) && after.reactor < 890, "The reactor did not cool");
		if (Math.abs(after.degrees - reactorHeat) > 0.001) throw new StateMismatch("temperature", reactorHeat, after.degrees, where);
		// It only grows, by the research of the world the furnace is in.
		assert.ok(Number.isFinite(after.bonus), "Missing furnace bonus");
		if (after.bonus < 0.25) throw new StateMismatch("bonus_progress", 0.25, after.bonus, where);
		assert.ok(row.plates > 150 && Number.isSafeInteger(after.plates) && after.recycled?.length === 5, "Missing full machines");
		if (after.plates !== row.plates) throw new StateMismatch("full_furnace", row.plates, after.plates, where);
		if (!isDeepStrictEqual(after.recycled, before.recycled)) throw new StateMismatch("recycler_output", before.recycled, after.recycled, where);
		assert.ok(typeof after.rolled === "string", "Missing quality of the recycler's craft");
		if (after.rolled !== "rare") throw new StateMismatch("result_quality", "rare", after.rolled, where);
		assert.ok(typeof after.fraction === "string", "Missing bonus of the recycler");
		if (after.fraction !== before.fraction) throw new StateMismatch("bonus_progress", before.fraction, after.fraction, where);
		assert.ok(Array.isArray(after.loose), "Missing items on the floor");
		if (!isDeepStrictEqual(after.loose, before.loose)) throw new StateMismatch("ground_items", before.loose, after.loose, where);
		if (after.sulfur !== 169) throw new StateMismatch("beacon_ingredients", 169, after.sulfur, where);
		assert.equal(after.memory?.length, 9, "Missing circuit memory");
		if (!isDeepStrictEqual(after.memory, before.memory)) throw new StateMismatch("circuit_memory", before.memory, after.memory, where);
		assert.equal(after.work?.length, 7, "Missing hub work");
		const work = rollback ? openWork : finishedWork;
		if (!isDeepStrictEqual(after.work, work)) throw new StateMismatch("hub_work", work, after.work, where);
	}
	const { late, during, locked, planet, gone } = moved.hub ?? {};
	assert.ok(during === "stone-wall" && Number.isSafeInteger(late) && late >= 0 && late <= 1 && locked > 520 && Number.isSafeInteger(planet) && gone === true,
		"The hub was not busy during the transfer");
	if (planet !== 0) throw new StateMismatch("hub_delivery", 0, planet, "on the planet, and the ship took it along too");
	assert.ok(refused.after.tick > before.tick, "Missing fresh source reading");
}

export const stateTransfers = ({ ownership, beacons }) => [beacons.refused, beacons.moved].map(r => r.ownership.transfer).concat(ownership.transfer);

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
	// The game has not listed the automatic requests when the creating call reads the hub.
	const { hub_automatic_requests: automatic, ...fixed } = expected;
	assert.equal(before.values.hub_automatic_requests, automatic);
	assert.equal(before.vacant, 1, "Expected the emptied request slot of a platform that has travelled");
	assert.equal(before.met, true, "Expected a marked belt whose condition is met");
	const age = Math.min(300000, Math.floor(destination.tick / 2));
	assert.equal(armed.values.tick_grown, 400000);
	assert.equal(armed.values.character_corpse_tick_of_death, age);
	for (const row of [armed, before]) {
		assert.equal(row.engine, pin);
		assert.ok(Number.isSafeInteger(row.ms) && row.ms >= 0 && Number.isSafeInteger(row.tick));
		assert.ok(row.power?.sun === 0 && row.power.shared === false && row.power.charge === storedCharge && row.power.capacity > storedCharge, "original charge");
		const { tick_grown: growth, character_corpse_tick_of_death: elapsed, hub_automatic_requests: _, ...values } = row.values;
		assert.deepEqual(values, fixed);
		assert.ok(Number.isSafeInteger(growth) && growth <= 400000 && growth >= 340000, "remaining growth ticks");
		assert.ok(Number.isSafeInteger(elapsed) && elapsed >= age && elapsed <= age + 60000, "elapsed death ticks");
	}
	if (setup) return;
	checkBeacons(proof.beacons);
	checkResidents(proof, true);
	assert.ok(ownership?.source === 1 && ownership.destination === 2 && ownership.index === before.index &&
		settled(ownership, false) && after.index === ownership.to.platform && typeof ownership.transfer === "string" &&
		ownership.transfer && Number.isSafeInteger(proof.transferMs) && proof.transferMs > 0, "missing specimen transfer");
	assert.deepEqual(proof.writes, { failed: 0, declined: 0 }, "incomplete inventory restoration");
	assert.equal(after.engine, pin);
	assert.ok(Number.isSafeInteger(after.ms) && after.ms >= 0 && Number.isSafeInteger(after.tick));
	const values = after.values;
	for (const [key, required] of Object.entries(arrivedState(expected))) {
		const got = values[key];
		if (["ghost_a_requests", "ghost_b_requests", "proxy_requests"].includes(key)) {
			assert.ok(Array.isArray(got) && typeof got[0] === typeof required[0] && Number.isSafeInteger(got[1]) &&
				got[1] >= 0 && typeof got[2] === "string", "Missing " + key);
		}
		assert.ok(got != null && typeof got === typeof required && (!Array.isArray(required) ||
			(Array.isArray(got) && got.length === required.length)), "Missing " + key);
		if (!isDeepStrictEqual(got, required)) throw new StateMismatch(key, required, got);
	}
	// Rounding in the two readings is far below a joule.
	const charge = releasedCharge(proof);
	if (Math.abs(charge - storedCharge) > 0.01) throw new StateMismatch("stored_energy", storedCharge, charge);
	const growth = values.tick_grown, elapsed = values.character_corpse_tick_of_death;
	assert.ok(Number.isSafeInteger(growth) && Number.isSafeInteger(elapsed), "Missing time measurements");
	if (growth > 400000 || growth < 340000) throw new StateMismatch("tick_grown", before.values.tick_grown, growth);
	if (elapsed < age || elapsed > age + 60000) throw new StateMismatch("character_corpse_tick_of_death", age, elapsed);
}
