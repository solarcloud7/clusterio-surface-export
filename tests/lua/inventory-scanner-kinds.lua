local root = "docker/seed-data/external_plugins/surface_export/module/"
local env = setmetatable({storage = {}, game = {tick = 1}, log = function() end,
    prototypes = {item = {packed = {get_spoil_ticks = function() return 100 end}}},
    defines = {inventory = {item_main = 1}}}, {__index = _G})
env.require = function(name)
    if name:find("utils/util", 1, true) then return {QUALITY_NORMAL = "normal", pcall_warn = function(_, fn) fn() end} end
    return {}
end
local scanner = assert(loadfile(root .. "export_scanners/inventory-scanner.lua", "t", env))()

local function fake_stack(name, values, unsupported, flags)
    local base = {valid_for_read = true, name = name, count = 1, quality = {name = "normal"}, prototype = {type = "item"},
        is_blueprint = false, is_blueprint_book = false, is_upgrade_item = false, is_deconstruction_item = false,
        is_item_with_tags = false, is_item_with_label = false, is_item_with_inventory = false}
    for key, value in pairs(flags or {}) do base[key] = value end
    return setmetatable({}, {__index = function(_, key)
        if base[key] ~= nil then return base[key] end
        if unsupported[key] then error(key .. " is not available on " .. name) end
        return values[key]
    end})
end
local function same(a, b)
    if type(a) ~= "table" or type(b) ~= "table" then return a == b end
    for k, v in pairs(a) do if not same(v, b[k]) then return false end end
    for k in pairs(b) do if a[k] == nil then return false end end
    return true
end

local deserializer_env
deserializer_env = setmetatable({require = function(name)
    if name:find("deserializer-items", 1, true) then return assert(loadfile(root .. "core/deserializer-items.lua", "t", deserializer_env))() end
    if name:find("deserializer-behaviors", 1, true) then return assert(loadfile(root .. "core/deserializer-behaviors.lua", "t", deserializer_env))() end
    return name:find("inventory-scanner", 1, true) and scanner or env.require(name)
end}, {__index = env})
local writer = assert(loadfile(root .. "core/deserializer.lua", "t", deserializer_env))()

do
    local restore_env = setmetatable({require = function(name)
        if name:find("core/deserializer", 1, true) then return writer end
        return {INSERTER_BONUSES = {"bulk_inserter_capacity_bonus", "inserter_stack_size_bonus"}}
    end}, {__index = env})
    local hands = assert(loadfile(root .. "import_phases/active_state_restoration.lua", "t", restore_env))()
    local function round_trip(name, prop, amount, kind)
        local stack = fake_stack(name, {health=0.75, [prop]=amount}, {}, {prototype={type=kind}})
        local saved = scanner.extract_inserter_held_item({valid=true, held_stack=stack})
        assert(saved[prop] == amount and saved.health == 0.75)
        local slot = {valid_for_read=false, prototype={type=kind}}
        slot.set_stack = function(item)
            assert(not slot.valid_for_read and item[prop] == nil)
            slot.name, slot.count, slot.valid_for_read = item.name, item.count, true
            slot.health, slot[prop] = 1, 10
            return true
        end
        local records = {{entity_id=1, specific_data={held_item=saved}}}
        local control = {circuit_set_stack_size=true}
        local map = {{valid=true, type="inserter", held_stack=slot, inserter_stack_size_override=1, get_control_behavior=function() return control end}}
        local place = slot.set_stack
        slot.set_stack = function(item)
            assert(map[1].inserter_stack_size_override == 0 and not control.circuit_set_stack_size, "a lowered limit would clip the hand")
            return place(item)
        end
        local restored, failed = hands.restore_held_items_only(records, map)
        assert(map[1].inserter_stack_size_override == 1 and control.circuit_set_stack_size, "the hand's own limit was lost")
        assert(restored == 1 and failed == 0 and slot[prop] == amount and slot.health == 0.75)
        assert(hands.restore_held_items_only(records, map) == 0)
    end
    round_trip("hand-ammo", "ammo", 7, "ammo")
    round_trip("hand-ammo", "ammo", 3, "ammo")
    round_trip("hand-repair", "durability", 150, "repair-tool")
    do
        local values, refuse = {bulk_inserter_capacity_bonus = 0, inserter_stack_size_bonus = 5}, nil
        local force = setmetatable({}, {__index = values, __newindex = function(_, bonus, value)
            assert(value ~= 254 or bonus ~= refuse, "refused")
            values[bonus] = value
        end})
        restore_env.game = {forces = {player = force}}
        local during
        assert(hands.with_full_room({}, function() during = {values.bulk_inserter_capacity_bonus, values.inserter_stack_size_bonus} return "filled" end) == "filled")
        assert(during[1] == 254 and during[2] == 254, "hands and machines were filled with less room than they could need")
        local function own() return values.bulk_inserter_capacity_bonus == 0 and values.inserter_stack_size_bonus == 5 end
        assert(own() and not pcall(hands.with_full_room, {}, function() error("no room") end) and own(), "a failed fill was hidden or changed the research")
        for bonus in pairs({bulk_inserter_capacity_bonus = true, inserter_stack_size_bonus = true}) do
            refuse = bonus
            assert(not pcall(hands.with_full_room, {}, function() end) and own(), "a refused raise changed the destination's research")
        end
    end
    print("PASS held stacks retain per-item ammunition, health and durability through placement")
end

do
    local plate = {health = 1}
    local off = {durability = true, ammo = true, custom_description = true}
    for i = 1, 3 do
        local entry = scanner.extract_item_properties(fake_stack("iron-plate", plate, off))
        assert(same(entry, {name = "iron-plate", count = 1, quality = "normal", health = 1}), "plate " .. i .. " changed")
    end
    print("PASS a stack whose item does not support some attributes is captured the same on every stack")
end

do
    local none = scanner.extract_item_properties(fake_stack("modular-armor", {health = 1, grid = {valid = true, equipment = false}}, {ammo = true}))
    assert(none.grid == nil, "a grid without equipment was captured")
    local fitted = scanner.extract_item_properties(fake_stack("modular-armor", {health = 1, grid = {valid = true, equipment = {}}}, {ammo = true}))
    assert(type(fitted.grid) == "table", "a grid with equipment was not captured on a later stack of the same item")
    local tagged = fake_stack("blueprint", {health = 1}, {durability = true, ammo = true}, {is_item_with_tags = true,
        export_stack = function() return "EXPORTED" end})
    assert(scanner.extract_item_properties(tagged).export_string == "EXPORTED", "an item with tags was not exported")
    assert(scanner.extract_item_properties(tagged).export_string == "EXPORTED", "the export was skipped on a later stack")
    print("PASS grids are captured per stack and tagged items are exported on every stack")
end

do
    local first = scanner.extract_item_properties(fake_stack("firearm-magazine", {ammo = 5, health = 1}, {durability = true, custom_description = true}))
    local second = scanner.extract_item_properties(fake_stack("firearm-magazine", {ammo = 2, health = 0.5}, {durability = true, custom_description = true}))
    assert(first.ammo == 5 and second.ammo == 2 and second.health == 0.5,
        "per-stack values were not read for a supported attribute, or another item's unsupported attribute leaked across names")
    local tool = scanner.extract_item_properties(fake_stack("repair-pack", {durability = 0.25, health = 1}, {ammo = true, custom_description = true}))
    assert(tool.durability == 0.25 and tool.ammo == nil)
    print("PASS attribute values stay per stack")
end

do
    local ammo = {prototype = {type = "ammo"}}
    local failed = fake_stack("piercing-rounds-magazine", {}, {ammo = true}, ammo)
    assert(not pcall(scanner.extract_item_properties, failed), "unknown rounds cannot ship as a full magazine")
    local next_stack = fake_stack("piercing-rounds-magazine", {ammo = 3}, {}, ammo)
    assert(scanner.extract_item_properties(next_stack).ammo == 3, "an earlier read error suppressed a later reading")
    local tool = fake_stack("repair-pack", {durability = 300}, {}, {prototype = {type = "repair-tool"}})
    assert(not pcall(scanner.verify_item_state, tool, {durability = 150}), "a no-op durability write was accepted")
    local bp = fake_stack("blueprint", {}, {}, {is_blueprint = true, export_stack = function() error("unavailable") end})
    assert(not pcall(scanner.extract_item_properties, bp), "a failed blueprint read became a blank stack")
    for _,key in ipairs({"grid", "spoil_percent"}) do
        local item = fake_stack("modular-armor", {health=1}, {[key]=true})
        assert(not pcall(scanner.extract_item_properties, item), "failed " .. key .. " read became default state")
    end
end

do
    local function empty_slot()
        local slot = {valid_for_read = false}
        slot.clear = function() slot.valid_for_read = false end
        slot.set_stack = function(item)
            slot.name, slot.count, slot.quality, slot.valid_for_read = item.name, item.count, {name = item.quality or "normal"}, true
            slot.health = 1
        end
        return slot
    end
    -- A floor item keeps its wear, or is counted as lost.
    do
        local dropped, stuck
        local surface = {create_entity = function(spec)
            local stack = empty_slot()
            stack.set_stack(spec.stack)
            stack.durability, stack.ammo = 300, 10
            dropped = {valid = true, stack = setmetatable({}, {__index = stack, __newindex = function(_, key, value)
                if stuck then error("read only") end
                stack[key] = value
            end}), destroy = function() dropped.valid = false end}
            return dropped
        end}
        local record = {type = "item-on-ground", name = "repair-pack", count = 2, quality = "rare", position = {x = 1, y = 2},
            health = 0.5, durability = 77, ammo = 3}
        local made = assert(writer.create_ground_item(surface, record)).stack
        assert(made.health == 0.5 and made.durability == 77 and made.ammo == 3 and made.quality.name == "rare" and made.count == 2)
        stuck = true
        assert(writer.create_ground_item(surface, record) == nil and not dropped.valid, "a floor item lost its wear unnoticed")
    end
    local slot = empty_slot()
    -- import_stack returns 0 for a full import, -1 when it dropped something and 1 when it wrote nothing.
    for _, case in ipairs({{0, "blueprint", true}, {-1, "blueprint", false}, {1, "blueprint", false}, {0, "blueprint-book", false}}) do
        slot.import_stack = function() slot.name = case[2] return case[1] end
        local keeps = scanner.export_string_keeps_identity({inventory = {valid = true, slot}}, "blueprint", "normal", 1, "text")
        assert(keeps == case[3] and not slot.valid_for_read, "import " .. case[1] .. " as " .. case[2] .. " was judged wrong")
        scanner.new_item_state_cache = function() return {inventory = {valid = true, slot}} end
        scanner.release_item_state_cache = function() end
        for _, session in ipairs({writer.new_item_state_session(), false}) do
            local live, writes = empty_slot(), 0
            live.import_stack = function() writes = writes + 1 return 0 end
            scanner.forget_item_kinds()
            live.prototype, live.is_blueprint, live.export_stack = {type = "blueprint"}, true, function() return "text" end
            -- The string already holds the contents, so clearing or filling this inventory is an error.
            live.is_item_with_inventory, live.get_inventory = true, function() return {valid = true} end
            live.is_item_with_label, live.allow_manual_label_change = true, true
            local item = {name = "blueprint", count = 1, slot = 2, health = 0.5, export_string = "text", nested_inventory = {},
                label = {text = "plan", allow_manual_change = false}}
            local chest = {valid = true, name = "chest", type = "container", get_inventory = function()
                return {empty_slot(), live, clear = function() end}
            end}
            writer.restore_inventories(chest, {specific_data = {inventories = {{type = "item_main", items = {item}}}}}, nil, session or nil)
            assert(live.name == "blueprint" and live.health == 0.5 and live.label == "plan" and live.allow_manual_label_change == false,
                "an item left its slot, or lost what its text leaves out")
            assert(writes == (keeps and 1 or 0), "a string that would change the item was written")
            assert(not session or session.applied == writes and session.declined == 1 - writes and session.failed == 0,
                "a declined string was not counted")
        end
    end
    -- Whatever an item loses while it is placed must count as failed, which refuses the transfer.
    local function place(item, change)
        local slot, equipment = empty_slot(), {}
        local grid = {valid = true, equipment = equipment, inhibit_movement_bonus = false, clear = function() end, put = function(spec)
            assert(spec.name ~= "equipment-ghost", "the game refuses a planned item by this name")
            local part = {name = spec.ghost and "equipment-ghost" or spec.name, type = spec.ghost and "equipment-ghost" or spec.name == "source" and "electric-energy-interface-equipment" or "battery-equipment",
                ghost_name = spec.ghost and spec.name, position = spec.position, quality = {name = spec.quality}, energy = 0, to_be_removed = false}
            equipment[#equipment + 1] = part
            return part
        end, order_removal = function(part) part.to_be_removed = true end}
        slot.prototype = {type = "item-with-entity-data"}
        slot.create_grid = function() slot.grid = grid return grid end
        local set = slot.set_stack
        slot.set_stack = function(...) set(...) slot.spoil_percent = 0 end
        if change then change(slot, grid) end
        local session = writer.new_item_state_session()
        item.name, item.count, item.quality, item.slot = "packed", 1, "normal", 1
        local chest = {valid = true, name = "chest", type = "container", get_inventory = function() return {slot, clear = function() end} end}
        writer.restore_inventories(chest, {specific_data = {inventories = {{type = "item_main", items = {item}}}}}, nil, session)
        return session.failed, slot
    end
    local gear = {inhibit_movement_bonus = true, equipment = {{name = "battery", position = {x = 0, y = 0}, quality = "rare", energy = 7}}}
    local failed, tank = place({health = 0.5, grid = gear})
    assert(failed == 0 and tank.health == 0.5 and tank.grid.inhibit_movement_bonus == true and tank.grid.equipment[1].energy == 7,
        "a packed vehicle lost its equipment")
    local planned = {inhibit_movement_bonus = false, equipment = {
        {name = "equipment-ghost", ghost_name = "battery", position = {x = 0, y = 0}, quality = "rare", energy = 0},
        {name = "battery", to_be_removed = true, position = {x = 1, y = 0}, quality = "normal", energy = 0}}}
    failed, tank = place({grid = planned})
    assert(failed == 0 and tank.grid.equipment[1].ghost_name == "battery" and tank.grid.equipment[2].to_be_removed, "planned equipment was lost")
    local source = {inhibit_movement_bonus = false, equipment = {{name = "source", position = {x = 0, y = 0}, quality = "normal", energy = 40,
        power = {electric_buffer_size = 50, power_production = 12, power_usage = 34}}}}
    failed, tank = place({grid = source})
    assert(failed == 0 and tank.grid.equipment[1].electric_buffer_size == 50 and tank.grid.equipment[1].power_usage == 34, "a power source's settings were lost")
    assert(place({grid = source}, function(_, grid) local put = grid.put grid.put = function(spec)
        return setmetatable(put(spec), {__newindex = function(part, key, value) if key ~= "power_production" then rawset(part, key, value) end end})
    end end) == 1, "a lost power setting was not counted")
    assert(place({grid = planned}, function(_, grid) grid.order_removal = function() end end) == 1, "a lost removal mark was not counted")
    -- Player gear saved by a published version can still wait for its owner. It holds less.
    assert(place({grid = {equipment = gear.equipment}}) == 0, "gear from a published version was withheld")
    assert(place({grid = gear}, function(slot) slot.create_grid = function() end end) == 1, "a packed vehicle lost its equipment unnoticed")
    assert(place({grid = gear}, function(_, grid) grid.put = function() end end) == 1, "lost equipment was not counted")
    assert(place({durability = 5}) == 1, "a setting the item does not take was not counted")
    for lost, share in pairs({[0] = 0.51, [1] = 0.53}) do
        assert(place({spoil_percent = 0.5}, function(slot)
            local set = slot.set_stack
            slot.set_stack = function(...) set(...) setmetatable(slot, {__index = {spoil_percent = share}, __newindex = function() end}) slot.spoil_percent = nil end
        end) == lost, "a share of " .. share .. " was judged wrong")
    end
    local belt_food = fake_stack("packed", {spoil_percent = 0.51}, {})
    scanner.verify_item_state(belt_food, {spoil_percent = 0.5}) -- one tick apart
    assert(not pcall(scanner.verify_item_state, belt_food, {spoil_percent = 0.48}), "food on a belt was not compared")
    local section = {group = "Fuel", active = true, filters = {{name = "coal"}}}
    local tag = fake_stack("packed-list", {entity_logistic_sections = {sections = {section}}}, {}, {prototype = {type = "item-with-entity-data"}})
    local function lists(change) return pcall(scanner.verify_item_state, tag, {entity_data = {entity_logistic_sections = {sections = {change}}}}) end
    assert(lists({group = "Fuel", active = true, filters = {{name = "wood"}}}), "a shared list with the destination's entries was refused")
    assert(not lists({group = "Fuel", active = false, filters = {{name = "coal"}}}), "a switched-off list was not compared")
    -- The game may rewrite a blueprint's text when it pastes it. Only its own result is accepted.
    local scratch = empty_slot()
    scratch.import_stack = function(text) scratch.text = text return text == "broken" and 1 or 0 end
    scratch.export_stack = function() return "pasted " .. scratch.text end
    local destroyed = 0
    env.game.create_inventory = function() return {scratch, destroy = function() destroyed = destroyed + 1 end} end
    local function reads(wanted, seen)
        return pcall(scanner.verify_item_state, fake_stack("blueprint", {}, {}, {is_blueprint = true,
            export_stack = function() return seen end}), {name = "blueprint", export_string = wanted})
    end
    assert(reads("plan", "plan") and destroyed == 0, "an unchanged text was pasted again")
    assert(reads("plan", "pasted plan") and destroyed == 1, "the game's own result was refused")
    assert(not reads("plan", "pasted other") and not reads("broken", "pasted broken") and destroyed == 3, "another text was accepted")

    local hand_env = setmetatable({require = function(name)
        return name:find("machine-text", 1, true) and dofile(root .. "utils/machine-text.lua") or scanner
    end}, {__index = env})
    local check_hand = assert(loadfile(root .. "validators/inserter-hand.lua", "t", hand_env))()
    local food = {spoil_percent = 0.5, health = 1}
    local arm = {valid = true, type = "inserter", name = "inserter", position = {x = 1, y = 2}}
    local stack = fake_stack("packed", food, {}, {valid = true, is_ammo = false, is_tool = false})
    arm.held_stack = stack
    local reading, record = {}, {name = "inserter", entity_id = 1, specific_data = {held_item = scanner.extract_item_properties(stack)}}
    assert(check_hand(arm, record, reading, true) == nil)
    for share, detail in pairs({[0.5] = false, [0.51] = false, [0.49] = false, [0.53] = true, [0.47] = true}) do
        food.spoil_percent = share
        assert((check_hand(arm, record, reading) ~= nil) == detail, "held food at " .. share .. " was judged wrong")
    end
    local function vehicle(entries)
        food.spoil_percent, food.entity_logistic_sections = 0.5, {sections = {{group = "Fuel", filters = {{name = entries}}}}}
        stack = fake_stack("packed", food, {}, {valid = true, is_ammo = false, is_tool = false, prototype = {type = "item-with-entity-data"}})
        arm.held_stack = stack
    end
    vehicle("coal")
    record.specific_data.held_item = scanner.extract_item_properties(stack)
    assert(check_hand(arm, record, reading, true) == nil)
    vehicle("wood")
    assert(check_hand(arm, record, reading) == nil, "a held vehicle was refused over the destination's own shared list")
    print("PASS an exported item is written only when a trial import keeps all of it")
end

do
    -- A book's text already holds its pages. Clearing them to restore the saved list would empty the book for good.
    scanner.forget_item_kinds()
    local page = fake_stack("blueprint", {}, {}, {is_blueprint = true, export_stack = function() return "page" end})
    local text, pages, rows = "", {valid = true, find_empty_stack = function() end}, {}
    pages.clear = function() text, pages[1] = "", nil end
    local book = {valid_for_read = true, name = "blueprint-book", count = 1, quality = {name = "normal"}, prototype = {type = "item"},
        is_blueprint_book = true, is_item_with_inventory = true, get_inventory = function() return pages end,
        export_stack = function() return text end, import_stack = function(value) text, pages[1] = value, page return 0 end}
    local modules = {["core/deserializer"] = writer, ["export_scanners/inventory-scanner"] = scanner,
        ["utils/version-compat"] = {belt_force_insert_at = function() rows[1] = {unique_id = 1, stack = book} end}}
    local belts = assert(loadfile(root .. "import_phases/belt_restoration.lua", "t", setmetatable({
        require = function(name) return modules[name:gsub("^modules/surface_export/", "")] or env.require(name) end,
        prototypes = {item = {["blueprint-book"] = {}}, quality = {normal = {}}}}, {__index = env})))()
    belts.export_string_keeps_identity = function() return true end
    local belt = {valid = true, get_transport_line = function()
        return {line_length = 1, get_detailed_contents = function() return rows end}
    end}
    local saved = {export_string = "pages", nested_inventory = {scanner.extract_item_properties(page)}}
    local placed, _, wrong, _, states = belts.restore_side_groups({{members = {{id = 1, li = 1}}, item_source_positions = {1, 1, 128},
        slots = {{n = "blueprint-book", q = "normal", ct = 1, st = saved}}}}, {belt})
    assert(placed == 1 and wrong == 0 and states.applied == 1 and text == "pages" and pages[1] == page, "a book on a belt lost its pages")
    print("PASS a blueprint book on a belt keeps its pages")
end
