local TileScanner = {}

function TileScanner.scan_surface(surface)
  if not surface or not surface.valid then
    return {}
  end

  local tile_data = {}
  -- Exclude void tiles in the engine, before returning them to Lua.
  -- Invert the exclusions rather than listing allowed tiles, preserving modded tiles.
  local tiles = surface.find_tiles_filtered({name = {"out-of-map", "empty-space"}, invert = true})
  
  for _, tile in pairs(tiles) do
    local record = {name = tile.name, position = tile.position}
    -- What a floor covers comes back when the floor is taken away or an asteroid destroys it. Concrete covers foundation,
    -- and both can cover an older floor.
    local under = tile.hidden_tile
    if under and under ~= "empty-space" then
      record.under = under
      local below = tile.double_hidden_tile
      if below ~= "empty-space" then record.below = below end
    end
    tile_data[#tile_data + 1] = record
  end
  
  return tile_data
end

return TileScanner
