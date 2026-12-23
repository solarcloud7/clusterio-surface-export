-- Pure planner regression; physical movement and parity are tested in belt-boundary.
local planner = assert(loadfile("docker/seed-data/external_plugins/surface_export/module/import_phases/belt_batches.lua", "t",
    setmetatable({require = function() return {} end}, {__index = _G})))()

local function belt(unit, kind)
    return {valid = true, unit_number = unit, type = kind or "transport-belt",
        belt_neighbours = {inputs = {}, outputs = {}}}
end
local function feed(from, to)
    table.insert(from.belt_neighbours.outputs, to)
    table.insert(to.belt_neighbours.inputs, from)
end
local function tunnel(entrance, exit)
    entrance.type, exit.type = "underground-belt", "underground-belt"
    entrance.belt_to_ground_type, exit.belt_to_ground_type = "input", "output"
    entrance.underground_belt_neighbour, exit.underground_belt_neighbour = exit, entrance
end

do
    local branch, z, y, x, tail = belt(1), belt(2), belt(3), belt(4), belt(5)
    feed(tail, x) feed(x, y) feed(y, z) feed(z, x) feed(y, branch)
    local list = {branch, z, y, x, tail}
    local rank, cuts = planner.upstream_rank(list)
    local place, against = {}, 0
    for i, entity in ipairs(list) do place[entity.unit_number] = rank[i] end
    for _, entity in ipairs(list) do
        for _, feeder in ipairs(entity.belt_neighbours.inputs) do
            if place[feeder.unit_number] > place[entity.unit_number] then against = against + 1 end
        end
    end
    assert(cuts == 1 and against == 1, "a loop is cut once and only that one link runs against the flow")
    assert(place[5] == 1 and place[1] > place[3],
        "the belt feeding the loop comes first and the branch leaving it is not where the loop is cut")
    print("PASS: upstream-first rank for a loop with a tail and a branch")
end

local map, groups = {}, {}
for i = 1, 6 do
    map[i] = belt(i)
    groups[i] = {members = {{id = i, li = 1}}, slots = {{ct = 1}}}
end
for _, i in ipairs({1, 2, 3, 5}) do feed(map[i], map[i + 1]) end
map[3].type = "splitter"
tunnel(map[4], map[5])
groups[7] = {members = {{id = 1, li = 2}}, slots = {{ct = 1}}}

local function scheduled(plan)
    local out = {}
    for _, batch in ipairs(plan.batches) do
        for _, index in ipairs(batch.indices) do out[#out + 1] = index end
    end
    return table.concat(out, ",")
end

local plan = planner.plan(groups, map, 2)
assert(scheduled(plan) == "6,5,4,3,2,1,7",
    "each captured group is scheduled exactly once, downstream groups first: " .. scheduled(plan))
assert(plan.networks == 1 and #planner.plan(groups, map, 1).batches == 7, "connected belts cannot be restored over several ticks")
groups[1].members = {{id = 1, li = 1}, {id = 2, li = 1}, {id = 3, li = 1}}
plan = planner.plan(groups, map, 2)
assert(scheduled(plan) == "6,5,4,1,3,2,7", "a group is placed by its furthest downstream belt: " .. scheduled(plan))
map[6].type = "loader"
assert(planner.plan(groups, map, 2).atomic_reason, "unsupported isolation keeps conservative fallback")
map[6].type = "transport-belt"
map[6].belt_neighbours.outputs = {{valid = true, unit_number = 99}}
assert(planner.plan(groups, map, 2).atomic_reason == "external belt connection")
map[6].belt_neighbours.outputs = {}
map[6].valid = false
assert(planner.plan(groups, map, 2).atomic_reason == "missing destination entity")
print("PASS: connected groups scheduled once, downstream first, conservative fallbacks")
