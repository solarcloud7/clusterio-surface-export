-- Side-group capture must partition belt lines exactly as the pairwise line_equals
-- search did, in the same order, while comparing only lines of connected belts.
local prefix = "modules/surface_export/"
local function stub(name, value) package.preload[prefix .. name] = function() return value end end
stub("core/deserializer", {})
stub("utils/version-compat", {})
local reads = dofile("docker/seed-data/external_plugins/surface_export/module/utils/game-utils.lua").safe_get
stub("utils/game-utils", {QUALITY_NORMAL = "normal", safe_get = reads, BELT_ENTITY_TYPES = {["transport-belt"] = true, ["underground-belt"] = true, ["linked-belt"] = true}})
stub("export_scanners/inventory-scanner", {
    new_item_state_cache = function() return {} end,
    release_item_state_cache = function() end,
    capture_item_state = function(stack)
        if stack.name == "pistol" then return {health = 0.5} end
        return nil
    end,
})
stub("utils/util", {pcall_warn = function(_, fn) assert(pcall(fn)) end, make_quality_key = function(n, q) return n .. "/" .. q end})
local logs = {}
function log(message) logs[#logs + 1] = message end
storage = {}
local restorer = dofile("docker/seed-data/external_plugins/surface_export/module/import_phases/belt_restoration.lua")

local function line(internal, items)
    local self = {internal = internal, items = items or {}}
    self.line_equals = function(other) return other.internal == internal end
    self.get_detailed_contents = function()
        local rows = {}
        for _, it in ipairs(self.items) do
            rows[#rows + 1] = {unique_id = it.uid, position = it.pos,
                stack = {valid_for_read = true, name = it.name, count = it.count or 1, quality = {name = it.quality or "normal"}}}
        end
        return rows
    end
    return self
end
local function belt(unit, lines, kind)
    local self = {valid = true, unit_number = unit, type = kind or "transport-belt", surface_index = 1,
        belt_neighbours = {inputs = {}, outputs = {}}, lines = lines}
    self.get_max_transport_line_index = function() return #lines end
    self.get_transport_line = function(li) return lines[li] end
    return self
end
local function feed(from, to, one_sided)
    if one_sided ~= "inputs" then from.belt_neighbours.outputs[#from.belt_neighbours.outputs + 1] = to end
    if one_sided ~= "outputs" then to.belt_neighbours.inputs[#to.belt_neighbours.inputs + 1] = from end
end
local function pairs_of(belts)
    local out = {}
    for _, b in ipairs(belts) do out[#out + 1] = {entity = b, id = "e" .. b.unit_number} end
    return out
end

local function oracle(belt_pairs)
    local groups = {}
    for _, bp in ipairs(belt_pairs) do
        for li = 1, bp.entity.get_max_transport_line_index() do
            local l = bp.entity.get_transport_line(li)
            local gi
            for j, g in ipairs(groups) do if l.line_equals(g.rep) then gi = j break end end
            if not gi then gi = #groups + 1 groups[gi] = {rep = l, seen = {}, members = {}, slots = {}, item_source_positions = {}} end
            local g = groups[gi]
            g.members[#g.members + 1] = {id = bp.id, li = li}
            for _, it in ipairs(l.get_detailed_contents()) do
                local uid = tostring(it.unique_id)
                if not g.seen[uid] then
                    g.seen[uid] = true
                    g.slots[#g.slots + 1] = {n = it.stack.name, q = it.stack.quality.name, ct = it.stack.count,
                        st = it.stack.name == "pistol" and {health = 0.5} or nil}
                    local s = g.item_source_positions
                    s[#s + 1] = bp.id s[#s + 1] = li s[#s + 1] = math.floor((it.position or 0) * 256 + 0.5)
                end
            end
        end
    end
    local out = {}
    for _, g in ipairs(groups) do out[#out + 1] = {members = g.members, slots = g.slots, item_source_positions = g.item_source_positions} end
    return out
end

local function dump(value, depth)
    if type(value) ~= "table" then return tostring(value) end
    local keys = {}
    for k in pairs(value) do keys[#keys + 1] = k end
    table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
    local parts = {}
    for _, k in ipairs(keys) do parts[#parts + 1] = tostring(k) .. "=" .. dump(value[k], (depth or 0) + 1) end
    return "{" .. table.concat(parts, ",") .. "}"
end
local function check(label, belts, expect_groups)
    local belt_pairs = pairs_of(belts)
    local expected = oracle(belt_pairs)
    local actual = restorer.capture_side_groups(belt_pairs)
    assert(dump(actual) == dump(expected), label .. ": side groups differ\n expected " .. dump(expected) .. "\n actual   " .. dump(actual))
    assert(#actual == expect_groups, label .. ": " .. #actual .. " groups, expected " .. expect_groups)
end

do
    local L1, L2 = "run-lane-1", "run-lane-2"
    local run = {}
    for i = 1, 4 do run[i] = belt(10 + i, {line(L1, {{uid = 100 + i, pos = 0.5, name = "iron-plate"}}), line(L2)}) end
    for i = 1, 3 do feed(run[i], run[i + 1]) end
    local side = belt(20, {line("side-1", {{uid = 300, pos = 0.25, name = "pistol"}}), line("side-2")})
    feed(side, run[2])
    check("straight run with a side load", {run[1], run[2], run[3], run[4], side}, 4)
    print("PASS a straight run shares lanes; a side-loading belt keeps its own")
end

do
    for _, side in ipairs({"inputs", "outputs"}) do
        local L1, L2 = "half-" .. side .. "-1", "half-" .. side .. "-2"
        local a = belt(70, {line(L1, {{uid = 700, pos = 0.9, name = "iron-plate"}}), line(L2)})
        local b = belt(71, {line(L1, {{uid = 701, pos = 0.1, name = "iron-plate"}}), line(L2)})
        feed(a, b, side)
        check("neighbour listed on the " .. side .. " side only", {a, b}, 2)
    end
    print("PASS an adjacency reported by only one of the two belts still joins their lanes")
end

do
    local entrance = belt(41, {line("u-tunnel-1"), line("u-top-2"), line("u-tunnel-1"), line("u-tunnel-2")}, "underground-belt")
    local exit = belt(42, {line("u-tunnel-1", {{uid = 500, pos = 0.1, name = "coal"}}), line("u-tunnel-2"), line("u-out-1"), line("u-out-2")}, "underground-belt")
    entrance.underground_belt_neighbour, exit.underground_belt_neighbour = exit, entrance
    check("underground pair", {entrance, exit}, 5)
    local lone = belt(43, {line("lone-1"), line("lone-2"), line("lone-1"), line("lone-4")}, "underground-belt")
    check("lone underground end", {lone}, 3)
    print("PASS underground ends share their tunnel lanes, including a lane shared within one end")
end

do
    local a = belt(51, {line("bridge-1"), line("bridge-2")})
    local x = belt(52, {line("bridge-1"), line("bridge-2")})
    local y = belt(53, {line("bridge-1"), line("bridge-2")})
    local c = belt(54, {line("bridge-1"), line("bridge-2")})
    feed(a, x) feed(x, y) feed(y, c)
    check("bridging belts outside the list", {a, c}, 2)
    print("PASS a shared lane through belts outside the list is still one group")
end

do
    local a = belt(91, {line("apart-1", {{uid = 910, pos = 0.99, name = "iron-plate"}}), line("apart-2")})
    local c = belt(92, {line("apart-1", {{uid = 910, pos = 0.01, name = "iron-plate"}}), line("apart-2")})
    check("equal lines without an adjacency", {a, c}, 2)
    print("PASS an item seen on two groups' lines falls back to the pairwise search and is captured once")
end

do
    local a = belt(95, {line("dup-1", {{uid = 950, pos = 0.5, name = "iron-plate"}}), line("dup-2")})
    local c = belt(96, {line("dup-3", {{uid = 950, pos = 0.5, name = "iron-plate"}}), line("dup-4")})
    local ok, err = pcall(restorer.capture_side_groups, pairs_of({a, c}))
    assert(not ok and tostring(err):find("would duplicate that item", 1, true) and tostring(err):find("950", 1, true),
        "an item on two lines that are not the same line must refuse the capture and name the item: " .. tostring(err))
    print("PASS an item still on two groups' lines in the pairwise search refuses the capture instead of duplicating it")
end

do
    local broken = belt(93, {line("broken-1"), line("broken-2")})
    broken.belt_neighbours = nil
    setmetatable(broken, {__index = function(_, key) if key == "belt_neighbours" then error("belt_neighbours is not available") end end})
    local partner = belt(94, {line("broken-1"), line("broken-2")})
    feed(partner, broken, "outputs")
    check("neighbour read failure", {broken, partner}, 2)
    print("PASS a failing neighbour read falls back to the pairwise search")
    logs, broken.position = {}, {x = 1, y = 2}
    for _, l in ipairs(broken.lines) do l.valid = true end
    local rows = restorer.attribute_lines({{entity_id = 1, name = "transport-belt", specific_data = {items = {{line = 1, items = {{name = "coal", count = 1}}}}}}}, {broken}).rows
    assert(#rows > 0 and rows[1].neighbours.unread, "neighbours that could not be read count as none")
    assert(#logs == 1 and logs[1]:find("belt_neighbours is not available", 1, true), table.concat(logs, "\n"))
    print("PASS the belt report says when neighbours could not be read")
end
