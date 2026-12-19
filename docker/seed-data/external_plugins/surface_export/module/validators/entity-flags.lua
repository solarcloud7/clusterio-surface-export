local by_type = {}
for field, kind in pairs(require("modules/surface_export/core/entity-flags")) do
  by_type[kind] = by_type[kind] or {}
  table.insert(by_type[kind], field)
end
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

local function check(entity, record, readings, capture, seen)
  local fields = by_type[record.type] or (entity and entity.valid and by_type[entity.type])
  if not fields then return end
  if not record.entity_id then return "Missing entity identity for required settings", true end
  local key = "entity_" .. record.entity_id
  if capture then
    if readings[key] then return "Duplicate source identity " .. key, true end
    readings[key] = {}
  else
    if seen[key] then return "Duplicate destination identity " .. key, true end
    seen[key] = true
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
