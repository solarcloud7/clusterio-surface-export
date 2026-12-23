local GameUtils = require("modules/surface_export/utils/game-utils")

-- The hand check binds this reading to the original inserter and position.
-- A successful nil slot is false. Within an occupied slot false records a
-- known absent member (e.g. any quality). Missing evidence stays nil.
local fields = {"name", "quality", "comparator"}

local function slot(filter)
  if filter == nil then return false end
  if type(filter) == "string" then return {name=filter, quality="normal", comparator="="} end
  assert(type(filter) == "table", "invalid filter")
  local result = {}
  for _, key in ipairs(fields) do
    local value = filter[key]
    assert(value == nil or type(value) == "string", "unreadable " .. key)
    result[key] = value or false
  end
  return result
end

local function read(entity)
  local count, enabled, mode = entity.filter_slot_count, entity.use_filters, entity.inserter_filter_mode
  assert(type(count) == "number" and count >= 0 and count % 1 == 0, "unknown filter_slot_count")
  assert(type(enabled) == "boolean", "unknown use_filters")
  assert(mode == "whitelist" or mode == "blacklist" or (not enabled and mode == nil), "unknown inserter_filter_mode")
  local slots = {}
  for i = 1, count do
    local ok, filter = pcall(function()
      return entity.get_filter(i)
    end)
    if not ok then error("get_filter(" .. i .. ") failed: " .. tostring(filter)) end
    slots[i] = slot(filter)
  end
  return {count=count, enabled=enabled, mode=mode or false, slots=slots, circuit=GameUtils.circuit_sets_filters(entity)}
end

-- The transfer carries only occupied slots. Check their actual indices,
-- independently of the order of the records and of what the setter accepts.
local function payload_slots(record, count)
  assert(record.filter_read_error == nil, record.filter_read_error)
  local slots = {}
  for i = 1, count do slots[i] = false end
  if record.entity_filters ~= nil then
    assert(type(record.entity_filters) == "table", "invalid filter list")
    for _, filter in pairs(record.entity_filters) do
      local index = filter.index
      assert(slots[index] == false, "duplicate or invalid filter index " .. tostring(index))
      slots[index] = slot(filter)
    end
  end
  return slots
end

local function difference(expected, actual)
  if expected == actual then return end
  if expected == false or actual == false then return "occupancy" end
  for _, key in ipairs(fields) do
    if expected[key] ~= actual[key] then return key end
  end
end

return function(entity, record, source, capture)
  local label = "Inserter filters on " .. record.name .. " #" .. tostring(record.entity_id)
  local ok, live = pcall(read, entity)
  if not ok then return label .. " unreadable: " .. tostring(live), true end
  if capture then source.filters = live end
  local original = source.filters
  if type(original) ~= "table" or type(original.slots) ~= "table" or type(original.count) ~= "number"
      or type(original.enabled) ~= "boolean" or original.mode == nil then
    return label .. " missing source filter readings", true
  end
  if original.count ~= live.count then return label .. " filter_slot_count differs", false end
  local data = record.specific_data
  if type(data.use_filters) ~= "boolean" then return label .. " unknown payload use_filters", true end
  if original.enabled ~= live.enabled or original.enabled ~= data.use_filters then
    return label .. " use_filters differs", false
  end
  if original.mode ~= false and data.filter_mode == nil then
    return label .. " missing payload inserter_filter_mode", true
  end
  if original.mode ~= live.mode or original.mode ~= (data.filter_mode or false) then
    return label .. " inserter_filter_mode differs", false
  end
  if original.circuit ~= live.circuit or original.circuit ~= GameUtils.record_circuit_sets_filters(record) then
    return label .. " circuit control differs", false
  end
  -- The game rewrites the slots whenever the signal changes.
  if live.circuit then return end
  local valid, payload = pcall(payload_slots, record, live.count)
  if not valid then return label .. " unknown payload: " .. tostring(payload), true end
  for i = 1, live.count do
    local expected = original.slots[i]
    local where = label .. " slot " .. i
    if expected ~= false and (type(expected) ~= "table" or expected.name == nil
        or expected.quality == nil or expected.comparator == nil) then
      return where .. " missing source reading", true
    end
    local field = difference(expected, payload[i])
    if field then return where .. " payload " .. field .. " differs", false end
    field = difference(expected, live.slots[i])
    if field then return where .. " live " .. field .. " differs", false end
  end
end
