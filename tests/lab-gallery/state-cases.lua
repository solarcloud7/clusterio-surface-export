-- Physical Gallery readings for aa7df42d/config-attrs. The same call measures
-- both games. Only the creation call may change the temporary specimen.
local name = "gallery-preservation"
local p
for _,candidate in pairs(game.forces.player.platforms) do
    if candidate.name == name then assert(not p, "duplicate specimen"); p = candidate end
end
if create then
    assert(not p, "existing specimen")
    p = game.forces.player.create_space_platform{name=name,planet="nauvis",starter_pack="space-platform-starter-pack"}
    p.apply_starter_pack()
    local tiles = {}
    for x=4,36 do for y=-11,24 do
        tiles[#tiles+1]={name="space-platform-foundation",position={x,y}}
    end end
    p.surface.set_tiles(tiles)
    -- The game lays starter floor around every new hub. This ship has a gap in it.
    p.surface.set_tiles({{name="concrete",position={36,24}},{name="concrete",position={35,24}},{name="empty-space",position={-5,-5}}})
    -- An older floor under the foundation of one tile, and concrete under the foundation of another.
    p.surface.set_double_hidden_tile({35,24},"tutorial-grid")
    p.surface.set_hidden_tile({34,24},"concrete")
end
assert(p and p.valid, "specimen missing")
local function at(proto,x,y,params)
    local pos = {x+8,y}
    if create then
        params = params or {}
        params.name,params.position,params.force = proto,pos,"player"
        return assert(p.surface.create_entity(params), "cannot place "..proto)
    end
    local matches = p.surface.find_entities_filtered{name=proto,position=pos,radius=1.1}
    assert(#matches==1, "missing or ambiguous "..proto.." at "..x..","..y)
    return matches[1]
end
-- A belt sorts before the other automatic requests. The suite cancels it once the game
-- has listed them, then moves the platform. That leaves an empty slot in front.
if create then assert(p.surface.create_entity{name="entity-ghost",inner_name="transport-belt",position={35.5,18.5},force="player"}) end
local loader = at("turbo-loader",1.5,2,{direction=defines.direction.south})
local short = at("loader-1x1",4.5,1.5)
local chest = at("storage-chest",7.5,1.5)
local valve = at("overflow-valve",10.5,1.5)
local arm = at("bulk-inserter",13.5,1.5)
local wall = at("stone-wall",16.5,1.5)
local silo = at("rocket-silo",18.5,8.5)
local plant = at("jellystem",1.5,16.5)
local belt = at("linked-belt",4.5,16.5)
local linked = at("linked-chest",7.5,16.5)
local infinity = at("infinity-chest",10.5,16.5)
local panel = at("display-panel",13.5,16.5)
local speaker = at("programmable-speaker",16.5,16.5)
local machine = at("assembling-machine-3",21.5,17.5)
local corpse = at("character-corpse",25.5,1.5,{inventory_size=25})
local box = at("steel-chest",25.5,4.5)
local proxy = at("proxy-container",25.5,7.5)
local empty = at("proxy-container",25.5,10.5)
-- #258. Two ghosts with different requests and a proxy using a different restore path.
local ghostA = at("entity-ghost",1.5,7.5,{inner_name="assembling-machine-3"})
local ghostB = at("entity-ghost",6.5,7.5,{inner_name="assembling-machine-3"})
local targetChest = at("steel-chest",11.5,7.5)
local function order(name,quality,inventory,stack,count)
    return {id={name=name,quality=quality},items={in_inventory={{inventory=inventory,stack=stack,count=count}}}}
end
local requestProxy = at("item-request-proxy",11.5,7.5,{
    target=targetChest,modules={order("iron-plate","normal",defines.inventory.chest,0,10)}
})
-- A platform powers everything from one shared network. The original loses that network and
-- its sunlight, which leaves the accumulator alone with a dark panel, so its charge cannot move.
-- The arriving platform has both, so any charge gained or lost before release is visible.
local accumulator = at("accumulator",2,12)
at("small-electric-pole",3.5,12.5)
at("solar-panel",5.5,12.5)
-- The game gives each of these a random name when it is placed.
local lab,radar = at("lab",25.5,14.5),at("radar",25.5,18.5)
local shift,mask = at("arithmetic-combinator",8.5,12),at("arithmetic-combinator",11.5,12)
-- A new burner inserter starts with free wood, so one that has burned everything can arrive with some.
-- The generator keeps heat apart from its electricity. The biochamber holds 8,889 J without its modules
-- and 24,000 J while the beacon runs.
local burners = {at("burner-inserter",8.5,14.5),at("burner-inserter",12.5,14.5),
    at("burner-generator",10.5,4.5,{direction=defines.direction.east}),at("biochamber",5.5,4.5)}
-- Stopped, the beacon still draws 480 kW, and new machines take power to fill their own buffers. With this
-- many panels the accumulator charges at its full rate whatever they take, so only lost charge can show.
local beacon = at("beacon",1.5,4.5)
for _,y in ipairs({2.5,6.5,10.5}) do at("solar-panel",-2.5,y) end
for x=0.5,15.5,3 do at("solar-panel",x,22.5) end
-- With power this combinator switches its signal on and off, so the copy's loader and inserter filters never hold still.
local blinker,switched = at("decider-combinator",22,22.5,{direction=defines.direction.east}),at("express-loader",19.5,23)
local picker = at("fast-inserter",24.5,22.5)
local splitter,collector = at("splitter",19,14.5),at("asteroid-collector",29,12,{direction=defines.direction.east})
-- The machines on a ship can share a named list with others in the same world.
local station = at("constant-combinator",13.5,-8.5)
-- The hub is full and has none of the parts, so orders to upgrade or remove something stay open. Two are on belts,
-- which are emptied while the ship is read.
local doomed,loose = at("stone-wall",17.5,-8.5),at("item-on-ground",20.5,-8.5,{stack={name="iron-plate",count=5}})
-- The copy's hub is still empty until just before the check, so this belt's condition is not met there yet.
local idle = at("turbo-transport-belt",-2.5,-8.5)
local floor = p.surface.get_tile(31,-9)
local lane = at("fast-transport-belt",10.5,-8.5)
-- Without a neighbour a heat pipe keeps its heat.
local pipe = at("heat-pipe",7.5,-8.5)
-- Unbuilt machines with settings. The platform has none of the items, so none gets built.
local function ghost(proto,x,y,params)
    params=params or {}
    params.inner_name=proto
    return at("entity-ghost",x,y,params)
end
local plans={machine=ghost("assembling-machine-3",0.5,-4.5),inserter=ghost("inserter",3.5,-4.5),
    loader=ghost("turbo-loader",6.5,-5,{type="output"}),splitter=ghost("splitter",10,-4.5),
    constants=ghost("constant-combinator",13.5,-4.5),decider=ghost("decider-combinator",16.5,-5),
    tunnel=ghost("underground-belt",4.5,-8.5,{type="output",direction=defines.direction.east}),
    turret=ghost("gun-turret",20,-5),panel=ghost("display-panel",23.5,-4.5),lab=ghost("lab",0.5,-8.5),
    collector=ghost("asteroid-collector",29,-4,{direction=defines.direction.east})}
local inv = box.get_inventory(defines.inventory.chest)
local packed,book = inv[1],inv[2]
local defaults = {}
local function toggle(entity,key)
    local current=entity[key]
    if current==nil and (key=="saved_request_from_buffers" or key=="saved_set_requests") then
        defaults[key]="unset"
    else
        assert(type(current)=="boolean",key)
        defaults[key]=current
    end
    entity[key] = not current
end
local function filter(item,n,m,trash)
    return {sections={{index=1,filters={{index=1,value={type="item",name=item,quality="normal",comparator="="},min=n}},multiplier=m}},trash_not_requested=trash}
end
if create then
-- The ship is at its first stop and stays there for hours.
    p.schedule={current=1,records={{station="nauvis",wait_conditions={{type="time",compare_type="and",ticks=1000000}}},{station="vulcanus"}}}
    p.surface.solar_power_multiplier=0
    p.surface.destroy_global_electric_network()
    accumulator.energy=1234567.890625
    local modules=defines.inventory.crafter_modules
    ghostA.insert_plan={order("speed-module","normal",modules,0,1),order("efficiency-module","uncommon",modules,1,1)}
    ghostB.insert_plan={order("productivity-module","rare",modules,0,2)}
    assert(corpse.get_inventory(defines.inventory.character_corpse).insert{name="iron-plate",count=123}==123)
    loader.loader_filter_mode,short.loader_filter_mode="blacklist","blacklist"
-- Without a quality a filter matches every grade. An empty slot stays empty.
    loader.set_filter(1,{name="iron-plate"})
    loader.set_filter(2,{name="iron-plate",quality="rare",comparator="="})
    loader.set_filter(4,{name="copper-plate",quality="uncommon",comparator=">"})
    local wire,copper=defines.wire_connector_id,{type="item",name="copper-plate"}
    blinker.get_or_create_control_behavior().parameters={conditions={{first_signal=copper,comparator="=",constant=0}},
        outputs={{signal=copper,copy_count_from_input=false,constant=1}}}
    local output=blinker.get_wire_connector(wire.combinator_output_red,true)
    assert(output.connect_to(blinker.get_wire_connector(wire.combinator_input_red,true)))
    switched.get_or_create_control_behavior().circuit_set_filters=true
    assert(output.connect_to(switched.get_wire_connector(wire.circuit_red,true)))
    picker.get_or_create_control_behavior().circuit_set_filters=true
    picker.use_filters=true
    assert(output.connect_to(picker.get_wire_connector(wire.circuit_red,true)))
    splitter.splitter_filter={name="iron-plate",quality="rare",comparator=">"}
    collector.set_filter(1,"metallic-asteroid-chunk")
    collector.set_filter(3,"oxide-asteroid-chunk")
    chest.storage_filter={name="iron-plate",quality="rare"}
    chest.last_user=game.players[1]
    valve.valve_threshold_override=0.25
    arm.pickup_from_left_lane,arm.pickup_from_right_lane=false,false
    arm.use_filters,arm.inserter_filter_mode=true,"blacklist"
    arm.set_filter(1,{name="iron-plate"})
    arm.set_filter(3,{name="steel-plate",quality="rare",comparator=">"})
    arm.set_filter(4,{name="copper-plate",quality="normal",comparator="="})
    assert(arm.held_stack.set_stack{name="firearm-magazine",quality="rare",count=1,ammo=7})
-- A new inserter spends 2000 J extending its arm once it runs. Keep that out of the charge reading.
    arm.disabled_by_script=true
    lab.backer_name,radar.backer_name="Gallery lab","Gallery radar"
    lab.set_stored_durability("logistic-science-pack",{durability=0.375,quality="rare"})
-- Stopped, none of these uses the shared network or its fuel after release.
    for _,machine in pairs({picker,collector,lab,radar,shift,mask,burners[1],burners[2],burners[3],burners[4]}) do machine.disabled_by_script=true end
    shift.get_control_behavior().parameters={first_signal={type="virtual",name="signal-A"},first_signal_networks={red=true,green=false},
        second_constant=-7,operation="<<",output_signal={type="item",name="iron-plate",quality="rare"}}
    mask.get_control_behavior().parameters={first_constant=11,second_signal={type="fluid",name="water"},second_signal_networks={red=false,green=true},
        operation="XOR",output_signal={type="virtual",name="signal-B"}}
    burners[1].burner.currently_burning={name="coal"}
    burners[1].burner.remaining_burning_fuel=1234567.890625
    burners[1].burner.heat=640
    burners[2].burner.currently_burning=nil
    burners[3].burner.heat=9000
    burners[4].get_module_inventory().insert{name="productivity-module-3",count=4}
    beacon.get_module_inventory().insert{name="efficiency-module-3",count=2}
    beacon.disabled_by_script=true
    burners[4].burner.heat=30000
    plans.machine.set_recipe("electronic-circuit","rare")
    plans.inserter.use_filters,plans.inserter.inserter_filter_mode=true,"blacklist"
    plans.inserter.set_filter(1,{name="iron-plate"})
    plans.inserter.set_filter(3,{name="steel-plate",quality="rare",comparator=">"})
    plans.inserter.inserter_stack_size_override=2
    plans.inserter.pickup_from_left_lane=false
    plans.loader.loader_filter_mode="blacklist"
    plans.loader.set_filter(2,{name="iron-plate",quality="rare",comparator=">"})
    plans.splitter.splitter_filter={name="iron-plate",quality="rare",comparator=">"}
    plans.splitter.splitter_output_priority="left"
    plans.collector.set_filter(3,"oxide-asteroid-chunk")
    local constants=plans.constants.get_or_create_control_behavior()
    constants.enabled=false
    local own=constants.get_section(1) or constants.add_section()
    own.set_slot(1,{value={type="item",name="iron-plate",quality="rare",comparator="="},min=42})
    own.set_slot(3,{value={type="virtual",name="signal-A",quality="normal",comparator="="},min=-7})
    constants.add_section("gallery-signals").set_slot(1,{value={type="item",name="coal",quality="normal",comparator="="},min=9})
    constants.add_section("gallery-shared").set_slot(1,{value={type="item",name="wood",quality="normal",comparator="="},min=4321})
    local board=station.get_or_create_control_behavior()
    board.enabled=false
    local first=board.get_section(1) or board.add_section()
    first.set_slot(1,{value={type="item",name="iron-plate",quality="rare",comparator="="},min=42})
    first.set_slot(3,{value={type="virtual",name="signal-A",quality="normal",comparator="="},min=-7})
    board.add_section("gallery-signals").active=false
    board.add_section("gallery-shared").multiplier=3
    plans.decider.get_or_create_control_behavior().parameters={conditions={{first_signal={type="virtual",name="signal-A"},comparator=">",constant=3}},
        outputs={{signal={type="item",name="iron-plate"},copy_count_from_input=false,constant=5}}}
    plans.decider.combinator_description="fixture-decider"
    plans.turret.set_priority_target(1,"small-metallic-asteroid")
    plans.turret.ignore_unprioritised_targets=true
    plans.panel.display_panel_text="fixture-panel"
    plans.panel.display_panel_icon={type="item",name="iron-plate"}
    plans.panel.display_panel_always_show=true
    plans.lab.backer_name="Unbuilt lab"
    p.hub.insert{name="coal",count=1000000}
    assert(burners[2].order_upgrade{target={name="fast-inserter",quality="rare"},force=p.force})
    local stop=idle.get_or_create_control_behavior()
    stop.circuit_enable_disable=true
    stop.circuit_condition={first_signal={type="item",name="coal"},comparator=">",constant=0}
    assert(idle.get_wire_connector(wire.circuit_red,true).connect_to(p.hub.get_wire_connector(wire.circuit_red,true)))
    assert(idle.order_deconstruction(p.force) and doomed.order_deconstruction(p.force) and loose.order_deconstruction(p.force) and floor.order_deconstruction(p.force))
    assert(lane.order_upgrade{target={name="express-transport-belt",quality="normal"},force=p.force} and splitter.order_deconstruction(p.force))
    p.hub.get_inventory(defines.inventory.hub_main).set_bar(40)
    collector.get_inventory(defines.inventory.asteroid_collector_output).set_bar(12)
    p.damage_tile{position={34,-9},damage=12.5}
    pipe.temperature=612.34375
    wall.name_tag,loader.name_tag="fixture-wall","fixture-loader"
    wall.health=175
    wall.custom_status={diode=defines.entity_status_diode.yellow,label={"","fixture-status"}}
    toggle(silo,"send_to_orbit_automatically")
    toggle(silo,"use_transitional_requests")
    plant.tick_grown=game.tick+400000
    belt.linked_belt_type="output"
    belt.direction=defines.direction.east
    linked.link_id=4242
    infinity.override_logistic_mode=defines.logistic_mode.buffer
    infinity.saved_request_filters=filter("iron-plate",42,2,true)
    infinity.saved_storage_filters=filter("copper-plate",7,3,false)
    toggle(infinity,"saved_request_from_buffers")
    toggle(infinity,"saved_set_requests")
    panel.display_panel_icon={type="item",name="iron-plate"}
    speaker.alert_parameters={show_alert=true,show_on_map=false,icon_signal_id={type="item",name="iron-plate"},alert_message="fixture-alert"}
    machine.set_recipe("iron-gear-wheel")
    machine.get_inventory(defines.inventory.crafter_output).insert{name="iron-gear-wheel",count=100000}
    machine.crafting_progress=1
    machine.bonus_progress=0.25
    machine.result_quality="rare"
    corpse.character_corpse_death_cause={"","fixture-death"}
    corpse.character_corpse_tick_of_death=game.tick-deathAge
    proxy.proxy_target_entity=box
    proxy.proxy_target_inventory=defines.inventory.chest
    empty.proxy_target_inventory=4
    packed.set_stack{name="spidertron",count=1}
    packed.entity_color={r=1,g=0,b=0.5,a=1}
    packed.entity_enable_logistics_while_moving=false
    packed.entity_logistics_enabled=false
    packed.entity_request_from_buffers=false
    packed.entity_logistic_sections={sections={{index=1,multiplier=3},{index=2,multiplier=7}}}
    book.set_stack{name="blueprint-book",count=1}
    book.label="fixture-book"
    local pages=book.get_inventory(defines.inventory.item_main)
    for index,prototype in ipairs({"transport-belt","inserter"}) do
        assert(pages.insert{name="blueprint",count=1}==1)
        local page=pages[index]
        page.label="page-"..index
        page.set_blueprint_entities({{entity_number=1,name=prototype,position={0.5,0.5}}})
    end
    inv.set_bar(20)
    inv[3].set_stack{name="deconstruction-planner",count=1}
    inv[3].set_entity_filter(1,"steel-chest")
    local wanted=assert(p.hub.get_requester_point().add_section())
    wanted.set_slot(1,{value={type="item",name="iron-plate",quality="normal",comparator="="},min=100,max=200,import_from="nauvis",request_from="all",minimum_delivery_count=50})
    wanted.set_slot(3,{value={type="item",name="copper-plate",quality="rare",comparator="="},min=5})
    wanted.multiplier=2
-- The game shares a named group's requests across the whole force.
    p.hub.get_requester_point().add_section("gallery-requests").set_slot(1,{value={type="item",name="stone",quality="normal",comparator="="},min=7})
    p.hub.get_requester_point().add_section("gallery-shared")
end
local function id(v)
    if type(v)=="string" then return v end
    return v.name
end
local function signal(v) return {v.type or "item",id(v.name),v.quality and id(v.quality) or "normal"} end
local function settings(entity)
    local q=entity.get_control_behavior().parameters
    local function text(v) return v and table.concat(signal(v)," ") or "none" end
    local function wires(n) return tostring(n.red).." "..tostring(n.green) end
    return {text(q.first_signal),q.first_constant or "none",wires(q.first_signal_networks),q.operation,
        text(q.second_signal),q.second_constant or "none",wires(q.second_signal_networks),text(q.output_signal)}
end
local function fuel(entity)
    local b=entity.burner
    local item=b.currently_burning
    return {item and id(item.name).." "..id(item.quality) or "none",b.remaining_burning_fuel,b.heat}
end
local function wanted(f)
    if f==nil then return "empty" end
    if type(f)~="table" then return id(f) end
    return f.name.." "..(f.quality or "any").." "..(f.comparator or "any")
end
local function slots(entity)
    local rows={}
    for i=1,4 do rows[i]=wanted(entity.get_filter(i)) end
    return rows
end
local function hand(entity)
    local stack=entity.held_stack
    if not stack.valid_for_read then return {"nothing","none",0,0} end
    return {stack.name,id(stack.quality),stack.count,stack.is_ammo and stack.ammo or 0}
end
local function signals(entity)
    local control=entity.get_control_behavior()
    local rows={}
    for _,section in pairs(control and control.sections or {}) do
        rows[#rows+1]="section "..section.group.." x"..section.multiplier.." "..tostring(section.active)
        for i=1,section.filters_count do
            local f=section.get_slot(i)
            if f.value then rows[#rows+1]=table.concat({i,f.value.name,f.value.quality,f.min}," ") end
        end
    end
    return {control and control.enabled or false,table.concat(rows,", ")}
end
-- Read each setting from the ghost itself. The plugin reads the game's blueprint of it.
local function planned()
    local q=plans
    local recipe,grade=q.machine.get_recipe()
    local rules=q.decider.get_control_behavior()
    local rule=rules and rules.parameters.conditions[1]
    local result=rules and rules.parameters.outputs[1]
-- The game raises on an empty list.
    local listed,target=pcall(q.turret.get_priority_target,1)
    local icon=q.panel.display_panel_icon
    return {machine={recipe and id(recipe) or "none",grade and id(grade) or "none"},
        inserter={q.inserter.use_filters,q.inserter.inserter_filter_mode or "none",slots(q.inserter),q.inserter.inserter_stack_size_override,
            q.inserter.pickup_from_left_lane,q.inserter.pickup_from_right_lane},
        loader={q.loader.loader_type,q.loader.loader_filter_mode or "none",slots(q.loader)},
        splitter={wanted(q.splitter.splitter_filter),q.splitter.splitter_input_priority,q.splitter.splitter_output_priority},
        collector=slots(q.collector),constants=signals(q.constants),
        decider={rule and rule.first_signal and id(rule.first_signal.name) or "none",rule and rule.comparator or "none",rule and rule.constant or 0,
            result and result.signal and id(result.signal.name) or "none",result and result.constant or 0,q.decider.combinator_description},
        tunnel={q.tunnel.belt_to_ground_type,q.tunnel.direction},
        turret={listed and target and id(target) or "none",q.turret.ignore_unprioritised_targets},
        panel={q.panel.display_panel_text,icon and id(icon) or "none",q.panel.display_panel_always_show},lab=q.lab.backer_name}
end
-- The plan length and the requested items are separate observations.
-- Only a successful read of zero requests produces the empty string.
local function pending(entity,subject)
    local items={}
    for _,r in pairs(entity.item_requests) do
        items[#items+1]=r.name.."/"..id(r.quality).."x"..r.count
    end
    table.sort(items)
    return {subject,#entity.insert_plan,table.concat(items,",")}
end
local function requests(v)
    local section=v.sections[1]
    local f=section.filters[1]
    return {v.trash_not_requested,#v.sections,section.multiplier,section.active,#section.filters,id(f.value.name),id(f.value.quality),f.min}
end
-- Requests set by hand keep their slots. The section the game builds from ghosts
-- has its own order, so compare its items, qualities and amounts.
local function hubRequests()
    local rows,automatic,vacant={},{},0
    for _,section in pairs(p.hub.get_requester_point().sections) do
        if section.is_manual then rows[#rows+1]="section "..section.group.." x"..section.multiplier.." "..tostring(section.active) end
        for i=1,section.filters_count do
            local f=section.get_slot(i)
            if not section.is_manual then
                if next(f)==nil then vacant=vacant+1
                else automatic[#automatic+1]=f.value.name.." "..f.value.quality.." "..f.min end
            elseif f.value then
                rows[#rows+1]=table.concat({i,f.value.name,f.value.quality,f.value.comparator,f.min,f.max or "none",
                    f.import_from and id(f.import_from) or "any",f.request_from or "default",f.minimum_delivery_count or "default"}," ")
            end
        end
    end
    table.sort(automatic)
    return table.concat(rows,", "),table.concat(automatic,", "),vacant
end
local hubRows,hubAutomatic,vacant=hubRequests()
local function page(i)
    local stack=book.get_inventory(defines.inventory.item_main)[i]
    local rows=stack.get_blueprint_entities()
    return {stack.label,#rows,rows[1].name,rows[1].position.x,rows[1].position.y}
end
local c=packed.entity_color
local sections=packed.entity_logistic_sections.sections
local alert=speaker.alert_parameters
local target=proxy.proxy_target_entity
local pages = book.get_inventory(defines.inventory.item_main)
local loot = corpse.get_inventory(defines.inventory.character_corpse)
local loaders,drills=0,0
for _,proto in pairs(prototypes.entity) do
    if (proto.type=="loader" or proto.type=="loader-1x1") and proto.loader_adjustable_belt_stack_size then loaders=loaders+1 end
    if proto.type=="mining-drill" and proto.filter_count>0 then drills=drills+1 end
end
local function orders(entity)
    local target,quality=entity.get_upgrade_target()
    return {target and target.name.." "..quality.name or "none",entity.to_be_deconstructed()}
end
local started=lab.get_stored_durability("logistic-science-pack")
local flight,stops=p.get_schedule(),{}
for _,stop in pairs(flight.get_records()) do stops[#stops+1]=stop.station.." "..#stop.wait_conditions.." "..(stop.wait_conditions[1] and stop.wait_conditions[1].ticks or 0) end
local damaged,paved={},p.surface.get_tile(36,24)
for _,tile in pairs(p.damaged_tiles) do damaged[#damaged+1]=string.format("%d,%d %.3f",tile.position.x,tile.position.y,tile.damage) end
return {index=p.index,engine=script.active_mods.base,tick=game.tick,defaults=defaults,vacant=vacant,met=idle.get_control_behavior().circuit_condition.fulfilled,
    power={charge=accumulator.energy,capacity=accumulator.electric_buffer_size,sun=p.surface.solar_power_multiplier,shared=p.surface.has_global_electric_network},values={
    hub_requests=hubRows,hub_automatic_requests=hubAutomatic,signals=signals(station),
    ghost_a_requests=pending(ghostA,ghostA.ghost_name),ghost_b_requests=pending(ghostB,ghostB.ghost_name),
    proxy_requests=pending(requestProxy,requestProxy.proxy_target==targetChest),ghost_settings=planned(),
    pickup_from_left_lane=arm.pickup_from_left_lane,pickup_from_right_lane=arm.pickup_from_right_lane,
    inserter_filter_mode={arm.use_filters,arm.inserter_filter_mode},inserter_filters=slots(arm),held_stack=hand(arm),
    backer_name={lab.backer_name,radar.backer_name},platform_name=p.hub.surface.platform.name,
    combinator_settings={settings(shift),settings(mask)},burner_fuel={fuel(burners[1]),fuel(burners[2]),fuel(burners[3]),fuel(burners[4])},
    loader_filter_mode={loader.loader_filter_mode,short.loader_filter_mode},loader_filters=slots(loader),
    marked_circuit={idle.to_be_deconstructed(),idle.get_wire_connector(defines.wire_connector_id.circuit_red,true).connection_count},
    loader_circuit={switched.get_control_behavior().circuit_set_filters,switched.get_wire_connector(defines.wire_connector_id.circuit_red,true).connection_count},
    inserter_circuit={picker.get_control_behavior().circuit_set_filters,picker.get_wire_connector(defines.wire_connector_id.circuit_red,true).connection_count,picker.use_filters},
    splitter_filter=wanted(splitter.splitter_filter),collector_filters=slots(collector), name_tag={wall.name_tag,loader.name_tag},
    send_to_orbit_automatically=silo.send_to_orbit_automatically,use_transitional_requests=silo.use_transitional_requests,
    override_logistic_mode=infinity.override_logistic_mode==defines.logistic_mode.buffer,
    saved_request_from_buffers=infinity.saved_request_from_buffers,saved_set_requests=infinity.saved_set_requests,
    storage_filter={id(chest.storage_filter.name),id(chest.storage_filter.quality)},
    valve_threshold_override=valve.valve_threshold_override,result_quality=id(machine.result_quality),
    display_panel_icon=signal(panel.display_panel_icon),
    alert_parameters={alert.show_alert,alert.show_on_map,alert.alert_message,signal(alert.icon_signal_id)},
    custom_status={wall.custom_status.diode==defines.entity_status_diode.yellow,wall.custom_status.label},
    character_corpse_death_cause=corpse.character_corpse_death_cause,
    saved_request_filters=requests(infinity.saved_request_filters),saved_storage_filters=requests(infinity.saved_storage_filters),
    entity_color={c.r,c.g,c.b,c.a},entity_enable_logistics_while_moving=packed.entity_enable_logistics_while_moving,
    entity_logistics_enabled=packed.entity_logistics_enabled,entity_request_from_buffers=packed.entity_request_from_buffers,
    entity_logistic_sections={#sections,sections[1].index,sections[1].multiplier,sections[2].index,sections[2].multiplier},
    linked_belt_type=belt.linked_belt_type,direction=belt.direction==defines.direction.east,link_id=linked.link_id,last_user=id(chest.last_user),
    corpse_loot={#loot,loot.get_item_count("iron-plate")},book_label=book.label,page_count=pages.get_item_count(),
    proxy_target_entity={target==box,target.name,target.position.x,target.position.y,empty.proxy_target_entity==nil},
    temperature=pipe.temperature,craft={machine.crafting_progress,machine.bonus_progress},schedule={flight.current,table.concat(stops,", ")},
    started_pack={started.durability,id(started.quality)},work_orders={orders(burners[2]),orders(doomed),orders(loose),floor.to_be_deconstructed(p.force),orders(lane),orders(splitter)},
    limits={p.hub.get_inventory(defines.inventory.hub_main).get_bar(),collector.get_inventory(defines.inventory.asteroid_collector_output).get_bar()},damaged_tiles=damaged,covered_floor={paved.name,paved.hidden_tile,paved.double_hidden_tile,p.surface.get_tile(-5,-5).name,
        p.surface.get_double_hidden_tile({35,24}),p.surface.get_hidden_tile({34,24})},
    proxy_target_inventory={proxy.proxy_target_inventory==defines.inventory.chest,empty.proxy_target_inventory},
    tick_grown=plant.tick_grown-game.tick,character_corpse_tick_of_death=game.tick-corpse.character_corpse_tick_of_death,
    loader_belt_stack_size_override=loaders,mining_drill_filter_mode=drills,
    book={page(1),page(2)},bar=inv.get_bar(),planner=inv[3].get_entity_filter(1)
}}
