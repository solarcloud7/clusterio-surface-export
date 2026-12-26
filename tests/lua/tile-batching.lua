local path = "docker/seed-data/external_plugins/surface_export/module/import_phases/tile_restoration.lua"
local calls, fail = {}, false
local env = setmetatable({log = function() end, game = {print = function() end},
    require = function(name)
        if name == "modules/surface_export/utils/operation-timing" then
            return {start = function() end, stop = function() end, fail = function() end}
        end
        return {place_tiles = function(_, tiles)
            if fail then return 0, #tiles end
            calls[#calls + 1] = tiles
            return #tiles, 0
        end}
    end}, {__index = _G})
local surface = {is_chunk_generated = function() return true end}
local job = {tiles_to_place = {}, target_surface = surface, platform_name = "test"}
for i = 1, 15 do
    job.tiles_to_place[i] = {name = i % 2 == 0 and "space-platform-foundation" or "modded-floor", position = {x = i, y = 0}}
end
job.tiles_to_place[1].under = "space-platform-foundation"
local ticks = 0
repeat
    ticks = ticks + 1
    local before = #calls
    local module = assert(loadfile(path, "t", env))()
    module.process(job, 3)
    assert(#calls - before <= 1, "multiple placement calls in one callback")
    if #calls > before then assert(#calls[#calls] <= 3, "tile budget exceeded") end
    assert(ticks <= 100, "never completed")
until job.tiles_placed
local seen, overlay = {}, false
for _, batch in ipairs(calls) do for _, tile in ipairs(batch) do
    if tile.name ~= "space-platform-foundation" then overlay = true else assert(not overlay, "foundation placed after overlay") end
    seen[tile.position.x] = (seen[tile.position.x] or "") .. tile.name .. " "
end end
for i = 1, 15 do assert(seen[i], "missing tile") end
assert(seen[1] == "space-platform-foundation modded-floor " and seen[3] == "modded-floor ", "covered foundation was not laid first")
-- Files from before 3.0.0 do not say what lies under a floor. A gap stays a gap.
calls = {}
local old = {tiles_to_place = {{name = "concrete", position = {x = 1, y = 0}}}, target_surface = surface, tile_chunks_generated = true,
    platform_data = {schema_version = "2.0.0"}}
repeat assert(loadfile(path, "t", env))().process(old, 5) until old.tiles_placed
assert(#calls == 2 and calls[1][1].name == "space-platform-foundation" and calls[1][1].position.x == 1 and calls[2][1].name == "concrete",
    "an old file lost the foundation under its concrete")
-- What lies under a tile is written once the tile is there, a batch at a time.
calls = {}
local laid, hidden, most, refuse = {}, {}, 0, nil
local function write(layer) return function(position, name)
    assert(name ~= refuse, "Unknown tile name: " .. name)
    assert(laid[position.x], "an old floor was written before the floor above it was laid")
    hidden[position.x] = (hidden[position.x] or "") .. layer .. name .. " "
end end
local floors = {is_chunk_generated = surface.is_chunk_generated, set_hidden_tile = write(""), set_double_hidden_tile = write("second ")}
local function restore(tiles)
    calls, laid, hidden = {}, {}, {}
    local restoring = {tiles_to_place = tiles, target_surface = floors, tile_chunks_generated = true}
    repeat
        local written = 0
        for _ in pairs(hidden) do written = written + 1 end
        local lay = env.require("deserializer").place_tiles
        env.require = function(name)
            if name:find("operation-timing", 1, true) then return {start = function() end, stop = function() end, fail = function() end} end
            return {place_tiles = function(target, batch)
                for _, tile in ipairs(batch) do laid[tile.position.x] = tile.name end
                return lay(target, batch)
            end}
        end
        assert(loadfile(path, "t", env))().process(restoring, 3)
        local now = 0
        for _ in pairs(hidden) do now = now + 1 end
        most = math.max(most, now - written)
    until restoring.tiles_placed
    return restoring
end
local covered = {}
for i = 1, 9 do covered[i] = {name = "space-platform-foundation", position = {x = i, y = 0}, under = i > 2 and "old-floor" or nil} end
covered[10] = {name = "concrete", position = {x = 10, y = 0}, under = "space-platform-foundation", below = "old-floor"}
covered[11] = {name = "refined-concrete", position = {x = 11, y = 0}, under = "concrete"}
restore(covered)
assert(not hidden[1] and not hidden[2], "something was written under a foundation in open space")
for i = 3, 9 do assert(hidden[i] == "old-floor ", "the old floor under foundation " .. i .. " is lost") end
assert(hidden[10] == "space-platform-foundation second old-floor ", "the second hidden layer is lost")
assert(hidden[11] == "concrete ", "a floor that the game drops under another one is lost")
assert(most == 3, "more was written in one callback than its budget: " .. most)
-- A floor that this server does not know leaves the rest of the ship alone. The comparison reports it.
refuse = "old-floor"
restore(covered)
assert(not hidden[5] and hidden[11] == "concrete ", "one unknown old floor stopped the others")
print("PASS old floor is written under foundation and other floors, within the tile budget")
fail = true
local broken = {tiles_to_place = {{name = "space-platform-foundation"}}, target_surface = surface, tile_chunks_generated = true}
local ok = pcall(assert(loadfile(path, "t", env))().process, broken, 1)
assert(not ok and not broken.tiles_placed, "failed placement advanced to entity creation")
print("PASS bounded tile calls, progress across reload, complete coverage, global foundation ordering and failure gate")
