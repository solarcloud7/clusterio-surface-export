-- Requests a player sets by hand, and the signals of a constant combinator, which are kept in
-- the same kind of section. Every slot must arrive at the same index with the same settings.
-- The exception is a named list the destination already had. The ship then uses that one.
-- The section the game builds from ghosts has its own order and lifetime.
-- core/construction-requests.lua decides what must survive there.
local MachineText = require("modules/surface_export/utils/machine-text")
local fields = {"type", "name", "quality", "comparator", "min", "max", "import_from", "request_from", "minimum_delivery_count"}
local WORDS = {name = "item", min = "minimum", max = "maximum", import_from = "planet", request_from = "source",
  minimum_delivery_count = "minimum delivery", group = "list name", active = "on switch", size = "number of used slots"}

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

local function compare(record, original, live, joined)
  local function differs(what, source, found) return MachineText.differs(record, what, source, found), false end
  local function missing(what) return MachineText.missing(record, what, "the original's readings"), true end
  if #original ~= #live then return differs("number of request lists", #original, #live) end
  for p, point in ipairs(original) do
    local arrived = live[p]
    if type(point) ~= "table" or type(point.sections) ~= "table" or point.size ~= #point.sections then
      return missing("list of requests")
    end
    if point.member ~= arrived.member then return differs("kind of request list", point.member, arrived.member) end
    if point.trash ~= arrived.trash then
      return differs("setting to trash what is not requested", point.trash == true, arrived.trash == true)
    end
    if point.size ~= arrived.size then return differs("number of sections", point.size, arrived.size) end
    for s, section in ipairs(point.sections) do
      local actual, where = arrived.sections[s], "section " .. s .. " "
      if type(section.slots) ~= "table" or section.size ~= #section.slots then return missing("section " .. s) end
      local theirs = section.group ~= "" and joined[section.group]
      for _, field in ipairs({"group", "multiplier", "active", "size"}) do
        if section[field] == nil then return missing(where .. (WORDS[field] or field)) end
        if section[field] ~= actual[field] and not (theirs and field == "size") then
          return differs(where .. (WORDS[field] or field), section[field], actual[field])
        end
      end
      for i, slot in ipairs(theirs and {} or section.slots) do
        local found = actual.slots[i]
        if slot.index ~= found.index then return differs(where .. "next used slot", slot.index, found.index) end
        for _, field in ipairs(fields) do
          local what = where .. "slot " .. slot.index .. " " .. (WORDS[field] or field)
          if slot[field] == nil then return missing(what) end
          if slot[field] ~= found[field] then return differs(what, slot[field], found[field]) end
        end
      end
    end
  end
end

local Requests = {}

function Requests.read(entity, record)
  local ok, result = pcall(read, entity)
  if ok then return result end
  return nil, MachineText.unread(record, "list of requests", result)
end

function Requests.check(entity, record, original, joined)
  if type(original) ~= "table" then return MachineText.missing(record, "list of requests", "the original's readings"), true end
  if not (entity and entity.valid and entity.name == record.name) then return MachineText.name(record) .. " is missing from the copy", true end
  local live, failure = Requests.read(entity, record)
  if not live then return failure, true end
  return compare(record, original, live, joined or {})
end

return Requests
