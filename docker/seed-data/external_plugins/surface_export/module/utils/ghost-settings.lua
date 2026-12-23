-- A ghost holds every setting of the machine it will become, but the game lists them only in a
-- blueprint. Save the game's own blueprint of the ghost, paste it onto the copy and compare the two.
local GameUtils = require("modules/surface_export/utils/game-utils")
local GhostSettings = {}

-- These describe the blueprint itself or other machines. Wires are restored with everyone else's.
local NOT_SETTINGS = { "entity_number", "position", "wires" }
-- The deserializer sets these when it creates the ghost.
local RESTORED_AT_CREATION = { name = true, quality = true, direction = true, mirror = true, type = true, items = true, tags = true }
-- The game leaves these out of blueprints.
local LANES = { "pickup_from_left_lane", "pickup_from_right_lane" }

function GhostSettings.with_blueprint(use)
  local inventory = game.create_inventory(1)
  local ok, result = pcall(function()
    inventory[1].set_stack({ name = "blueprint" })
    return use(inventory[1])
  end)
  inventory.destroy()
  if not ok then error(result, 0) end
  return result
end

local function read_blueprint(ghost, reach)
  local at = ghost.position
  return GhostSettings.with_blueprint(function(stack)
    local sources = stack.create_blueprint({
      surface = ghost.surface, force = ghost.force,
      area = { { at.x - reach, at.y - reach }, { at.x + reach, at.y + reach } },
      include_entities = true, include_modules = true, include_station_names = true,
      include_trains = true, include_fuel = true,
    })
    for index, entity in ipairs(stack.get_blueprint_entities() or {}) do
      if sources[index] == ghost then return entity end
    end
  end)
end

function GhostSettings.read(ghost)
  -- A few shapes, such as an elevated rail, do not cover their own position.
  local blueprint = read_blueprint(ghost, 0.1) or read_blueprint(ghost, 3)
  assert(blueprint, "no blueprint entry was found for this ghost")
  for _, field in ipairs(NOT_SETTINGS) do blueprint[field] = nil end
  local settings = { blueprint = blueprint }
  if ghost.ghost_type == "inserter" then
    for _, lane in ipairs(LANES) do settings[lane] = ghost[lane] end
  end
  return settings
end

local function paste(ghost, blueprint)
  local entity = { entity_number = 1, position = { x = 0, y = 0 } }
  for field, value in pairs(blueprint) do entity[field] = value end
  local surface = ghost.surface
  -- The ghost is already here, so the machine's surface conditions must not stop its settings.
  local conditions = surface.ignore_surface_conditions
  surface.ignore_surface_conditions = true
  local ok, result = pcall(GhostSettings.with_blueprint, function(stack)
    stack.set_blueprint_entities({ entity })
    return stack.build_blueprint({
      surface = surface, force = ghost.force, position = ghost.position,
      build_mode = defines.build_mode.forced, raise_built = false,
    })
  end)
  surface.ignore_surface_conditions = conditions
  if not ok then error(result, 0) end
  -- Over empty space the game also places floor ghosts. The original's own are restored separately.
  for _, extra in pairs(result) do
    if extra.valid and extra ~= ghost then extra.destroy() end
  end
end

-- The game skips a paste on a ghost that stands on a machine, unless the machine is marked for removal,
-- so restore the removal orders first.
function GhostSettings.write(ghost, settings)
  for field in pairs(settings.blueprint) do
    if not RESTORED_AT_CREATION[field] then
      paste(ghost, settings.blueprint)
      -- A paste can leave out a display panel's empty messages.
      if settings.blueprint.control_behavior then ghost.get_or_create_control_behavior() end
      break
    end
  end
  -- The game skips a paste where the collector could not be built, such as away from the platform's edge.
  for _, filter in ipairs(settings.blueprint["chunk-filter"] or {}) do ghost.set_filter(filter.index, filter.name) end
  for _, lane in ipairs(LANES) do
    if settings[lane] ~= nil then ghost[lane] = settings[lane] end
  end
end

local function text(value)
  if type(value) == "number" then return string.format("%.14g", value) end
  if type(value) ~= "table" then return tostring(value) end
  local rows = {}
  for key, item in pairs(value) do rows[#rows + 1] = tostring(key) .. "=" .. text(item) end
  table.sort(rows)
  return "{" .. table.concat(rows, ",") .. "}"
end

-- A named list belongs to its world, and the destination may already have one of that name. Give
-- each list a text of its own, so that the check can tell it from the ghost's settings.
local function without_lists(value, texts)
  if type(value) ~= "table" then return value end
  local rest = {}
  for key, child in pairs(value) do rest[key] = without_lists(child, texts) end
  if rest.filters ~= nil and type(rest.group) == "string" and rest.group ~= "" then
    texts["list " .. rest.group] = text(rest.filters)
    rest.filters = nil
  end
  return rest
end

-- One text per setting. The same settings give the same texts before and after they travel as JSON.
function GhostSettings.texts(settings)
  local texts = {}
  for field, value in pairs(settings.blueprint) do texts[field] = text(without_lists(value, texts)) end
  for field, value in pairs(settings) do
    if field ~= "blueprint" then texts[field] = text(value) end
  end
  return texts
end

return GhostSettings
