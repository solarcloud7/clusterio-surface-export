-- Requests a player sets by hand, and the signals of a constant combinator, which are kept in
-- the same kind of section. Every slot must arrive at the same index with the same settings.
-- The exception is a named list the destination already had. The ship then uses that one.
-- The section the game builds from ghosts has its own order and lifetime.
-- core/construction-requests.lua decides what must survive there.
local fields = {"type", "name", "quality", "comparator", "min", "max", "import_from", "request_from", "minimum_delivery_count"}

-- An empty slot has no members. False records a member that was read as absent.
-- A slot with only some of its members is unknown.
local function read_slot(section, index)
  local filter = section.get_slot(index)
  assert(type(filter) == "table", "unreadable slot " .. index)
  if next(filter) == nil then return end
  local value, from = filter.value, filter.import_from
  assert(type(value) == "table" and type(value.name) == "string", "incomplete slot " .. index)
  if from ~= nil and type(from) ~= "string" then from = assert(from.name, "unreadable import_from") end
  return {
    index = index, type = value.type or false, name = value.name, quality = value.quality or false,
    comparator = value.comparator or false, min = filter.min or false, max = filter.max or false,
    import_from = from or false, request_from = filter.request_from or false,
    minimum_delivery_count = filter.minimum_delivery_count or false,
  }
end

local function points_of(entity)
  if entity.type ~= "constant-combinator" then return entity.get_logistic_point() or {} end
  local control = entity.get_control_behavior()
  return control and {{logistic_member_index = 0, sections = control.sections}} or {}
end

local function read(entity)
  local points = {}
  for _, point in pairs(points_of(entity)) do
    local sections = {}
    for _, section in pairs(point.sections) do
      if section.is_manual then
        local slots = {}
        for i = 1, section.filters_count do slots[#slots + 1] = read_slot(section, i) end
        assert(type(section.group) == "string" and type(section.multiplier) == "number"
          and type(section.active) == "boolean", "unreadable section")
        sections[#sections + 1] = {group = section.group, multiplier = section.multiplier,
          active = section.active, size = #slots, slots = slots}
      end
    end
    local trash = entity.type ~= "constant-combinator" and point.trash_not_requested
    if #sections > 0 or trash then
      points[#points + 1] = {member = point.logistic_member_index, size = #sections, sections = sections, trash = trash}
    end
  end
  return points
end

local function differs(where, field, source, live)
  return where .. " " .. field .. " differs: source=" .. tostring(source) .. " live=" .. tostring(live), false
end

local function compare(label, original, live, joined)
  if #original ~= #live then return differs(label, "point count", #original, #live) end
  for p, point in ipairs(original) do
    local arrived = live[p]
    if type(point) ~= "table" or type(point.sections) ~= "table" or point.size ~= #point.sections then
      return label .. " incomplete source reading", true
    end
    if point.member ~= arrived.member then return differs(label, "point", point.member, arrived.member) end
    if point.trash ~= arrived.trash then return differs(label, "trash unrequested", point.trash, arrived.trash) end
    if point.size ~= arrived.size then return differs(label, "section count", point.size, arrived.size) end
    for s, section in ipairs(point.sections) do
      local actual, where = arrived.sections[s], label .. " section " .. s
      if type(section.slots) ~= "table" or section.size ~= #section.slots then
        return where .. " incomplete source reading", true
      end
      local theirs = section.group ~= "" and joined[section.group]
      for _, field in ipairs({"group", "multiplier", "active", "size"}) do
        if section[field] == nil then return where .. " missing source " .. field, true end
        if section[field] ~= actual[field] and not (theirs and field == "size") then
          return differs(where, field, section[field], actual[field])
        end
      end
      for i, slot in ipairs(theirs and {} or section.slots) do
        local found = actual.slots[i]
        if slot.index ~= found.index then return differs(where, "slot index", slot.index, found.index) end
        for _, field in ipairs(fields) do
          if slot[field] == nil then return where .. " slot " .. slot.index .. " missing source " .. field, true end
          if slot[field] ~= found[field] then
            return differs(where .. " slot " .. slot.index, field, slot[field], found[field])
          end
        end
      end
    end
  end
end

local Requests = {}

function Requests.read(entity, record)
  local ok, result = pcall(read, entity)
  if ok then return result end
  return nil, "LuaLogisticSection.filters on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
    .. " unreadable: " .. tostring(result)
end

function Requests.check(entity, record, original, joined)
  local label = "LuaLogisticSection.filters on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  if type(original) ~= "table" then return label .. " missing source reading", true end
  if not (entity and entity.valid and entity.name == record.name) then return label .. " has no matching live entity", true end
  local live, failure = Requests.read(entity, record)
  if not live then return failure, true end
  return compare(label, original, live, joined or {})
end

return Requests
