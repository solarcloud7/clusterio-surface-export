-- The game writes every setting and wire of a machine into a blueprint. Read one of the whole ship before
-- it leaves and one of the copy. Whatever differs was lost, even a setting this plugin has never heard of.
local ConnectionScanner = require("modules/surface_export/export_scanners/connection-scanner")
local GhostSettings = require("modules/surface_export/utils/ghost-settings")
local MachineText = require("modules/surface_export/utils/machine-text")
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
  -- The game only tells which way a power switch is turned now, so the copy keeps that as its own position.
  circuit_enable_disable = {"switch_state"},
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
  local built = record.type ~= "entity-ghost" -- no circuit changes a machine that is not built yet
  if built and saved.connect_to_logistic_network then blueprint.switch_state = nil end
  if built and next(record.circuit_connections or {}) then
    for switch, fields in pairs(SET_BY_CIRCUIT) do
      if saved[switch] then for _, field in ipairs(fields) do blueprint[field] = nil end end
    end
  end
  local control = blueprint.control_behavior or {}
  blueprint.control_behavior = nil
  -- Switched on again when the copy is released.
  if built then control.set_recipe, control.circuit_set_recipe = nil, nil end
  control.constant_sections = nil -- compared with the other lists, in logistic-requests
  -- The game writes this zero whenever it is given the settings.
  local sum = control.arithmetic_conditions or control.parameters
  if sum and sum.first_constant == 0 then sum.first_constant = nil end
  for key, value in pairs(control) do blueprint["circuit " .. key] = value end
  return GhostSettings.texts({blueprint = blueprint})
end

-- A blueprint leaves out what is marked for removal, and a mod's hidden machines. Read these directly,
-- under the names a blueprint uses. A failed read stops the transfer.
local LOADER = {loader_filter_mode = "filter_mode", loader_belt_stack_size_override = "override_stack_size"}
local SPLITTER = {splitter_filter = "filter", splitter_input_priority = "input_priority", splitter_output_priority = "output_priority"}
local LEFT_OUT = {
  inserter = {use_filters = "use_filters", inserter_filter_mode = "filter_mode", inserter_spoil_priority = "spoil_priority",
    inserter_stack_size_override = "override_stack_size"},
  loader = LOADER, ["loader-1x1"] = LOADER, splitter = SPLITTER, ["lane-splitter"] = SPLITTER,
  ["programmable-speaker"] = {parameters = "parameters", alert_parameters = "alert_parameters"},
}

local function read_directly(entity)
  local found, filters = {control_behavior = ConnectionScanner.extract_control_behavior(entity)}, {}
  for _, value in pairs(found.control_behavior or {}) do
    if type(value) == "table" then value.fulfilled = nil end -- whether a condition is met now
  end
  for member, field in pairs(LEFT_OUT[entity.type] or {}) do found[field] = entity[member] end
  for slot = 1, entity.filter_slot_count do
    local filter = entity.get_filter(slot)
    filters[slot] = type(filter) == "userdata" and filter.name or filter -- a chunk is a prototype
  end
  found[entity.type == "asteroid-collector" and "chunk-filter" or "filters"] = next(filters) and filters
  if entity.type == "assembling-machine" then
    local recipe, quality = entity.get_recipe()
    found.recipe, found.recipe_quality = recipe and recipe.name, quality and quality.name
  end
  return found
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
  local function key(unit_number)
    local record = record_of[unit_number]
    return record and "entity_" .. tostring(record.entity_id) or "a machine that was not saved"
  end
  local function add_wire(from, from_id, to, to_id)
    local ends = {from .. " " .. from_id, to .. " " .. to_id}
    table.sort(ends)
    local machine = ends[1]:match("^entity_%S+") or ends[2]:match("^entity_%S+")
    -- Most wires are listed at both ends.
    if machine then
      wires[machine] = wires[machine] or {}
      wires[machine][table.concat(ends, " to ")] = true
    end
  end
  local names = {}
  -- A blueprint holds the machines of one force.
  for force in pairs(forces) do
    names[#names + 1] = force
    GhostSettings.with_blueprint(function(stack)
      local owners = stack.create_blueprint({surface = surface, force = force, area = area, include_entities = true,
        include_modules = true, include_station_names = true, include_trains = true, include_fuel = true})
      local blueprints = stack.get_blueprint_entities()
      assert(blueprints or not next(owners), "the game returned no blueprint")
      for number, blueprint in ipairs(blueprints or {}) do
        local owner = owners[number]
        local record = record_of[owner.unit_number]
        if not (record or entity_map) then error(MachineText.name(owner) .. " was not saved", 0) end
        for _, wire in ipairs(blueprint.wires or {}) do
          add_wire(key(owners[wire[1]].unit_number), wire[2], key(owners[wire[3]].unit_number), wire[4])
        end
        if record then settings[key(owner.unit_number)] = settings_of(blueprint, record) end
      end
    end)
  end
  for _, entity in pairs(surface.find_entities_filtered({force = names})) do
    local id = entity.unit_number
    local record = id and record_of[id]
    if record and not settings[key(id)] then
      if record.type == "entity-ghost" then error("the game returned no settings for " .. MachineText.name(record), 0) end
      settings[key(id)] = settings_of(read_directly(entity), record)
      for connector_id, connector in pairs(entity.get_wire_connectors(false)) do
        for _, wire in ipairs(connector.connections) do
          add_wire(key(id), connector_id, key(wire.target.owner.unit_number), wire.target.wire_connector_id)
        end
      end
    end
  end
  for machine, found in pairs(wires) do
    settings[machine] = settings[machine] or {}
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
local function shorten(wanted, found)
  local at = 1
  while at <= #wanted and wanted:byte(at) == found:byte(at) do at = at + 1 end
  at = math.max(1, at - 60)
  return wanted:sub(at, at + 160), found:sub(at, at + 160)
end

local WORDS = {recipe = "recipe", recipe_quality = "recipe quality", wires = "wires",
  filters = "filters", filter = "filters", fluid_filter = "filters", ["chunk-filter"] = "filters"}
local function describe(field)
  local list, circuit = field:match("^list (.+)$"), field:match("^circuit (.+)$")
  return WORDS[field] or list and "request list " .. list or circuit and "circuit setting " .. circuit or "setting " .. field
end

-- The wires of a machine that the other world lacks.
local function describe_wires(wires, other, machine, records)
  local colours, names, there, words = {}, {}, {}, {}
  for name, id in pairs(defines.wire_connector_id) do
    colours[tostring(id)] = name:match("red") or name:match("green") or name:match("copper")
  end
  for _, record in ipairs(records) do names["entity_" .. tostring(record.entity_id)] = record end
  for wire in other:gmatch("[^,]+") do there[wire:match("%S.*")] = true end
  for wire in wires:gmatch("[^,]+") do
    local from, from_id, to, to_id = wire:match("^%s*(.-) (%d+) to (.-) (%d+)$")
    if from and not there[wire:match("%S.*")] then
      if from ~= machine then to, from_id = from, to_id end
      words[#words + 1] = (colours[from_id] or "") .. " wire to " .. (names[to] and MachineText.name(names[to]) or to)
    end
  end
  return table.concat(words, ", ")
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
          local original, live = wanted[field] or "", copy[field] or ""
          if field == "wires" then
            original, live = describe_wires(original, live, machine, records), describe_wires(live, original, machine, records)
            if live == original then live = live .. " at another connector" end
          end
          found[#found + 1] = MachineText.differs(record, describe(field), shorten(original, live))
        end
      end
    end
  end
  return found
end

return ShipSettings
