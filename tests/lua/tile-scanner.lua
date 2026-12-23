local scanner = assert(loadfile("docker/seed-data/external_plugins/surface_export/module/export_scanners/tile_scanner.lua"))()
local tiles = {
    {name = "space-platform-foundation", position = {x = -1, y = 2}},
    {name = "modded-floor", position = {x = 3, y = -4}},
    {name = "water", position = {x = 5, y = 6}, hidden_tile = "empty-space"},
    {name = "concrete", position = {x = 7, y = 8}, hidden_tile = "space-platform-foundation"},
}
local result = scanner.scan_surface({valid = true, find_tiles_filtered = function(filters)
    assert(filters.invert == true and #filters.name == 2)
    assert(filters.name[1] == "out-of-map" and filters.name[2] == "empty-space")
    assert(filters.area == nil and filters.limit == nil, "scan must not omit distant tiles or truncate")
    return tiles
end})
assert(#result == #tiles)
for index, tile in ipairs(tiles) do
    assert(result[index].name == tile.name)
    assert(result[index].under == (index == 4 and "space-platform-foundation" or nil))
    assert(result[index].position.x == tile.position.x and result[index].position.y == tile.position.y)
end
print("PASS inverted void exclusion, complete projection, modded tiles and covered foundation")
