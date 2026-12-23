-- Independent physical reading. Attribute names come from the runtime pin.
-- Only explicitly selected query methods are called. No scan/restore helpers.
local function field(object, key) return object[key] end
local function call(object, key, ...) return object[key](...) end
local function size(object) return #object end
local function number(n)
    local key = string.format("%.17g", n)
    -- Scalar values travel as binary parts. Reject a lossy path component
    -- too, or two distinct keys could silently identify the same object.
    assert(tonumber(key) == n, "numeric path lost precision")
    return key
end
local function position(v) return number(v.x)..","..number(v.y) end
local function keySuffix(k)
    local t = type(k)
    if t == "string" then
        if k:match("^[%a_][%w_]*$") then return "."..k end
        return "["..string.format("%q", k).."]"
    end
    if t == "number" then return "["..number(k).."]" end
    if t == "boolean" then return "["..tostring(k).."]" end
end

local function entityPath(e)
    local inner = (e.type == "entity-ghost" or e.type == "tile-ghost") and "/"..e.ghost_name or ""
    return "entity["..string.format("%q", e.type.."/"..e.name.."@"..position(e.position)..inner).."]"
end

local function tilePath(tile) return "tile["..position(tile.position).."]" end

-- Follow owned objects. Keep cross-links as endpoints instead of following them
-- around the platform or into other surfaces, players and static game data.
local function endpoint(v, class, platform)
    if class == "LuaEntity" then
        if v.surface == platform.surface then return entityPath(v) end
        return "surface["..v.surface.name.."]."..entityPath(v)
    end
    if class == "LuaTile" then return tilePath(v) end
    if class == "LuaSpacePlatform" then return v == platform and "platform" or "platform["..v.name.."]" end
    if class == "LuaSurface" then return v == platform.surface and "platform.surface" or "surface["..v.name.."]" end
    if class == "LuaWireConnector" then
        return entityPath(v.owner)..".get_wire_connectors["..v.wire_connector_id.."]"
    end
    if class == "LuaTransportLine" then
        return entityPath(v.owner)..".get_transport_line["..v.index.."]"
    end
    if class:match("Prototype$") or class == "LuaForce" or class == "LuaPlayer" or class == "LuaPlanet"
        or class == "LuaRecipe" or class == "LuaTechnology" or class == "LuaItemGroup" or class == "LuaItemSubGroup" then
        return class.."["..v.name.."]"
    end
end

local function entries(t)
    local rows = {}
    for k, v in pairs(t) do
        local suffix = keySuffix(k)
        if not suffix then error("unaddressable table key of type "..type(k)) end
        rows[#rows+1] = {suffix, v, k}
    end
    table.sort(rows, function(a,b) return a[1] < b[1] end)
    return rows
end

return function(platform, api, emit)
    local walk
    local ancestors = {}
    -- Shared network data can otherwise be visited once per pole, connector
    -- and neighbour. The first path is stable because the census is sorted.
    local shared = {LuaElectricNetwork={}, LuaElectricSubNetwork={}, LuaLogisticNetwork={}, LuaLogisticCell={}, LuaSegmentedUnit={}}
    local function unknown(path, reason) emit(path, "unknown", tostring(reason)) end
    local function read(path, depth, fn, ...)
        local ok, value = pcall(fn, ...)
        if not ok then unknown(path, value); return end
        walk(path, value, depth)
        return value
    end

    -- Methods with indexed results keep their original slot, line or box index.
    local function extras(path, v, class, depth)
        local function query(method, ...)
            return read(path.."."..method, depth, call, v, method, ...)
        end
        local function indexed(method, i)
            return read(path.."."..method.."["..i.."]", depth, call, v, method, i)
        end
        local function two(method, first, second)
            local ok, a, b = pcall(call, v, method)
            local base = path.."."..method
            if not ok then unknown(base, a); return end
            walk(base.."."..first, a, depth)
            walk(base.."."..second, b, depth)
        end
        if class == "LuaEntity" then
            local n = query("get_max_inventory_index")
            if type(n) == "number" then
                for i=1,n do indexed("get_inventory", i) end
            end
            local lines = query("get_max_transport_line_index")
            if type(lines) == "number" then
                for i=1,lines do
                    local key = path..".get_transport_line["..i.."]"
                    local ok, line = pcall(call, v, "get_transport_line", i)
                    if ok then walk(key, line, depth, true) else unknown(key, line) end
                end
            end
            local ok, boxes = pcall(field, v, "fluids_count")
            if ok and type(boxes) == "number" then
                if boxes > 0 then query("get_fluid_box_linked_connections") end
                for i=1,boxes do
                    for _, method in ipairs({"get_fluid", "get_fluid_capacity", "get_fluid_filter",
                        "get_fluid_box_pipe_connections", "get_fluid_box_neighbours"}) do
                        indexed(method, i)
                    end
                    if indexed("has_fluid_segment", i) then
                        for _, method in ipairs({"get_fluid_segment_id", "get_fluid_segment_fluid",
                            "get_fluid_segment_capacity", "get_fluid_segment_filter"}) do indexed(method, i) end
                    end
                end
            end
            local have, slots = pcall(field, v, "filter_slot_count")
            if have and type(slots) == "number" then
                for i=1,slots do indexed("get_filter", i) end
            end
            if v.type == "lab" then
                for _, name in pairs(v.prototype.lab_inputs) do indexed("get_stored_durability", name) end
            end
            query("get_control_behavior")
            local connected, connectors = pcall(call, v, "get_wire_connectors", false)
            local base = path..".get_wire_connectors"
            if not connected then unknown(base, connectors)
            elseif type(connectors) == "table" then
                local rows = entries(connectors)
                emit(base, "table", #rows)
                for _, row in ipairs(rows) do
                    walk(base..row[1], row[2], depth, true)
                    indexed("get_circuit_network", row[3])
                end
            else walk(base, connectors, depth) end
            two("get_recipe", "recipe", "quality")
            two("get_upgrade_target", "target", "quality")
            for _, method in ipairs({"get_logistic_point", "get_logistic_sections", "get_infinity_pipe_filter",
                "get_driver", "get_passenger", "get_cargo_bays", "get_beacons", "get_beacon_effect_receivers",
                "get_heat_setting", "get_market_items", "to_be_deconstructed", "get_tooltip_fields"}) do query(method) end
        elseif class == "LuaInventory" then
            local n = read(path..".length", depth, size, v)
            if query("supports_bar") then query("get_bar") end
            local filters = query("supports_filters")
            if type(n) == "number" then
                for i=1,n do
                    read(path..".slot["..i.."]", depth, field, v, i)
                    if filters then indexed("get_filter", i) end
                end
            end
        elseif class == "LuaItemStack" then
            local ok, withInv = pcall(field, v, "is_item_with_inventory")
            local bookRead, book = pcall(field, v, "is_blueprint_book")
            if (ok and withInv) or (bookRead and book) then indexed("get_inventory", defines.inventory.item_main) end
            local bp, blueprint = pcall(field, v, "is_blueprint")
            if bp and blueprint then
                local layout = query("get_blueprint_entities")
                if type(layout) == "table" then
                    for i=1,#layout do indexed("get_blueprint_entity_tags", i) end
                end
                query("get_blueprint_tiles")
            end
            local decon, plan = pcall(field, v, "is_deconstruction_item")
            if decon and plan then
                for _, name in ipairs({"entity", "tile"}) do
                    local have, count = pcall(field, v, name.."_filter_count")
                    if have and type(count) == "number" then
                        for i=1,count do indexed("get_"..name.."_filter", i) end
                    end
                end
            end
            local upgrade, planner = pcall(field, v, "is_upgrade_item")
            if upgrade and planner then
                local have, count = pcall(field, v, "mapper_count")
                if have and type(count) == "number" then
                    for i=1,count do
                        for _, side in ipairs({"from", "to"}) do
                            read(path..".get_mapper["..i.."]."..side, depth, call, v, "get_mapper", i, side)
                        end
                    end
                end
            end
        elseif class == "LuaTransportLine" then
            query("get_detailed_contents")
        elseif class == "LuaLogisticSection" then
            local ok, count = pcall(field, v, "filters_count")
            if ok and type(count) == "number" then
                for i=1,count do indexed("get_slot", i) end
            end
        elseif class == "LuaSpacePlatform" then
            query("get_schedule")
        elseif class == "LuaSchedule" then
            query("get_records")
            query("get_interrupts")
        end
    end

    walk = function(path, v, depth, expand)
        local kind = type(v)
        if kind == "nil" then emit(path, "nil"); return end
        if kind == "boolean" or kind == "number" or kind == "string" then emit(path, "value", v); return end
        if kind ~= "table" and kind ~= "userdata" then unknown(path, "unreadable "..kind); return end
        if depth > 24 then unknown(path, "nested value exceeds depth 24"); return end
        local class
        -- Plain player tags can themselves contain a literal "object_name".
        if kind == "userdata" or rawget(v, "object_name") == nil then
            local ok, name = pcall(field, v, "object_name")
            if not ok then unknown(path, name); return end
            class = name
        end
        if class and not expand and path ~= "platform.surface" then
            local ok, ref = pcall(endpoint, v, class, platform)
            if not ok then unknown(path, ref); return end
            if ref then emit(path, "reference", ref); return end
        end
        for i=1,depth-1 do
            local a = ancestors[i]
            if a and a[1] == v then emit(path, "reference", a[2]); return end
        end
        ancestors[depth] = {v, path}
        local seen = shared[class]
        if seen then
            for _, a in ipairs(seen) do
                if a[1] == v then
                    ancestors[depth] = nil
                    emit(path, "reference", a[2])
                    return
                end
            end
            seen[#seen+1] = ancestors[depth]
        end
        if not class or class == "LuaCustomTable" then
            local ok, rows = pcall(entries, v)
            if ok then
                emit(path, "table", #rows)
                for _, row in ipairs(rows) do walk(path..row[1], row[2], depth+1) end
            else unknown(path, rows) end
        elseif not api[class] then
            unknown(path, "no pinned class "..class)
        else
            local attrs = api[class]
            -- An empty slot has no item. Never access its absent item properties.
            if class == "LuaItemStack" then
                local ok, occupied = pcall(field, v, "valid_for_read")
                if not ok or not occupied then attrs = {"valid", "valid_for_read"} end
            end
            emit(path, "table", #attrs)
            for _, key in ipairs(attrs) do
                read(path.."."..key, depth+1, field, v, key)
            end
            if attrs == api[class] then extras(path, v, class, depth+1) end
        end
        ancestors[depth] = nil
    end

    local function census(name, locator, method, ...)
        local ok, objects = pcall(call, platform.surface, method, ...)
        if not ok then unknown(name, objects); return end
        local found, order = {}, {}
        for i, v in ipairs(objects) do
            local known, path = pcall(locator, v)
            if not known then
                local base = name..".unlocated["..i.."]"
                unknown(base..".identity", path)
                order[#order+1] = {base, v}
            elseif found[path] then
                found[path] = found[path]+1
                local duplicate = path..".duplicate["..found[path].."]"
                unknown(duplicate..".identity", "ambiguous anchor "..path)
                order[#order+1] = {duplicate, v}
            else
                found[path] = 1
                order[#order+1] = {path, v}
            end
        end
        emit(name, "table", #objects)
        table.sort(order, function(a,b) return a[1] < b[1] end)
        for _, row in ipairs(order) do walk(row[1], row[2], 1, true) end
    end
    walk("platform", platform, 1, true)
    census("entity", entityPath, "find_entities")
    census("tile", tilePath, "find_tiles_filtered", {name={"out-of-map", "empty-space"}, invert=true})
end
