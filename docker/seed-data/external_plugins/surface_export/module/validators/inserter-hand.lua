local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local MachineText = require("modules/surface_export/utils/machine-text")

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
  local what = path and "held item (" .. path .. ")" or "held item"
  if type(expected) ~= type(actual) or type(expected) ~= "table" then
    return {what = what, expected = expected, actual = actual, unknown = type(expected) ~= type(actual)}
  end
  local shared = InventoryScanner.shares_list(expected, actual)
  for k, v in pairs(expected) do
    if not (shared and k == "filters") and not InventoryScanner.same_reading(expected, k, v, actual[k]) then
      local found = difference(v, actual[k], path and path .. "." .. k or tostring(k))
      if found then return found end
    end
  end
  for k, v in pairs(actual) do
    if expected[k] == nil then return difference(nil, v, path and path .. "." .. k or tostring(k)) end
  end
end

return function(entity, record, source, capture)
  local ok, live = pcall(read_hand, entity)
  if not ok then return MachineText.unread(record, "held item", live), true end
  if capture then source.hand = live end
  local hand = source and source.hand
  if type(hand) ~= "table" or type(hand.occupied) ~= "boolean" or type(hand.name) ~= "string"
      or type(hand.position) ~= "table" or type(hand.position.x) ~= "number" or type(hand.position.y) ~= "number" then
    return MachineText.missing(record, "held item", "the original's readings"), true
  end
  if hand.name ~= record.name or hand.name ~= live.name or hand.position.x ~= live.position.x
      or hand.position.y ~= live.position.y then
    return MachineText.name(record) .. " stands elsewhere on the copy, or is another machine there", false
  end
  if hand.occupied ~= live.occupied then
    local function held(side) return side.occupied and (side.item or {}).name or false end
    return MachineText.differs(record, "held item", held(hand), held(live)), false
  end
  local payload = record.specific_data.held_item
  if hand.occupied ~= (hand.item ~= nil) or hand.occupied ~= (payload ~= nil)
      or (hand.occupied and (type(hand.item) ~= "table" or type(payload) ~= "table")) then
    return MachineText.missing(record, "held item", "the saved ship"), true
  end
  local lost = difference(hand.item, payload)
  if lost and lost.unknown then return MachineText.missing(record, lost.what, "the saved ship"), true end
  if lost then return MachineText.not_saved(record, lost.what), false end
  local changed = not capture and difference(hand.item, live.item)
  if changed and changed.unknown then return MachineText.missing(record, changed.what, "the copy or the original's readings"), true end
  if changed then return MachineText.differs(record, changed.what, changed.expected, changed.actual), false end
end
