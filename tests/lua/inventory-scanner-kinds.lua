local root = "docker/seed-data/external_plugins/surface_export/module/"
local env = setmetatable({storage = {}, game = {tick = 1}, log = function() end,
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

do
    local writer = assert(loadfile(root .. "core/deserializer.lua", "t", env))()
    local restore_env = setmetatable({require = function(name)
        if name:find("core/deserializer", 1, true) then return writer end
        return {INSERTER_BONUSES = {"bulk_inserter_capacity_bonus", "inserter_stack_size_bonus"}}
    end}, {__index = env})
    local hands = assert(loadfile(root .. "import_phases/active_state_restoration.lua", "t", restore_env))()
    local function round_trip(name, prop, amount, kind)
        local stack = fake_stack(name, {health=0.75, [prop]=amount}, {}, {prototype={type=kind}})
        local saved = scanner.extract_inserter_held_item({valid=true, held_stack=stack})
        assert(saved[prop] == amount and saved.health == 0.75)
        local slot = {valid_for_read=false}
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
    local writer = assert(loadfile(root .. "core/deserializer.lua", "t", setmetatable({require = function(name)
        return name:find("inventory-scanner", 1, true) and scanner or env.require(name)
    end}, {__index = env})))()
    local function empty_slot()
        local slot = {valid_for_read = false}
        slot.clear = function() slot.valid_for_read = false end
        slot.set_stack = function(item)
            slot.name, slot.count, slot.quality, slot.valid_for_read = item.name, item.count, {name = item.quality or "normal"}, true
            slot.health = 1
        end
        return slot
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
            live.is_item_with_inventory, live.get_inventory = true, function() error("the string already holds the contents") end
            local item = {name = "blueprint", count = 1, slot = 2, health = 0.5, export_string = "text", nested_inventory = {}}
            local chest = {valid = true, name = "chest", type = "container", get_inventory = function()
                return {empty_slot(), live, clear = function() end}
            end}
            writer.restore_inventories(chest, {specific_data = {inventories = {{type = "item_main", items = {item}}}}}, nil, session or nil)
            assert(live.name == "blueprint" and live.health == (keeps and 1 or 0.5), "an item left its slot, or a declined one lost what could be kept")
            assert(writes == (keeps and 1 or 0), "a string that would change the item was written")
            assert(not session or session.applied == writes and session.declined == 1 - writes, "a declined string was not counted")
        end
    end
    print("PASS an exported item is written only when a trial import keeps all of it")
end
