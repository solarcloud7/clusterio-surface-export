local root = "docker/seed-data/external_plugins/surface_export/module/"
local logs = {}
local modules = {}
local env = setmetatable({storage = {}, game = {tick = 1}, log = function(m) logs[#logs + 1] = m end}, {__index = _G})
env.require = function(path)
    local name = path:match("^modules/surface_export/(.*)$") or path
    if modules[name] then return modules[name] end
    modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))()
    return modules[name]
end
local HandLimit = env.require("modules/surface_export/utils/hand-limit")

local PICKUP, DROP = {x = 0, y = -1}, {x = 0, y = 1}
local next_unit = 100
local function inserter(held, side, capacity)
    next_unit = next_unit + 1
    local state = {override = 0, accepts = true}
    local self = {valid = true, type = "inserter", name = "bulk-inserter", unit_number = next_unit, state = state,
        pickup_position = PICKUP, drop_position = DROP,
        held_stack_position = side == "drop" and {x = 0, y = 0.9} or {x = 0, y = -0.9},
        held_stack = {valid_for_read = held > 0, count = held, name = "iron-plate"}}
    return setmetatable(self, {
        __index = function(_, key)
            if key == "inserter_stack_size_override" then return state.override end
            if key == "inserter_target_pickup_count" then
                return (state.override > 0 and state.override < capacity) and state.override or capacity
            end
        end,
        __newindex = function(t, key, value)
            if key == "inserter_stack_size_override" then
                if not state.accepts then return end
                state.override = (state.floor and value > 0 and value < state.floor) and state.floor or value
            else
                rawset(t, key, value)
            end
        end,
    })
end
local function flagged(count) return {held_item = {name = "iron-plate", count = count}, held_over_drop = true} end
local function swing(entity, y) entity.held_stack_position = {x = 0, y = y} end
local function empty(entity) entity.held_stack = {valid_for_read = false} end

do
    assert(HandLimit.held_over_drop(inserter(4, "drop", 12)), "a hand nearer the drop position is over the drop side")
    assert(not HandLimit.held_over_drop(inserter(4, "pickup", 12)), "a hand nearer the pickup position is not")
    local broken = inserter(4, "drop", 12)
    broken.held_stack_position = nil
    assert(not HandLimit.held_over_drop(broken), "an unreadable hand position is not flagged")
    print("PASS the export flags a held stack by which side its hand is on")
end

do
    local e = inserter(4, "pickup", 12)
    assert(HandLimit.apply(e), "a flagged inserter that holds less than it could is limited")
    assert(e.inserter_stack_size_override == 4 and e.inserter_target_pickup_count == 4 and HandLimit.pending_count() == 1,
        "the limit is the held count, so the hand counts as full")
    assert(HandLimit.exported_override(e) == 0, "an export while the limit is pending carries the inserter's own override")
    assert(HandLimit.held_over_drop(e), "and still flags the stack, although the rebuilt arm is over the pickup side")
    assert(not HandLimit.apply(e) and HandLimit.exported_override(e) == 0, "a second apply keeps the first record")
    for _ = 1, 50 do HandLimit.service() end
    assert(e.inserter_stack_size_override == 4, "the limit stays while the arm waits over the pickup side, however long")
    for step = 1, 8 do swing(e, -0.9 + step * 0.2) HandLimit.service() end
    assert(e.inserter_stack_size_override == 4, "it stays while the arm is moving, also on the drop side")
    HandLimit.service()
    assert(e.inserter_stack_size_override == 0 and HandLimit.pending_count() == 0 and env.storage.pending_hand_limits == nil,
        "once the arm rests over the drop side the inserter's own override is back and nothing is pending")
    print("PASS a limited hand keeps its count until the arm rests over the drop side")
end

do
    local e = inserter(3, "pickup", 12)
    e.state.override = 6
    assert(HandLimit.apply(e) and e.inserter_stack_size_override == 3 and HandLimit.exported_override(e) == 6)
    e.held_stack.count = 2
    assert(not HandLimit.apply(e) and e.inserter_stack_size_override == 3 and HandLimit.exported_override(e) == 6,
        "a second apply after part of the hand left keeps the first record, so the temporary limit never becomes the original")
    empty(e)
    HandLimit.service()
    assert(e.inserter_stack_size_override == 6 and HandLimit.pending_count() == 0, "an empty hand releases the limit to the player's own setting")
    print("PASS a player's own override comes back after the delivery")
end

do
    local e = inserter(4, "pickup", 12)
    assert(HandLimit.apply(e))
    e.state.override = 2
    assert(HandLimit.exported_override(e) == 2 and not HandLimit.held_over_drop(e), "a changed override is the inserter's own again")
    HandLimit.service()
    assert(e.inserter_stack_size_override == 2 and HandLimit.pending_count() == 0, "a value someone else set is left alone and the record dropped")
    local gone = inserter(4, "pickup", 12)
    assert(HandLimit.apply(gone))
    gone.valid = false
    HandLimit.service()
    assert(HandLimit.pending_count() == 0 and gone.inserter_stack_size_override == 4, "a removed inserter's record is dropped without a write")
    local unreadable, healthy = inserter(4, "pickup", 12), inserter(4, "pickup", 12)
    assert(HandLimit.apply(unreadable) and HandLimit.apply(healthy))
    unreadable.held_stack_position = nil
    empty(healthy)
    logs = {}
    HandLimit.service()
    assert(#logs == 1 and logs[1]:find("dropped after an error", 1, true) and HandLimit.pending_count() == 0,
        "a record whose inserter cannot be read is reported and dropped instead of stopping the tick")
    assert(healthy.inserter_stack_size_override == 0, "and the other records are still serviced in the same call")
    local silent = inserter(4, "pickup", 12)
    assert(HandLimit.apply(silent))
    local meta = getmetatable(silent)
    local index = meta.__index
    meta.__index = function(t, key) if key == "held_stack_position" then error() end return index(t, key) end
    silent.held_stack_position = nil
    logs = {}
    HandLimit.service()
    assert(#logs == 1 and HandLimit.pending_count() == 0, "a record that fails without an error message is dropped as well")
    print("PASS a changed override, a removed inserter or an unreadable one ends the record without a write")
end

do
    assert(not HandLimit.apply(inserter(0, "pickup", 12)), "an empty hand is not limited")
    local full = inserter(12, "pickup", 12)
    assert(not HandLimit.apply(full) and full.inserter_stack_size_override == 0, "a full hand needs no limit")
    local chest = inserter(4, "pickup", 12)
    chest.type = "container"
    assert(not HandLimit.apply(chest), "only inserters are limited")
    local unnumbered = inserter(4, "pickup", 12)
    unnumbered.unit_number = nil
    assert(not HandLimit.apply(unnumbered) and unnumbered.inserter_stack_size_override == 0,
        "an inserter without a unit number cannot be recorded, so it is not limited")
    local stubborn = inserter(4, "pickup", 12)
    stubborn.state.accepts = false
    logs = {}
    assert(not HandLimit.apply(stubborn) and stubborn.inserter_stack_size_override == 0 and #logs == 1
        and logs[1]:find("hand limit of 4 not accepted", 1, true), "a limit the inserter does not take is reported and not recorded")
    local clamped = inserter(1, "pickup", 12)
    clamped.state.override, clamped.state.floor = 6, 2
    logs = {}
    assert(not HandLimit.apply(clamped) and clamped.inserter_stack_size_override == 6 and #logs == 1,
        "a limit the inserter changes to another value is undone: its own override is back")
    assert(HandLimit.pending_count() == 0 and env.storage.pending_hand_limits == nil, "none of these left a record")
    HandLimit.service()
    print("PASS only a loaded, part-full inserter that takes the limit is recorded")
end

do
    local scanner = {extract_inserter_held_item = function(entity)
        if entity.held_stack.valid_for_read then return {name = "iron-plate", count = entity.held_stack.count, quality = "normal"} end
    end}
    modules["export_scanners/inventory-scanner"] = scanner
    modules["utils/util"] = {round_position = function(p) return p end}
    modules["utils/game-utils"] = {safe_get = function(entity, key) return rawget(entity, key) end}
    local handlers = env.require("modules/surface_export/export_scanners/entity-handlers")
    local waiting = inserter(4, "drop", 12)
    local data = handlers["inserter"](waiting)
    assert(data.held_over_drop == true and data.held_item.count == 4 and data.stack_size_override == nil,
        "a loaded inserter over its drop side exports the flag and no override of 0")
    data = handlers["inserter"](inserter(4, "pickup", 12))
    assert(data.held_over_drop == nil, "a loaded inserter over its pickup side exports no flag")
    data = handlers["inserter"](inserter(0, "drop", 12))
    assert(data.held_over_drop == nil and data.held_item == nil, "an empty hand exports no flag")
    local arrived = inserter(4, "pickup", 12)
    arrived.state.override = 6
    assert(HandLimit.apply(arrived))
    data = handlers["inserter"](arrived)
    assert(data.held_over_drop == true and data.stack_size_override == 6,
        "an inserter exported again before it delivered keeps its flag and its own override, not the temporary limit")
    empty(arrived)
    HandLimit.service()
    print("PASS the inserter export carries the flag and never the temporary limit")
end

do
    modules["core/deserializer"] = {restore_segmented_unit_state = function() return false end}
    modules["utils/game-utils"] = {ACTIVATABLE_ENTITY_TYPES = {inserter = true}}
    modules["import_phases/active_state_restoration"] = nil
    local restoration = env.require("modules/surface_export/import_phases/active_state_restoration")
    local function arriving(count)
        local e = inserter(0, "pickup", 12)
        e.active = false
        e.held_stack.set_stack = function(item) e.held_stack = {valid_for_read = true, count = item.count, name = item.name, set_stack = e.held_stack.set_stack} end
        return e, {entity_id = e.unit_number, specific_data = flagged(count)}
    end
    local a, a_data = arriving(4)
    local b, b_data = arriving(5)
    b_data.specific_data.held_over_drop = nil
    logs = {}
    local restored, failed = restoration.restore_held_items_only({a_data, b_data}, {[a.unit_number] = a, [b.unit_number] = b})
    assert(restored == 9 and failed == 0 and a.inserter_stack_size_override == 4 and b.inserter_stack_size_override == 0,
        "the held-item phase limits the flagged hand in the callback that fills it, before anything is enabled")
    assert(logs[#logs]:find("1 hand(s) limited", 1, true), tostring(logs[#logs]))
    restoration.restore({a_data, b_data}, {[a.unit_number] = a, [b.unit_number] = b}, {})
    assert(a.inserter_stack_size_override == 4 and HandLimit.pending_count() == 1, "activation keeps the one record")
    local c, c_data = arriving(3)
    restoration.restore({c_data}, {[c.unit_number] = c}, {})
    assert(c.held_stack.count == 3 and c.inserter_stack_size_override == 3 and HandLimit.pending_count() == 2,
        "an import that restores the held item only at activation limits it there")
    local d, d_data = arriving(2)
    restoration.restore({d_data}, {[d.unit_number] = d}, {[d.unit_number] = false})
    assert(d.held_stack.count == 2 and d.inserter_stack_size_override == 2, "an inserter kept inactive is limited for when it is enabled later")
    for _, e in ipairs({a, c, d}) do empty(e) end
    HandLimit.service()
    assert(HandLimit.pending_count() == 0)
    print("PASS the held-item phase and the activation both limit a flagged hand")
end

do
    local quiet = setmetatable({}, {__index = function() return function() end end})
    local tick_env = setmetatable({storage = env.storage, game = env.game, log = env.log, require = function(path)
        if path:find("utils/hand-limit", 1, true) then return HandLimit end
        return quiet
    end}, {__index = _G})
    local processor = assert(loadfile(root .. "core/async-processor.lua", "t", tick_env))()
    local e = inserter(4, "pickup", 12)
    assert(HandLimit.apply(e))
    empty(e)
    processor.process_tick()
    assert(e.inserter_stack_size_override == 0 and HandLimit.pending_count() == 0, "every tick services the pending hand limits")
    print("PASS the tick handler releases hand limits")
end
