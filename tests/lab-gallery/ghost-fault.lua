-- Inserted only in the private negative run, after restoration and before the gate.
-- Read both positions now. A refusal can discard the entire platform this tick.
do
    local fault = storage.sx_gallery_ghost
    if fault and fault.x then
        local function ghost(x)
            local found = job.target_surface.find_entities_filtered{
                type="entity-ghost",position={x,7.5},radius=0.1
            }
            assert(#found == 1 and found[1].ghost_name == "assembling-machine-3")
            return found[1]
        end
        local target = ghost(fault.x)
        for id,entity in pairs(entity_map) do
            if entity == target then fault.id = id end
        end
        fault.count = fault.count + 1
        fault.before = target.item_requests
        target.insert_plan = {}
        fault.after = #target.item_requests
        local peer = ghost(fault.x == 9.5 and 14.5 or 9.5)
        fault.peer = peer.item_requests
        fault.peerPlan = #peer.insert_plan
    end
end
-- Take one joule from the accumulator after its charge was restored.
do
    local fault = storage.sx_gallery_energy
    if fault then
        local found = job.target_surface.find_entities_filtered{name="accumulator"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].energy
        found[1].energy = fault.before - 1
        fault.after = found[1].energy
    end
end
-- Number the platform although no other one here has its name.
do
    local fault = storage.sx_gallery_platform
    if fault then
        fault.count = fault.count + 1
        fault.before = job.target_platform.name
        job.target_platform.name = fault.before .. " #7"
        fault.after = job.target_platform.name
    end
end
-- Change one constant of the first combinator after its settings were restored.
do
    local fault = storage.sx_gallery_combinator
    if fault then
        local found = job.target_surface.find_entities_filtered{name="arithmetic-combinator",position={16.5,12},radius=0.1}
        assert(#found == 1)
        local control = found[1].get_control_behavior()
        local settings = control.parameters
        fault.count = fault.count + 1
        fault.before = settings.second_constant
        settings.second_constant = fault.before + 1
        control.parameters = settings
        fault.after = control.parameters.second_constant
    end
end
-- Burn one joule of the inserter's coal after its fuel was restored.
do
    local fault = storage.sx_gallery_fuel
    if fault then
        local found = job.target_surface.find_entities_filtered{name="burner-inserter",position={16.5,14.5},radius=0.1}
        assert(#found == 1)
        local burner = found[1].burner
        fault.count = fault.count + 1
        fault.before = burner.remaining_burning_fuel
        burner.remaining_burning_fuel = fault.before - 1
        fault.after = burner.remaining_burning_fuel
    end
end
-- Make one loader filter mean normal quality after its filters were restored.
do
    local fault = storage.sx_gallery_filter
    if fault then
        local found = job.target_surface.find_entities_filtered{name="turbo-loader",position={9.5,2},radius=1}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].get_filter(2).quality
        found[1].set_filter(2, {name="iron-plate",quality="normal",comparator="="})
        fault.after = found[1].get_filter(2).quality
    end
end
-- Make one inserter filter mean better than normal instead of better than rare.
do
    local fault = storage.sx_gallery_arm
    if fault then
        local found = job.target_surface.find_entities_filtered{name="bulk-inserter"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].get_filter(3).quality
        found[1].set_filter(3, {name="steel-plate",quality="normal",comparator=">"})
        fault.after = found[1].get_filter(3).quality
    end
end
-- Give the unbuilt machine another recipe after its settings were pasted.
do
    local fault = storage.sx_gallery_ghost_recipe
    if fault then
        local found = job.target_surface.find_entities_filtered{ghost_name="assembling-machine-3",position={8.5,-4.5},radius=0.1}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].get_recipe().name
        found[1].set_recipe("iron-gear-wheel","rare")
        fault.after = found[1].get_recipe().name
    end
end
-- Refill the magazine the inserter holds. The item count stays the same.
do
    local fault = storage.sx_gallery_hand
    if fault then
        local found = job.target_surface.find_entities_filtered{name="bulk-inserter"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].held_stack.ammo
        found[1].held_stack.ammo = 10
        fault.after = found[1].held_stack.ammo
    end
end
-- Raise one amount in the hub's requests and one in a combinator's signals.
do
    local function raise(fault, section, item)
        local slot = section.get_slot(1)
        assert(slot.value.name == item)
        fault.count = fault.count + 1
        fault.before = slot.min
        section.set_slot(1, {value=slot.value,min=slot.min+1})
        fault.after = section.get_slot(1).min
    end
    local requests, signals = storage.sx_gallery_request, storage.sx_gallery_signal
    if requests then
        for _, section in pairs(job.target_platform.hub.get_requester_point().sections) do
            if section.group == "gallery-requests" then raise(requests, section, "stone") end
        end
    end
    if signals then
        local found = job.target_surface.find_entities_filtered{name="constant-combinator"}
        assert(#found == 1)
        raise(signals, found[1].get_control_behavior().get_section(1), "iron-plate")
    end
end
-- Cancel one order, repair the floor or a wall, cut a wire, take back part of a craft, cool a heat pipe, or change
-- the schedule, after they were restored.
do
    local upgrade, removal, floor = storage.sx_gallery_upgrade, storage.sx_gallery_removal, storage.sx_gallery_floor
    local pack, paved, buried = storage.sx_gallery_pack, storage.sx_gallery_paved, storage.sx_gallery_buried
    local wire, damage = storage.sx_gallery_wire, storage.sx_gallery_damage
    local craft, bonus = storage.sx_gallery_craft, storage.sx_gallery_bonus
    local heat, stop, stops = storage.sx_gallery_heat, storage.sx_gallery_stop, storage.sx_gallery_stops
    local p = job.target_platform
    local function lose(fault, read, change)
        fault.count, fault.before = fault.count + 1, read()
        change()
        fault.after = read()
    end
    local function only(name, x, y)
        local found = p.surface.find_entities_filtered{name=name,position={x,y},radius=0.1}
        assert(#found == 1)
        return found[1]
    end
    if upgrade then
        local arm = only("burner-inserter",20.5,14.5)
        lose(upgrade, arm.to_be_upgraded, function() arm.cancel_upgrade(p.force) end)
    end
    if removal then
        local wall = only("stone-wall",25.5,-8.5)
        lose(removal, wall.to_be_deconstructed, function() wall.cancel_deconstruction(p.force) end)
    end
    if pack then
        local lab, name = only("lab",33.5,14.5), "logistic-science-pack"
        lose(pack, function() return lab.get_stored_durability(name).durability end, function() lab.set_stored_durability(name, {durability=0,quality="rare"}) end)
    end
    if wire then
        local red = only("express-loader",27.5,23).get_wire_connector(defines.wire_connector_id.circuit_red,true)
        lose(wire, function() return red.connection_count end, function() red.disconnect_all() end)
    end
    if damage then
        local wall = only("stone-wall",24.5,1.5)
        lose(damage, function() return wall.health end, function() wall.health = wall.max_health end)
    end
    if craft then
        local maker = only("assembling-machine-3",29.5,17.5)
        lose(craft, function() return maker.crafting_progress end, function() maker.crafting_progress = 0.5 end)
    end
    if bonus then
        local maker = only("assembling-machine-3",29.5,17.5)
        lose(bonus, function() return maker.bonus_progress end, function() maker.bonus_progress = 0 end)
    end
    if heat then
        local pipe = only("heat-pipe",15.5,-8.5)
        lose(heat, function() return pipe.temperature end, function() pipe.temperature = pipe.temperature - 1 end)
    end
    if stop then
        local schedule = p.get_schedule()
        lose(stop, function() return schedule.current end, function() schedule.go_to_station(2) end)
    end
    if stops then
        local schedule = p.get_schedule()
        lose(stops, function() return #schedule.get_records() end, function() schedule.remove_record{schedule_index=2} end)
    end
    if floor then
        lose(floor, function() return #p.damaged_tiles end, function() p.repair_tile({34,-9}) end)
    end
    if paved then
        lose(paved, function() return p.surface.get_tile(36,24).hidden_tile end, function()
            for _, name in ipairs{"empty-space","concrete"} do p.surface.set_tiles({{name=name,position={36,24}}}) end
        end)
    end
    if buried then
        lose(buried, function() return p.surface.get_hidden_tile({34,24}) end, function() p.surface.set_hidden_tile({34,24},"empty-space") end)
    end
end
-- Give the lab another name after its own was restored.
do
    local fault = storage.sx_gallery_name
    if fault then
        local found = job.target_surface.find_entities_filtered{name="lab"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].backer_name
        found[1].backer_name = "Someone else"
        fault.after = found[1].backer_name
    end
end
