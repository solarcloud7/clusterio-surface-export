-- A small ship with one of everything that a stored copy has to bring back. `create` builds it, `name` finds it.
-- Every call reads it the same way, so an original, its restored copy and a restored old file can be compared.
-- Nothing on it moves: no machine makes or takes power, the only machine is switched off and the belt is full.
local p
for _,candidate in pairs(game.forces.player.platforms) do
    if candidate.name == name then assert(not p, "duplicate ship"); p = candidate end
end
if create then
    assert(not p, "existing ship")
    p = game.forces.player.create_space_platform{name=name,planet="nauvis",starter_pack="space-platform-starter-pack"}
    p.apply_starter_pack()
    local tiles = {}
    for x=4,16 do for y=-6,6 do tiles[#tiles+1] = {name="space-platform-foundation",position={x,y}} end end
    p.surface.set_tiles(tiles)
    p.surface.set_tiles({{name="concrete",position={15,5}},{name="concrete",position={16,5}}})
end
assert(p and p.valid and p.hub and p.hub.valid, "missing ship")
local surface = p.surface
local function at(proto,x,y,quality)
    if create then
        return assert(surface.create_entity{name=proto,position={x,y},quality=quality,force="player"}, "cannot place "..proto)
    end
    local found = surface.find_entities_filtered{name=proto,position={x,y},radius=0.6}
    assert(#found <= 1, "ambiguous "..proto)
    return found[1]
end
local chamber = at("biochamber",6.5,-3.5,"rare")
local chest,wall = at("steel-chest",10.5,-4.5,"uncommon"),at("stone-wall",12.5,-4.5)
local water,steam = at("storage-tank",6.5,3.5),at("storage-tank",11.5,3.5)
local accumulator,belt = at("accumulator",15,-4),at("transport-belt",9.5,0.5)
local signals,panel = at("constant-combinator",12.5,0.5),at("display-panel",15.5,0.5)
local red,green = defines.wire_connector_id.circuit_red,defines.wire_connector_id.circuit_green
if create then
    chamber.disabled_by_script = true
    chamber.set_recipe("bioflux","normal")
    local crafter = defines.inventory.crafter_input
    assert(chamber.get_inventory(crafter).insert{name="yumako-mash",count=30} == 30)
    assert(chamber.get_inventory(crafter).insert{name="jelly",count=24} == 24)
    local modules = chamber.get_module_inventory()
    assert(modules[1].set_stack{name="speed-module-2",count=1,quality="rare"})
    assert(modules[2].set_stack{name="efficiency-module",count=1})
    assert(modules[4].set_stack{name="productivity-module-3",count=1,quality="legendary"})
    chamber.crafting_progress = 0.25
    local inv = chest.get_inventory(defines.inventory.chest)
    for slot,stack in pairs{[1]={name="iron-plate",count=100},[2]={name="copper-plate",count=7,quality="rare"},
        [5]={name="bioflux",count=3,quality="uncommon",spoil_percent=0.5},[7]={name="firearm-magazine",count=1,quality="rare",ammo=7},
        [9]={name="electronic-circuit",count=11,quality="legendary"}} do
        assert(inv[slot].set_stack(stack), stack.name)
    end
    wall.health = 175
    assert(water.insert_fluid{name="water",amount=12345.5} == 12345.5)
    assert(steam.insert_fluid{name="steam",amount=1000,temperature=500} == 1000)
    accumulator.energy = 1234567.890625
    for line=1,2 do for i=1,4 do assert(belt.get_transport_line(line).insert_at(i/4-0.1,{name="iron-gear-wheel",count=1})) end end
    local section = signals.get_or_create_control_behavior().sections[1]
    section.set_slot(1,{value={type="item",name="iron-plate",quality="rare"},min=42})
    section.set_slot(3,{value={type="virtual",name="signal-A",quality="normal"},min=-7})
    panel.get_or_create_control_behavior().records = {{text="restore-panel",icon={type="item",name="iron-plate"},
        condition={first_signal={type="virtual",name="signal-A"},comparator="<",constant=0}}}
    assert(signals.get_wire_connector(red,true).connect_to(panel.get_wire_connector(red,true)))
    assert(signals.get_wire_connector(green,true).connect_to(water.get_wire_connector(green,true)))
    local cargo = p.hub.get_inventory(defines.inventory.hub_main)
    cargo.clear()
    assert(cargo.insert{name="iron-plate",count=200} == 200)
    assert(cargo.insert{name="processing-unit",count=5,quality="rare"} == 5)
    local requests = p.hub.get_requester_point().sections
    for _,wanted in pairs(requests) do
        if wanted.is_manual then
            wanted.set_slot(1,{value={type="item",name="iron-plate",quality="normal",comparator="="},min=100,max=200,import_from="nauvis"})
            wanted.set_slot(3,{value={type="item",name="copper-plate",quality="rare",comparator="="},min=5})
            break
        end
    end
    p.schedule = {current=1,records={{station="nauvis",wait_conditions={{type="time",compare_type="and",ticks=1000000}}},{station="vulcanus"}}}
    p.paused = false
end
local function stacks(inventory)
    local rows = {}
    for slot=1,inventory and #inventory or 0 do
        local stack = inventory[slot]
        if stack.valid_for_read then rows[#rows+1] = string.format("%d %s %s x%d", slot, stack.name, stack.quality.name, stack.count) end
    end
    return rows
end
local function slots(sections)
    local rows = {}
    for _,section in pairs(sections or {}) do
        if section.is_manual then
            for i=1,section.filters_count do
                local slot = section.get_slot(i)
                if slot.value then
                    rows[#rows+1] = string.format("%d %s %s %d %s %s", i, slot.value.name, slot.value.quality, slot.min or 0,
                        tostring(slot.max or "none"), type(slot.import_from) == "userdata" and slot.import_from.name or slot.import_from or "any")
                end
            end
        end
    end
    return rows
end
local function wires(entity,id)
    local rows = {}
    for _,wire in pairs(entity.get_wire_connector(id,true).connections) do rows[#rows+1] = wire.target.owner.name end
    table.sort(rows)
    return rows
end
local function fluid(tank)
    local held = tank.get_fluid(1)
    return held and string.format("%s %.4f at %.2f", held.name, held.amount, held.temperature) or "empty"
end
-- A reading of something that is gone stays "missing". It must not stop the rest.
local function read(entity,ask) return entity and ask(entity) or "missing" end
local values = {
    machine = read(chamber, function(e)
        local recipe,quality = e.get_recipe()
        return {e.quality.name, recipe and recipe.name or "none", quality and quality.name or "none", e.crafting_progress, e.disabled_by_script}
    end),
    modules = read(chamber, function(e) return stacks(e.get_module_inventory()) end),
    ingredients = read(chamber, function(e) return stacks(e.get_inventory(defines.inventory.crafter_input)) end),
    chest = read(chest, function(e) return {e.quality.name, stacks(e.get_inventory(defines.inventory.chest))} end),
    rounds = read(chest, function(e)
        local stack = e.get_inventory(defines.inventory.chest)[7]
        return stack.valid_for_read and stack.is_ammo and stack.ammo or "missing"
    end),
    wall = read(wall, function(e) return e.health end),
    water = read(water, fluid), steam = read(steam, fluid),
    charge = read(accumulator, function(e) return e.energy end),
    belt = read(belt, function(e)
        local rows = {}
        for line=1,2 do for _,item in pairs(e.get_transport_line(line).get_detailed_contents()) do
            rows[#rows+1] = string.format("%d %.3f %s", line, item.position, item.stack.name)
        end end
        return rows
    end),
    signals = read(signals, function(e) return slots(e.get_or_create_control_behavior().sections) end),
    red = read(panel, function(e) return wires(e,red) end), green = read(water, function(e) return wires(e,green) end),
    panel = read(panel, function(e)
        local rows,control = {},e.get_control_behavior()
        for _,message in pairs(control and control.records or {}) do
            local rule = message.condition or {}
            rows[#rows+1] = string.format("%s %s, %s %s %s", message.text, message.icon and message.icon.name or "none",
                rule.first_signal and rule.first_signal.name or "none", tostring(rule.comparator), tostring(rule.constant))
        end
        return rows
    end),
    cargo = stacks(p.hub.get_inventory(defines.inventory.hub_main)),
    requests = slots(p.hub.get_requester_point().sections),
    floor = {foundation=surface.count_tiles_filtered{name="space-platform-foundation"},concrete=surface.count_tiles_filtered{name="concrete"},
        under=surface.get_tile(15,5).hidden_tile},
    machines = {},
}
for _,entity in pairs(surface.find_entities_filtered{force="player"}) do
    values.machines[entity.name] = (values.machines[entity.name] or 0) + 1
end
local schedule = p.get_schedule()
values.schedule = {schedule.current}
for _,stop in pairs(schedule.get_records()) do
    local wait = (stop.wait_conditions or {})[1]
    table.insert(values.schedule, stop.station.." "..(wait and wait.type.." "..tostring(wait.ticks) or "no wait"))
end
-- How long until the food spoils. It goes on ageing, so this one changes with time.
local food = chest and chest.get_inventory(defines.inventory.chest)[5]
return {engine=script.active_mods.base, tick=game.tick, index=p.index, paused=p.paused, values=values,
    fresh=food and food.valid_for_read and food.name == "bioflux" and food.spoil_tick - game.tick or "missing"}
