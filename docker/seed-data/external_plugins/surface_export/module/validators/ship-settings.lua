-- The game writes every setting and wire of a machine into a blueprint. Read one of the whole ship before
-- it leaves and one of the copy. Whatever differs was lost, even a setting this plugin has never heard of.
local GhostSettings = require("modules/surface_export/utils/ghost-settings")
local ShipSettings = {}

local PADDING = 4
local MAX_SHOWN = 20

-- The record gave the copy its name and position. A gateway changes the schedule on purpose.
local NOT_COMPARED = {"entity_number", "name", "position", "wires", "schedule"}

-- A circuit keeps changing these, on stopped machines too.
local SET_BY_CIRCUIT = {
  circuit_set_recipe = {"recipe", "recipe_quality"},
  circuit_set_filters = {"filters"},
  circuit_set_stack_size = {"override_stack_size"},
  set_filter = {"filter", "chunk-filter", "fluid_filter"},
  set_requests = {"request_filters"},
  set_priority_list = {"priority-list"},
  set_ignore_unlisted_targets = {"ignore-unprioritised"},
  set_input_side = {"input_priority"},
  set_output_side = {"output_priority"},
}

local function area_of(records)
  local left, top, right, bottom = math.huge, math.huge, -math.huge, -math.huge
  for _, record in ipairs(records) do
    local at = record.position
    left, right = math.min(left, at.x), math.max(right, at.x)
    top, bottom = math.min(top, at.y), math.max(bottom, at.y)
  end
  return {{left - PADDING, top - PADDING}, {right + PADDING, bottom + PADDING}}
end

local function settings_of(blueprint, record)
  for _, field in ipairs(NOT_COMPARED) do blueprint[field] = nil end
  if record.type == "space-platform-hub" then blueprint.bar = nil end -- closed while the ship is locked
  local saved = record.control_behavior or {}
  if next(record.circuit_connections or {}) then
    for switch, fields in pairs(SET_BY_CIRCUIT) do
      if saved[switch] then for _, field in ipairs(fields) do blueprint[field] = nil end end
    end
  end
  local control = blueprint.control_behavior or {}
  blueprint.control_behavior = nil
  -- Switched on again when the copy is released.
  control.set_recipe = nil
  -- The game writes this zero whenever it is given the settings.
  local sum = control.arithmetic_conditions
  if sum and sum.first_constant == 0 then sum.first_constant = nil end
  for key, value in pairs(control) do blueprint["circuit " .. key] = value end
  return GhostSettings.texts({blueprint = blueprint})
end

-- entity_map leads from the original's numbers to the copy. Without it the ship is the original.
function ShipSettings.read(surface, records, entity_map)
  local record_of, forces, area = {}, {}, area_of(records)
  for _, record in ipairs(records) do
    local id = record.entity_id
    local entity = id and entity_map and entity_map[id]
    if entity_map then id = entity and entity.valid and entity.unit_number end
    if id then record_of[id] = record end
    if record.force then forces[record.force] = true end
  end
  local settings, wires = {}, {}
  -- A blueprint holds the machines of one force.
  for force in pairs(forces) do
    GhostSettings.with_blueprint(function(stack)
      local owners = stack.create_blueprint({surface = surface, force = force, area = area, include_entities = true,
        include_modules = true, include_station_names = true, include_trains = true, include_fuel = true})
      local function key(number)
        local record = record_of[owners[number].unit_number]
        return record and "entity_" .. tostring(record.entity_id) or "a machine that was not saved"
      end
      local blueprints = stack.get_blueprint_entities()
      assert(blueprints or not next(owners), "the game returned no blueprint")
      for number, blueprint in ipairs(blueprints or {}) do
        local owner = owners[number]
        local record = record_of[owner.unit_number]
        assert(record or entity_map, owner.name .. " was not saved")
        for _, wire in ipairs(blueprint.wires or {}) do
          local ends = {key(wire[1]) .. " " .. wire[2], key(wire[3]) .. " " .. wire[4]}
          table.sort(ends)
          local machine = ends[1]:match("^entity_%S+") or ends[2]:match("^entity_%S+")
          -- Most wires are listed at both ends.
          if machine then
            wires[machine] = wires[machine] or {}
            wires[machine][table.concat(ends, " to ")] = true
          end
        end
        if record then settings[key(number)] = settings_of(blueprint, record) end
      end
    end)
  end
  for machine, found in pairs(wires) do
    local rows = {}
    for wire in pairs(found) do rows[#rows + 1] = wire end
    table.sort(rows)
    settings[machine].wires = table.concat(rows, ", ")
  end
  return settings
end

-- Most machines share their settings with many others, so list each combination once.
function ShipSettings.pack(settings)
  local packed, number_of = {combinations = {}, machines = {}}, {}
  for machine, texts in pairs(settings) do
    if next(texts) then
      local rows = {}
      for field, value in pairs(texts) do rows[#rows + 1] = field .. "\0" .. value end
      table.sort(rows)
      local all = table.concat(rows, "\0")
      if not number_of[all] then
        packed.combinations[#packed.combinations + 1] = texts
        number_of[all] = #packed.combinations
      end
      packed.machines[machine] = number_of[all]
    end
  end
  return packed
end

-- Both texts from just before the first difference.
local function show(wanted, found)
  local at = 1
  while at <= #wanted and wanted:byte(at) == found:byte(at) do at = at + 1 end
  at = math.max(1, at - 60)
  return string.format("source=%s live=%s", wanted:sub(at, at + 160), found:sub(at, at + 160))
end

-- groups holds the named lists each force of the destination already had. The copy uses those as they are.
function ShipSettings.differences(packed, live, records, groups)
  if type(packed) ~= "table" or type(packed.combinations) ~= "table" or type(packed.machines) ~= "table" then
    return {"The ship has no reading of its settings. Update both servers and export again."}, true
  end
  local found = {}
  for _, record in ipairs(records) do
    local machine = "entity_" .. tostring(record.entity_id)
    local wanted, copy = packed.combinations[packed.machines[machine]] or {}, live[machine] or {}
    local joined = (groups and groups[record.force] or {}).joined or {}
    for _, fields in ipairs({wanted, copy}) do
      for field in pairs(fields) do
        local theirs = joined[field:match("^list (.+)$") or ""]
        if wanted[field] ~= copy[field] and not theirs and (fields == wanted or wanted[field] == nil) and #found < MAX_SHOWN then
          found[#found + 1] = string.format("Setting %s on %s #%s differs: %s", field, tostring(record.name),
            tostring(record.entity_id), show(wanted[field] or "nothing", copy[field] or "nothing"))
        end
      end
    end
  end
  return found
end

return ShipSettings
