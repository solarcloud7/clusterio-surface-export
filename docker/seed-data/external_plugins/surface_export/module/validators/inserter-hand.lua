local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")

-- Read from the actual owner on each side. An empty hand has a valid stack
-- object and an explicit false. A missing stack is never evidence of emptiness.
local function read_hand(entity)
  assert(entity and entity.valid and entity.type == "inserter", "missing inserter")
  local stack = entity.held_stack
  assert(stack and stack.valid, "invalid held stack")
  local occupied = stack.valid_for_read
  assert(type(occupied) == "boolean", "unknown occupancy")
  local position = entity.position
  assert(type(entity.name) == "string" and type(position.x) == "number" and type(position.y) == "number",
    "unknown hand owner")
  local hand = {name = entity.name, position = {x=position.x, y=position.y}, occupied = occupied}
  if not occupied then return hand end

  -- Take a fresh reading of the rich item state. Independently require the
  -- runtime scalars even if the item serializer were to omit one on both sides.
  local item = InventoryScanner.extract_item_properties(stack)
  local function require_number(key, value)
    assert(type(value) == "number" and item[key] == value, "unreadable " .. key)
  end
  assert(type(stack.name) == "string" and item.name == stack.name, "unreadable name")
  assert(stack.quality and type(stack.quality.name) == "string" and item.quality == stack.quality.name,
    "unreadable quality")
  require_number("count", stack.count)
  require_number("health", stack.health)
  require_number("spoil_percent", stack.spoil_percent)
  local ammo, tool = stack.is_ammo, stack.is_tool
  assert(type(ammo) == "boolean" and type(tool) == "boolean", "unknown item capabilities")
  if ammo then require_number("ammo", stack.ammo) end
  if tool then require_number("durability", stack.durability) end
  hand.item = item
  return hand
end

-- Compare both directions, including properties missing from the source
-- witness. Identify the first differing field even within a nested stack.
local function difference(expected, actual, path)
  if expected == actual then return end
  if expected == nil or actual == nil then return path .. " missing", true end
  if type(expected) ~= "table" or type(actual) ~= "table" then
    return path .. " differs", type(expected) ~= type(actual)
  end
  local shared = InventoryScanner.shares_list(expected, actual)
  for k, v in pairs(expected) do
    if not (shared and k == "filters") and not InventoryScanner.same_reading(expected, k, v, actual[k]) then
      local detail, unknown = difference(v, actual[k], path .. "." .. k)
      if detail then return detail, unknown end
    end
  end
  for k in pairs(actual) do
    if expected[k] == nil then return path .. "." .. k .. " missing from source", true end
  end
end

return function(entity, record, source, capture)
  local label = "LuaEntity.held_stack on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  local ok, live = pcall(read_hand, entity)
  if not ok then return label .. " unreadable: " .. tostring(live), true end
  if capture then source.hand = live end
  local hand = source and source.hand
  if type(hand) ~= "table" or type(hand.occupied) ~= "boolean" or type(hand.name) ~= "string"
      or type(hand.position) ~= "table" or type(hand.position.x) ~= "number" or type(hand.position.y) ~= "number" then
    return label .. " missing independent source hand", true
  end
  if hand.name ~= record.name or hand.name ~= live.name or hand.position.x ~= live.position.x
      or hand.position.y ~= live.position.y then
    return label .. " owner differs", false
  end
  if hand.occupied ~= live.occupied then return label .. " occupancy differs", false end
  local payload = record.specific_data.held_item
  if hand.occupied ~= (hand.item ~= nil) or hand.occupied ~= (payload ~= nil)
      or (hand.occupied and (type(hand.item) ~= "table" or type(payload) ~= "table")) then
    return label .. " missing or inconsistent held item", true
  end
  local detail, unknown = difference(hand.item, payload, label .. " payload")
  if detail then return detail, unknown end
  if not capture then return difference(hand.item, live.item, label .. " live") end
end
