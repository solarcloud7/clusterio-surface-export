-- Gives the incoming one-of-each ship a value the game never sets by itself for each setting it can hold.
-- Two default values match even when a transfer ignores the setting. Runs only in a disposable Gallery.
local readable = require("modules/surface_export/reference-api")
return function(index)
    local p
    for _, x in pairs(game.forces.player.platforms) do if x.index == index then p = x end end
    local s, count, placed, members = assert(p, "missing platform").surface, 0, {}, {}
    local function one(name)
        local found = s.find_entities_filtered{name=name}
        assert(#found == 1, name .. " x" .. #found)
        return found[1]
    end
    -- Names the settings that already hold a value the game never sets by itself.
    local function holds(object, values)
        for key, value in pairs(values) do
            local now = object[key]
            assert(type(value) == "table" or type(value) == "userdata" or now == value or
                type(value) == "number" and math.abs(now - value) < 0.001,
                key .. " was ignored: " .. tostring(value) .. " reads " .. tostring(now))
            members[object.object_name .. "." .. key] = true
            count = count + 1
        end
        return object
    end
    local function set(object, values)
        for key, value in pairs(values) do object[key] = value end
        return holds(object, values)
    end
    local function place(name, x, y, extra)
        local spec = {name=name, position={x, y}, force="player", create_build_effect_smoke=false}
        for key, value in pairs(extra or {}) do spec[key] = value end
        placed[name] = (placed[name] or 0) + 1
        return assert(s.create_entity(spec), name .. " cannot stand at " .. x .. "," .. y)
    end
    local east, south = defines.direction.east, defines.direction.south
    local rare = {name="iron-plate", quality="rare", comparator=">="}
    local plate = {type="item", name="iron-plate", quality="rare", comparator="="}

    set(one("gun-turret"), {ignore_unprioritised_targets=true,
        custom_status={diode=defines.entity_status_diode.yellow, label="gallery"}})
    -- Only a machine with a fluid in its recipe can be turned or mirrored.
    one("cryogenic-plant").set_recipe("fluoroketone")
    set(one("cryogenic-plant"), {mirroring=true, direction=south})
    set(one("arithmetic-combinator"), {combinator_description="gallery arithmetic"})
    set(one("selector-combinator"), {combinator_description="gallery selector", direction=south})
    set(one("display-panel"), {display_panel_text="gallery panel", display_panel_always_show=true,
        display_panel_show_in_chart=true, display_panel_icon={type="item", name="iron-plate", quality="rare"}})
    set(one("infinity-chest"), {remove_unfiltered_items=true,
        infinity_container_filters={{index=1, name="iron-plate", count=5, mode="at-least", quality="uncommon"}}})
    set(one("burner-inserter"), {direction=east, use_filters=true, inserter_filter_mode="blacklist",
        inserter_spoil_priority="spoiled-first", inserter_stack_size_override=1,
        pickup_from_left_lane=true, pickup_from_right_lane=false})
    -- The game moves these when an inserter turns.
    local arm = one("burner-inserter")
    holds(arm, {orientation=0.25, pickup_position=arm.pickup_position, drop_position=arm.drop_position})
    set(one("small-lamp"), {always_on=true, color={r=0.25, g=0.5, b=0.75, a=1}})
    set(one("linked-chest"), {link_id=42})
    set(one("power-switch"), {power_switch_state=true})
    set(one("calcite"), {amount=77})
    set(one("express-splitter"), {splitter_filter=rare, splitter_input_priority="left", splitter_output_priority="right"})
    set(one("lane-splitter"), {splitter_input_priority="right", splitter_output_priority="left"})
    set(one("one-way-valve"), {direction=east})
    set(one("express-transport-belt"), {direction=east})
    set(one("proxy-container"), {proxy_target_entity=one("infinity-chest"), proxy_target_inventory=defines.inventory.chest})
    set(one("heat-pipe"), {temperature=321.5})
    set(one("stone-wall"), {health=45})
    set(one("space-platform-hub"), {providing_to_other_platforms=true, request_missing_construction_materials=false,
        request_from_buffers=false})

    -- Values the save already holds.
    holds(p, {paused=true, schedule=p.schedule})
    holds(one("artillery-turret"), {artillery_auto_targeting=false})
    holds(one("express-loader"), {loader_type="output"})
    holds(one("programmable-speaker"), {parameters=one("programmable-speaker").parameters})
    for _, unbuilt in pairs(s.find_entities_filtered{ghost_name="assembling-machine-3"}) do
        assert(next(unbuilt.tags) and next(unbuilt.insert_plan), "The saved ghosts hold no tags or modules")
        holds(unbuilt, {tags=unbuilt.tags, insert_plan=unbuilt.insert_plan})
    end

    -- Machines the save does not hold.
    set(place("steel-chest", 16.5, 26.5), {force=game.forces.neutral, destructible=false})
    set(place("storage-chest", 12.5, 26.5), {storage_filter={name="iron-plate", quality="rare"}, health=99})
    local requester = place("requester-chest", 14.5, 26.5)
    set(requester, {request_from_buffers=true})
    set(requester.get_requester_point(), {trash_not_requested=true})
    local section = set(requester.get_logistic_sections().add_section(), {group="gallery varied", active=false, multiplier=3})
    section.set_slot(1, {value=plate, min=20})
    holds(section, {filters=section.filters})
    local maker = place("assembling-machine-3", 40.5, 26.5)
    maker.set_recipe("electric-engine-unit", "uncommon")
    -- Switched off, or the craft would finish before the ship is read.
    set(maker, {direction=east, disabled_by_script=true, crafting_progress=0.375, bonus_progress=0.25,
        protected=true, local_effect={speed=0.5}})
    local modules = defines.inventory.crafter_modules
    maker.get_inventory(modules)[1].set_stack{name="speed-module"}
    local function swap(name) return {{id={name=name}, items={in_inventory={{inventory=modules, stack=0, count=1}}}}} end
    local order = place("item-request-proxy", 40.5, 26.5, {target=maker, modules=swap("speed-module-2"), removal_plan=swap("speed-module")})
    assert(next(order.insert_plan) and next(order.removal_plan), "The machine has no module swap")
    holds(order, {insert_plan=order.insert_plan, removal_plan=order.removal_plan})

    -- Food in a hand keeps ageing while the copy is checked.
    local feeder = set(place("inserter", 20.5, 26.5), {disabled_by_script=true})
    assert(feeder.held_stack.set_stack{name="nutrients", count=1})

    -- Unbuilt machines.
    local function ghost(name, x, y, values)
        return set(place("entity-ghost", x, y, {inner_name=name, direction=values.direction}), values)
    end
    ghost("assembling-machine-3", 12.5, 40.5, {}).set_recipe("electric-engine-unit", "rare")
    ghost("inserter", 16.5, 40.5, {direction=south, use_filters=true, inserter_filter_mode="blacklist",
        inserter_stack_size_override=2}).set_filter(1, rare)
    ghost("splitter", 20.5, 40, {direction=east, splitter_filter=rare, splitter_input_priority="right"})
    ghost("small-lamp", 12.5, 44.5, {always_on=true})
    ghost("display-panel", 14.5, 44.5, {display_panel_text="unbuilt panel"})
    ghost("constant-combinator", 16.5, 44.5, {combinator_description="unbuilt signals"})
        .get_or_create_control_behavior().sections[1].set_slot(1, {value=plate, min=7})
    ghost("requester-chest", 18.5, 44.5, {request_from_buffers=true})

    -- Items, once in a chest and once on the floor.
    local chest = one("storage-chest").get_inventory(defines.inventory.chest)
    local slot = 0
    local function item(spec, values)
        slot = slot + 1
        assert(chest[slot].set_stack(spec))
        local loose = place("item-on-ground", 30.5 + slot * 2, 40.5, {stack=spec}).stack
        for _, stack in ipairs{chest[slot], loose} do
            if stack.is_blueprint then
                stack.set_blueprint_entities{{entity_number=1, name="iron-chest", position={0.5, 0.5}, bar=3}}
            end
            if values then set(stack, values) end
            holds(stack, {count=spec.count})
            if stack.name == "spidertron" then stack.create_grid() end
            if stack.name == "power-armor-mk2" then
                -- One of each kind, partly charged, then one still planned and one marked for removal.
                for name in pairs(prototypes.get_equipment_filtered{}) do
                    local fitted = name ~= "equipment-ghost" and stack.grid.put{name=name}
                    if fitted and fitted.type == "electric-energy-interface-equipment" then
                        set(fitted, {electric_buffer_size=5000, power_production=12, power_usage=34})
                    end
                    if fitted and fitted.max_energy > 0 then set(fitted, {energy=fitted.max_energy * 0.4}) end
                end
                assert(stack.grid.put{name="battery-equipment", quality="rare", ghost=true})
                assert(stack.grid.order_removal(stack.grid.find("belt-immunity-equipment")))
            elseif stack.grid then
                set(stack.grid, {inhibit_movement_bonus=true})
                set(stack.grid.put{name="battery-equipment"}, {energy=1234})
                set(stack.grid.put{name="energy-shield-equipment"}, {shield=12.5})
            end
        end
    end
    item({name="assembling-machine-1", count=2, quality="rare"}, {health=0.5})
    item({name="firearm-magazine", count=3}, {ammo=4})
    item({name="repair-pack", count=2}, {durability=77})
    item({name="raw-fish", count=2}, {spoil_percent=0.25})
    item({name="spidertron", count=1}, {entity_label="gallery spider", entity_color={r=0.75, g=0.5, b=0.25, a=1},
        entity_logistics_enabled=false, entity_enable_logistics_while_moving=false, entity_request_from_buffers=false,
        entity_driver_is_gunner=true, entity_auto_target_with_gunner=true, entity_auto_target_without_gunner=false})
    item({name="blueprint", count=1}, {label="gallery plan", label_color={r=1, g=0.5, b=0, a=1}, allow_manual_label_change=false})
    item({name="modular-armor", count=1})
    item({name="power-armor-mk2", count=1, quality="legendary"})
    item({name="deconstruction-planner", count=1}, {entity_filters={{name="stone-wall", quality="rare", comparator="="}}})

    -- The hub is full and has none of the parts, so these orders stay open.
    p.hub.insert{name="wood", count=1000000}
    local doomed = place("stone-wall", 22.5, 44.5)
    assert(one("burner-inserter").order_upgrade{target={name="fast-inserter", quality="legendary"}, force=p.force})
    assert(doomed.order_deconstruction(p.force))
    assert(one("express-transport-belt").order_upgrade{target={name="turbo-transport-belt", quality="rare"}, force=p.force})
    assert(one("express-splitter").order_deconstruction(p.force))
    p.hub.get_inventory(defines.inventory.hub_main).set_bar(30)
    p.damage_tile{position={22, 44}, damage=12.5}
    one("biolab").set_stored_durability("space-science-pack", {durability=0.625, quality="uncommon"})
    p.get_schedule().set_allow_unloading({schedule_index=1}, false)
    assert(not p.get_schedule().get_records()[1].allows_unloading)
    place("pump", 30.5, 45).set_fluid_filter(1, "water")
    assert(#p.damaged_tiles == 1 and doomed.to_be_deconstructed())
    for _, member in pairs{"LuaEntity.get_upgrade_target", "LuaEntity.to_be_deconstructed", "LuaSpacePlatform.damaged_tiles",
        "LuaEntity.get_stored_durability"} do
        members[member] = true
        count = count + 1
    end

    -- Every circuit setting any machine here has. The new value follows from the current one, so new settings need no edit.
    local on = {type="virtual", name="signal-Y"}
    local condition = {first_signal=on, comparator="<", constant=7}
    set(one("display-panel").get_or_create_control_behavior(), {records={{text="first", condition=condition, icon=on}, {text="second"}}})
    set(one("programmable-speaker").get_or_create_control_behavior(), {circuit_parameters={signal_value_is_pitch=true,
        stop_playing_sounds=true, instrument_id=2, note_id=3}})
    -- The signal trial reads this combinator's first output, so that stays.
    local decider = one("decider-combinator").get_or_create_control_behavior()
    set(decider, {parameters={conditions={condition, {first_signal=on, second_signal=plate, comparator=">=", compare_type="and",
        first_signal_networks={red=true, green=false}}},
        outputs={decider.parameters.outputs[1], {signal=on, copy_count_from_input=false, constant=9}}}})
    -- The condition never holds, so the lab starts no research.
    set(one("biolab").get_or_create_control_behavior(), {research_conditions={{name="automation", count=2,
        condition={first_signal=on, comparator=">", constant=7}}}})
    set(one("selector-combinator").get_or_create_control_behavior(), {parameters={operation="random", random_update_interval=25}})
    -- Machines with circuit settings that the save does not hold or that another setting here needs undisturbed.
    place("radar", 26.5, 45.5)
    place("splitter", 34, 45.5)
    set(place("biochamber", 38.5, 45.5).burner, {currently_burning={name="nutrients", quality="rare"}, remaining_burning_fuel=54321, heat=4321})
    place("stone-furnace", 43, 45)
    -- A circuit would replace the filters these hold, and circuit recipes have their own case on the other test ship.
    local busy, tried = {["burner-inserter"]=true, ["express-splitter"]=true}, {circuit_set_recipe=true}
    local swept, same = {}, {}
    local function other(name, now)
        if type(now) == "boolean" then return {not now} end
        if type(now) == "number" then return {now + 1, now - 1} end
        if type(now) == "table" and now.comparator then return {condition} end
        if type(now) == "table" and now.red ~= nil and now.green ~= nil then return {{red=false, green=true}} end
        if now == nil or type(now) == "table" and now.name then return {on} end
        return {}
    end
    local function matches(value, now)
        if type(value) ~= "table" then return value == now end
        for key, part in pairs(value) do
            if type(now) ~= "table" or not matches(part, now[key]) and not (key == "type" and now[key] == nil) then return false end
        end
        return true
    end
    for _, entity in pairs(s.find_entities_filtered{}) do
        local got, control = pcall(function() return entity.get_or_create_control_behavior() end)
        if got and control and entity.type ~= "entity-ghost" and not busy[entity.name] then
            for _, name in ipairs(readable[control.object_name]) do
                local key = control.object_name .. "." .. name
                if not swept[key] and not members[key] and not tried[name] then
                    local ok, now = pcall(function() return control[name] end)
                    for _, value in ipairs(ok and other(name, now) or {}) do
                        if pcall(function() control[name] = value end) and matches(value, control[name]) then
                            swept[key] = {control, name, value}
                            break
                        end
                    end
                end
            end
        end
    end
    -- One setting can switch another off again. Only those still standing were tried.
    for key, row in pairs(swept) do
        if matches(row[3], row[1][row[2]]) then members[key], count = true, count + 1 else same[#same + 1] = key end
    end

    p.get_schedule().add_interrupt{name="gallery fuel", inside_interrupt=true, conditions={{type="fuel_item_count_any",
        condition={first_signal={type="item", name="coal"}, comparator="<", constant=5}}},
        targets={{station="nauvis", wait_conditions={{type="time", ticks=600}}}}}
    return {count=count, placed=placed, members=members, undone=same}
end
