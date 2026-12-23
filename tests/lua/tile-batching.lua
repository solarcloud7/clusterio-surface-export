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
fail = true
local broken = {tiles_to_place = {{name = "space-platform-foundation"}}, target_surface = surface, tile_chunks_generated = true}
local ok = pcall(assert(loadfile(path, "t", env))().process, broken, 1)
assert(not ok and not broken.tiles_placed, "failed placement advanced to entity creation")
print("PASS bounded tile calls, progress across reload, complete coverage, global foundation ordering and failure gate")
