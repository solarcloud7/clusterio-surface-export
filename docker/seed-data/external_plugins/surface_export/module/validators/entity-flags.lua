local by_type = {}
for field, kind in pairs(require("modules/surface_export/core/entity-flags")) do
  by_type[kind] = by_type[kind] or {}
  table.insert(by_type[kind], field)
end
for _, fields in pairs(by_type) do table.sort(fields) end
local EntityFlags = {}

-- Read back from the engine independently of safe_get and the setter. A required
-- false must survive both boundaries, even when every cargo count matches.
local function compare(entity, record, field, source, capture)
  local label = string.format("LuaEntity.%s on %s #%s", field, tostring(record.name), tostring(record.entity_id))
  local data = record.specific_data
  if type(data) ~= "table" or type(data[field]) ~= "boolean" then
    return label .. " is unknown in the payload", true
  end
  if not (entity and entity.valid) or entity.type ~= record.type then
    return label .. " has no matching live entity", true
  end
  if not capture then
    if type(source) ~= "table" or type(source[field]) ~= "boolean" then
      return label .. " has no independent source reading. Update both servers and export again.", true
    end
    if source[field] ~= data[field] then
      return label .. " changed between source measurement and import", false
    end
  end
  local ok, actual = pcall(function() return entity[field] end)
  if not ok or type(actual) ~= "boolean" then
    local detail = label .. " could not be read: " .. tostring(actual)
    log("[Transfer] " .. detail)
    return detail, true
  end
  if actual ~= data[field] then
    return label .. " differs: payload=" .. tostring(data[field]) .. " live=" .. tostring(actual), false
  end
  if capture then source[field] = actual end
end

-- Read both worlds from the same live slot API. Do not infer rounds from stack
-- counts or assume the serializer included every occupied magazine slot.
local function read_magazines(entity)
  local inv = entity.get_inventory(defines.inventory.chest)
  assert(inv and inv.valid, "unreadable chest")
  local slots = {}
  for i = 1, #inv do
    local stack = inv[i]
    if stack.valid_for_read and stack.name == "firearm-magazine" then
      local rounds = stack.ammo
      assert(type(rounds) == "number", "missing rounds in slot " .. i)
      slots["slot_" .. i] = { ammo = rounds, quality = stack.quality.name, count = stack.count }
    end
  end
  return slots
end

local function check_magazines(entity, record, source, capture)
  local ok, live = pcall(read_magazines, entity)
  if not ok then return "LuaItemStack.ammo unreadable: " .. tostring(live), true end
  local payload = {}
  for _, inventory in ipairs(record.specific_data and record.specific_data.inventories or {}) do
    for _, stack in ipairs(inventory.items or {}) do
      if stack.name == "firearm-magazine" then
        local key = "slot_" .. tostring(stack.slot)
        if not stack.slot or payload[key] or type(stack.ammo) ~= "number" then
          return "LuaItemStack.ammo missing or ambiguous in payload", true
        end
        payload[key] = stack
      end
    end
  end
  if capture then source.magazines = live end
  if not source or type(source.magazines) ~= "table" then return "Missing source magazine readings", true end
  for key, item in pairs(source.magazines) do
    local actual, saved = live[key], payload[key]
    if not actual or not saved then return "Missing magazine " .. key, true end
    for _, field in ipairs({"quality", "count", "ammo"}) do
      if item[field] == nil or saved[field] ~= item[field] then
        return "Magazine " .. key .. " " .. field .. " differs from source in payload", item[field] == nil
      end
      if actual[field] ~= item[field] then
        return "LuaItemStack." .. field .. " " .. key .. " differs: payload=" .. tostring(item[field])
          .. " live=" .. tostring(actual[field]), false
      end
    end
  end
  for key in pairs(live) do if not source.magazines[key] then return "Unmeasured magazine " .. key, true end end
  for key in pairs(payload) do if not source.magazines[key] then return "Unexpected magazine " .. key, true end end
end

local function check(entity, record, readings, capture, seen)
  local fields = by_type[record.type] or (entity and entity.valid and by_type[entity.type])
  local chest = record.name == "steel-chest" or (entity and entity.valid and entity.name == "steel-chest")
  if not fields and not chest then return end
  if not record.entity_id then return "Missing entity identity for required settings", true end
  local key = "entity_" .. record.entity_id
  if capture then
    if readings[key] then return "Duplicate source identity " .. key, true end
    readings[key] = {}
  else
    if seen[key] then return "Duplicate destination identity " .. key, true end
    seen[key] = true
  end
  if chest then
    if not (entity and entity.valid and record.name == entity.name and record.type == entity.type) then
      return "Missing or mismatched steel chest", true
    end
    return check_magazines(entity, record, readings[key], capture)
  end
  for _, field in ipairs(fields) do
    local detail, unknown = compare(entity, record, field, readings[key], capture)
    if detail then return detail, unknown end
  end
end

function EntityFlags.capture_source(entity, record, readings)
  return check(entity, record, readings, true)
end

function EntityFlags.check_destination(records, entity_map, readings)
  if readings == nil then readings = {} end
  if type(readings) ~= "table" then return "Invalid entity flag measurements", true end
  local seen = {}
  for _, record in ipairs(records) do
    local detail, unknown = check(entity_map[record.entity_id], record, readings, false, seen)
    if detail then return detail, unknown end
  end
  for key in pairs(readings) do
    if not seen[key] then return "No destination record for measured " .. tostring(key), true end
  end
end

return EntityFlags
