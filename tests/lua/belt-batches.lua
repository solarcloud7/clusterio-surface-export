-- Pure planner regression; physical movement and parity are tested in belt-boundary.
local planner = dofile("docker/seed-data/external_plugins/surface_export/module/import_phases/belt_batches.lua")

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
local function order_of(list)
    local rank, cuts = planner.upstream_rank(list)
    local out, against = {}, 0
    for i, entity in ipairs(list) do
        assert(rank[i] and not out[rank[i]], "every belt gets exactly one rank")
        out[rank[i]] = entity.unit_number
    end
    local place = {}
    for i, entity in ipairs(list) do place[entity.unit_number] = rank[i] end
    for _, entity in ipairs(list) do
        for _, feeder in ipairs(entity.belt_neighbours.inputs) do
            if place[feeder.unit_number] > place[entity.unit_number] then against = against + 1 end
        end
    end
    return table.concat(out, ","), cuts, against, place
end

do
    local a, b, c = belt(1), belt(2), belt(3)
    feed(c, b) feed(b, a)
    local order, cuts, against = order_of({a, b, c})
    assert(order == "3,2,1" and cuts == 0 and against == 0, "a chain listed downstream-first is ranked upstream-first: " .. order)

    local main, joined, side, lone = belt(1), belt(2), belt(3), belt(4)
    feed(main, joined) feed(side, joined)
    order, cuts, against = order_of({joined, lone, side, main})
    assert(order == "4,3,1,2" and cuts == 0 and against == 0,
        "both feeders of a side-load come first and unconnected belts keep their listed order: " .. order)

    local entrance, exit = belt(1), belt(2)
    tunnel(entrance, exit)
    order, cuts = order_of({exit, entrance})
    assert(order == "1,2" and cuts == 0, "an underground exit follows its entrance: " .. order)

    local branch, z, y, x, tail = belt(1), belt(2), belt(3), belt(4), belt(5)
    feed(tail, x) feed(x, y) feed(y, z) feed(z, x) feed(y, branch)
    local place
    order, cuts, against, place = order_of({branch, z, y, x, tail})
    assert(cuts == 1 and against == 1, "a loop is cut once and only that one link runs against the flow: " .. order)
    assert(place[5] == 1 and place[1] > place[3],
        "the belt feeding the loop comes first and the branch leaving it is not where the loop is cut: " .. order)
    print("PASS: upstream-first rank for a chain, a side-load, an underground pair and a loop with a tail and a branch")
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
assert(plan.networks == 1 and #plan.batches == 4, "a connected network can span callbacks")
for _, batch in ipairs(plan.batches) do assert(batch.cost <= 2) end
assert(scheduled(plan) == "6,5,4,3,2,1,7",
    "each captured group is scheduled exactly once, downstream groups first: " .. scheduled(plan))
groups[1].members = {{id = 1, li = 1}, {id = 2, li = 1}, {id = 3, li = 1}}
plan = planner.plan(groups, map, 2)
assert(scheduled(plan) == "6,5,4,1,3,2,7", "a group is placed by its furthest downstream belt: " .. scheduled(plan))
local whole
for n, batch in ipairs(plan.batches) do
    if batch.indices[1] == 1 then whole = n end
end
assert(whole and plan.batches[whole].cost == 3 and #plan.batches[whole].indices == 1,
    "a shared line group stays whole even when it exceeds the target")
assert(plan.batches[whole + 1].indices[1] == 3, "oversized group must not swallow the next group")
map[6].type = "loader"
assert(planner.plan(groups, map, 2).atomic_reason, "unsupported isolation keeps conservative fallback")
map[6].type = "transport-belt"
map[6].belt_neighbours.outputs = {{valid = true, unit_number = 99}}
assert(planner.plan(groups, map, 2).atomic_reason == "external belt connection")
map[6].belt_neighbours.outputs = {}
map[6].valid = false
assert(planner.plan(groups, map, 2).atomic_reason == "missing destination entity")
assert(#planner.plan({}, {}, 2).batches == 0)
print("PASS: connected groups, downstream-first packing, oversized group, conservative fallbacks, empty payload")
