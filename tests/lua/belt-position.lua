-- Exact helper control flow with fake lines: placement target and diagnostic ledger
-- must use the same clamped coordinate. Live topology coverage is in belt-boundary.
local prefix = "modules/surface_export/"
local function stub(name, value) package.preload[prefix .. name] = function() return value end end
stub("core/deserializer", {})
stub("utils/game-utils", {QUALITY_NORMAL = "normal"})
stub("export_scanners/inventory-scanner", {release_item_state_cache = function() end, verify_item_state = function() end})
stub("utils/util", {pcall_warn = function(_, fn) assert(pcall(fn)) end})
stub("utils/version-compat", {belt_force_insert_at = function(line, position, stack, count)
    line.force_insert_at(position, stack, count)
end})
function log() end
storage = {}
prototypes = {item = {["iron-plate"] = {}}, quality = {normal = {}}}
local restorer = dofile("docker/seed-data/external_plugins/surface_export/module/import_phases/belt_restoration.lua")
local rows = {}
local line = {line_length = 106 / 256}
line.get_detailed_contents = function() return rows end
line.force_insert_at = function(position, stack, count)
    assert(position == line.line_length, "write must stay within the captured line")
    rows[#rows + 1] = {unique_id = #rows + 1, position = position,
        stack = {valid_for_read = true, name = stack.name, quality = {name = stack.quality}, count = count}}
end
local entity = {valid = true, unit_number = 1, name = "transport-belt", position = {x = 0, y = 0},
    prototype = {belt_speed = 1 / 256}, get_transport_line = function(index)
        assert(index == 2, "the captured lane must not change") return line
    end}
local groups = {{members = {{id = 1, li = 2}}, slots = {{n = "iron-plate", q = "normal", ct = 3}},
    item_source_positions = {1, 2, 240}}}
local placed, unplaced, anomalies = restorer.restore_side_groups(groups, {[1] = entity})
assert(placed == 3 and unplaced == 0 and anomalies == 0)
for _, invalid in ipairs({math.huge, -math.huge, 0/0, "240"}) do
    groups[1].item_source_positions[3] = invalid
    assert(not pcall(restorer.restore_side_groups, groups, {[1] = entity}))
    assert(#rows == 1, "invalid coordinates must not add cargo")
end
print("PASS: same-lane clamp, accurate trace, nonfinite and nonnumeric rejection")

groups[1].item_source_positions[3] = 240
assert(restorer.validate_side_groups(groups))
for _, broken in ipairs({{{slots = {}, item_source_positions = {}}}, {1}, {{members = groups[1].members, slots = groups[1].slots, item_source_positions = {1, 2}}}}) do
    assert(not restorer.validate_side_groups(broken), "a malformed belt payload was accepted")
end
local other_rows = {}
local other = setmetatable({unit_number = 2, get_transport_line = function()
    return {line_length = 1, get_detailed_contents = function() return other_rows end}
end}, {__index = entity})
groups[2] = {members = {{id = 2, li = 1}}, slots = {}, item_source_positions = {}}
local insert = line.force_insert_at
line.force_insert_at = function(position, stack, count)
    insert(position, stack, count)
    other_rows[1], rows[#rows] = rows[#rows], nil
end
local _, _, misplaced = restorer.restore_side_groups(groups, {[1] = entity, [2] = other})
assert(misplaced == 2, "cargo that landed on another lane must fail both lanes")
assert(#rows == 1 and #other_rows == 1, "cargo that landed on another lane was placed again")
line.force_insert_at = function() end
local _, _, missing = restorer.restore_side_groups(groups, {[1] = entity, [2] = other})
assert(missing == 1, "an insert that placed nothing must fail its lane")
print("PASS: malformed payloads are refused and every lane is counted after the inserts")

-- Two entities can expose one lane, and two stacks can share a position.
groups = {groups[1]}
groups[1].members[2] = {id = 3, li = 2}
groups[1].slots = {{n = "iron-plate", q = "normal", ct = 3, st = {export_string = "text"}}, {n = "iron-plate", q = "normal", ct = 2}}
groups[1].item_source_positions = {1, 2, 240, 1, 2, 240}
line.can_insert_at = function() return false end
for _, case in ipairs({{true, 0, "applied", 1}, {true, -1, "failed", 1}, {false, 0, "declined", 0}}) do
    local writes = 0
    restorer.export_string_keeps_identity = function() return case[1], "another item" end
    line.force_insert_at = function(position, stack, count)
        insert(position, stack, count)
        rows[#rows].stack.import_stack = function() writes = writes + 1 return case[2] end
    end
    local kept, lost, wrong, _, states = restorer.restore_side_groups(groups, {[1] = entity, [3] = entity})
    assert(kept == 5 and lost == 0 and wrong == 0, "a lane shared by two entities was counted twice")
    assert(rows[#rows - 1].stack.count == 3 and rows[#rows].stack.count == 2, "stacks at one position were merged")
    assert(writes == case[4] and states[case[3]] == 1 and states.applied + states.failed + states.declined == 1,
        "a belt item string must be counted as " .. case[3])
end
print("PASS: a string that would change a belt item is not written and is counted as declined")
