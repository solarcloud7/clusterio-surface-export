-- Pure planner regression; physical movement and parity are tested in belt-boundary.
local planner = dofile("docker/seed-data/external_plugins/surface_export/module/import_phases/belt_batches.lua")
local map, groups = {}, {}
local function belt(id, kind)
    map[id] = {valid = true, unit_number = id, type = kind or "transport-belt",
        belt_neighbours = {inputs = {}, outputs = {}}}
    return map[id]
end
local function feed(from, to)
    table.insert(map[from].belt_neighbours.outputs, map[to])
    table.insert(map[to].belt_neighbours.inputs, map[from])
end
local function group(...)
    local members = {}
    for _, id in ipairs({...}) do members[#members + 1] = {id = id, li = 1} end
    groups[#groups + 1] = {members = members, slots = {{ct = 1}}}
    return #groups
end
local function batch_of(plan)
    local at, seen = {}, 0
    for bi, batch in ipairs(plan.batches) do
        local previous = 0
        for _, index in ipairs(batch.indices) do
            assert(not at[index], "each captured group must be scheduled exactly once")
            assert(index > previous, "a batch lists its groups in captured order")
            at[index], previous, seen = bi, index, seen + 1
        end
    end
    assert(seen == #groups, "every captured group must be scheduled")
    return at
end

for id = 1, 6 do belt(id) end
map[3].type = "splitter"
map[4].type, map[5].type = "underground-belt", "underground-belt"
for id = 1, 3 do feed(id, id + 1) end
map[4].underground_belt_neighbour, map[5].underground_belt_neighbour = map[5], map[4]
feed(5, 6)
belt(11) belt(12) feed(11, 12)
belt(21)
belt(31, "linked-belt") belt(32, "linked-belt")
map[31].linked_belt_neighbour, map[32].linked_belt_neighbour = map[32], map[31]

local loop = {group(1)}
local pair = {group(11)}
for id = 2, 6 do loop[#loop + 1] = group(id) end
local alone = group(21)
loop[#loop + 1] = group(1)
pair[#pair + 1] = group(12)
local linked = {group(31), group(32)}

local plan = planner.plan(groups, map, 2)
local at = batch_of(plan)
assert(plan.networks == 4 and not plan.atomic_reason, "four unconnected networks: " .. tostring(plan.networks))
for _, index in ipairs(loop) do
    assert(at[index] == at[loop[1]], "a connected network is never split across callbacks, even past the target")
end
assert(plan.batches[at[loop[1]]].cost == 7 and #plan.batches[at[loop[1]]].indices == 7, "the oversized network is one batch of its own")
assert(at[pair[1]] == at[pair[2]] and at[pair[1]] ~= at[loop[1]], "the second network is whole and separate")
assert(at[linked[1]] == at[linked[2]], "two linked belts are one network")
assert(#plan.batches == 4, "target 2: one batch per network here, got " .. #plan.batches)

plan = planner.plan(groups, map, 4)
at = batch_of(plan)
assert(#plan.batches == 3 and at[pair[1]] == at[alone] and at[linked[1]] ~= at[alone],
    "whole networks are packed together up to the target")

belt(41) belt(42)
local shared = group(41, 42)
local after = group(42)
plan = planner.plan(groups, map, 1)
at = batch_of(plan)
assert(plan.networks == 5 and at[shared] == at[after], "belts sharing one captured line are one network without a neighbour link")

groups[#groups + 1] = {members = {}, slots = {{ct = 1}}}
groups[#groups + 1] = {members = {}, slots = {{ct = 1}}}
plan = planner.plan(groups, map, 1)
at = batch_of(plan)
assert(plan.networks == 7 and at[#groups] ~= at[#groups - 1], "a group without members is scheduled once, as a network of its own")

local ids, count, reason = planner.networks({map[11], map[21], map[12], map[31], map[32]})
assert(count == 3 and ids[1] == 1 and ids[2] == 2 and ids[3] == 1 and ids[4] == 3 and ids[5] == 3 and not reason,
    "networks are numbered by first appearance: " .. table.concat(ids, ","))
ids, count, reason = planner.networks({map[1], map[2], map[3], map[4], map[5], map[6], map[21]})
assert(count == 2 and ids[1] == ids[6] and ids[7] == 2 and not reason, "a chain through a splitter and an underground pair is one network")
belt(51) belt(52)
map[51].belt_neighbours, map[52].belt_neighbours = {outputs = {map[52]}}, {outputs = {}}
ids, count = planner.networks({map[51], map[52]})
assert(count == 1, "a neighbour list without inputs still joins through its outputs")
ids, count = planner.networks({map[21], map[41], map[42]}, {{2, 3}})
assert(count == 2 and ids[2] == ids[3], "a caller can join entities that share a line")

map[6].type = "loader"
assert(planner.plan(groups, map, 2).atomic_reason == "unsupported isolation boundary: loader", "unsupported isolation keeps conservative fallback")
ids, count, reason = planner.networks({map[5], map[6], map[21]})
assert(count == 1 and ids[3] == 1 and reason, "the network list falls back to one network for the same reason")
map[6].type = "transport-belt"
map[6].belt_neighbours.outputs = {{valid = true, unit_number = 99}}
assert(planner.plan(groups, map, 2).atomic_reason == "external belt connection")
map[6].belt_neighbours.outputs = {}
map[32].linked_belt_neighbour = {valid = true, unit_number = 98}
assert(planner.plan(groups, map, 2).atomic_reason == "external linked belt connection")
map[32].linked_belt_neighbour = map[31]
map[5].underground_belt_neighbour = {valid = true, unit_number = 97}
assert(planner.plan(groups, map, 2).atomic_reason == "external underground connection")
map[5].underground_belt_neighbour = map[4]
map[6].valid = false
plan = planner.plan(groups, map, 2)
assert(plan.atomic_reason == "missing destination entity" and #plan.batches == 1 and #plan.batches[1].indices == #groups,
    "a fallback restores every group in one callback")
assert(#planner.plan({}, {}, 2).batches == 0)
print("PASS: whole networks per batch, packing up to the target, linked belts, shared lines, conservative fallbacks, empty payload")
