local VersionCompat = require("modules/surface_export/utils/version-compat")

local GameUtils = {}

GameUtils.QUALITY_NORMAL = "normal"

GameUtils.INSERTER_BONUSES = { "bulk_inserter_capacity_bonus", "inserter_stack_size_bonus" }

-- Open orders to upgrade or remove something. Nil when there are none.
function GameUtils.read_orders(entity)
  local target, quality = entity.get_upgrade_target()
  local removal = entity.to_be_deconstructed()
  if not target and not removal then return nil end
  return { removal = removal, upgrade = target and { name = target.name, quality = quality.name } or nil }
end

function GameUtils.write_orders(entity, orders, force)
  if orders.upgrade then entity.order_upgrade({ target = orders.upgrade, force = force }) end
  if orders.removal and not entity.to_be_deconstructed() then entity.order_deconstruction(force) end
end

-- A hub sends its cargo to a planet that asks for it even while its ship is hidden and stopped.
function GameUtils.stop_hub_deliveries(hub)
  for _, point in ipairs(hub.get_logistic_point() or {}) do point.enabled = false end
  return true
end

-- A player cannot switch these off on a hub. A state saved by one step could be the stop of another.
function GameUtils.restart_hub_deliveries(hub)
  for _, point in ipairs(hub.get_logistic_point() or {}) do point.enabled = true end
end

-- The first slot behind the red bar, or nil without one. The game then reports one slot more than there are.
function GameUtils.read_limit(inventory)
  local bar = inventory.supports_bar() and inventory.get_bar()
  return bar and bar <= #inventory and bar or nil
end

-- With no room in its storage, a hub upgrades, removes and picks up nothing and fills no machine.
-- It still places what is planned. Returns what open_hub needs.
function GameUtils.close_hub(hub)
  local inventory = hub.get_inventory(defines.inventory.hub_main)
  local limit = GameUtils.read_limit(inventory)
  inventory.set_bar(1)
  return {limit = limit}
end

function GameUtils.open_hub(hub, closed)
  hub.get_inventory(defines.inventory.hub_main).set_bar(closed.limit)
end

-- A lab keeps the science pack it has started apart from its slots. What is left of it travels as text,
-- because the game's own JSON rounds some of these fractions.
function GameUtils.read_started_packs(lab)
  local packs = {}
  for _, name in pairs(lab.prototype.lab_inputs) do
    local left = lab.get_stored_durability(name)
    if left.durability > 0 then
      packs[#packs + 1] = { name = name, durability = string.format("%a", left.durability), quality = left.quality and (left.quality.name or left.quality) }
    end
  end
  return packs
end

GameUtils.CRAFT_TYPES = { ["assembling-machine"] = true, ["rocket-silo"] = true }

-- The craft that is running travels as text too. %a names every number exactly. The digits of %.17g do not
-- always lead back to the same number in the game. A bonus that was just paid out can be a hair below zero,
-- and the game refuses to write that.
function GameUtils.read_craft(machine)
  return {
    crafting_progress = string.format("%a", math.max(0, machine.crafting_progress)),
    bonus_progress = string.format("%a", math.max(0, machine.bonus_progress)),
  }
end

-- Nil for a machine that holds no heat. The ghost of one reads 15 degrees and is always built cold. As text, for
-- the same reason as a craft.
function GameUtils.read_temperature(machine)
  local degrees = machine.type ~= "entity-ghost" and machine.temperature
  return degrees and string.format("%a", degrees) or nil
end

-- The game keeps the heat, not the degrees, so writing a temperature can change its last digit. Measured in
-- 290,880 trials: never by more than that digit, and a second write changes nothing.
local LAST_DIGIT = 2 ^ -52

function GameUtils.same_temperature(wanted, live)
  return math.abs(live - wanted) <= wanted * LAST_DIGIT
end

function GameUtils.round_position(position, precision)
  precision = precision or 1
  local multiplier = 10 ^ precision
  return {
    x = math.floor(position.x * multiplier + 0.5) / multiplier,
    y = math.floor(position.y * multiplier + 0.5) / multiplier
  }
end

GameUtils.TYPE_TO_CATEGORY = {
  ["ammo-turret"] = "turret",
  ["arithmetic-combinator"] = "combinator",
  ["cargo-wagon"] = "train",
  ["constant-combinator"] = "combinator",
  ["decider-combinator"] = "combinator",
  ["electric-turret"] = "turret",
  ["fluid-turret"] = "turret",
  ["fluid-wagon"] = "train",
  ["infinity-cargo-wagon"] = "train",
  ["infinity-container"] = "container",
  ["lane-splitter"] = "splitter",
  ["linked-container"] = "container",
  ["locomotive"] = "train",
  ["logistic-container"] = "container",
  ["proxy-container"] = "container",
  ["rocket-silo-rocket"] = "rocket-silo",
  ["rocket-silo-rocket-shadow"] = "rocket-silo",
  ["selector-combinator"] = "combinator",
  ["temporary-container"] = "container",
}

function GameUtils.get_entity_category(entity)
  local entity_type = entity.type
  return GameUtils.TYPE_TO_CATEGORY[entity_type] or entity_type
end

function GameUtils.make_quality_key(item_name, quality_name)
  if quality_name and quality_name ~= GameUtils.QUALITY_NORMAL then
    return string.format("%s:%s", item_name, quality_name)
  end
  return item_name
end

function GameUtils.make_fluid_temp_key(fluid_name, temperature)
  return string.format("%s@%.1fC", fluid_name, temperature)
end

function GameUtils.parse_fluid_temp_key(key)
  local name, temp_str = key:match("^(.+)@([%d%.%-]+)C$")
  if name and temp_str then
    return name, tonumber(temp_str)
  end
  return key, 15
end

GameUtils.HIGH_TEMP_THRESHOLD = 10000

function GameUtils.parse_quality_key(key)
  local parts = {}
  for part in key:gmatch("[^:]+") do
    table.insert(parts, part)
  end

  if #parts == 2 then
    return parts[1], parts[2]
  else
    return key, GameUtils.QUALITY_NORMAL
  end
end


GameUtils.ACTIVATABLE_ENTITY_TYPES = {
  ["assembling-machine"] = true,
  ["furnace"] = true,
  ["mining-drill"] = true,
  ["lab"] = true,
  ["rocket-silo"] = true,
  ["agricultural-tower"] = true,
  ["reactor"] = true,
  ["generator"] = true,
  ["burner-generator"] = true,
  ["boiler"] = true,
  ["fusion-reactor"] = true,
  ["fusion-generator"] = true,
  ["inserter"] = true,
  ["loader"] = true,
  ["loader-1x1"] = true,
  ["pump"] = true,
  ["offshore-pump"] = true,
  ["roboport"] = true,
  ["beacon"] = true,
  ["radar"] = true,
  ["thruster"] = true,
  ["asteroid-collector"] = true,
  ["cargo-bay"] = true,
  ["space-platform-hub"] = true,
  ["cargo-landing-pad"] = true,
}

-- These store electricity and disabled_by_script does not stop them. They charge or
-- drain on a locked or held platform like anywhere else.
GameUtils.ENERGY_STORAGE_TYPES = {
  ["accumulator"] = true,
  ["electric-turret"] = true,
  ["ammo-turret"] = true,
  ["roboport"] = true,
  ["lightning-attractor"] = true,
}

function GameUtils.script_enabled(entity)
  return entity.is_updatable == true and entity.disabled_by_script == false
end

-- Beacons raise the heat and the ingredients a machine can hold. When one stops, heat above the lower
-- limit is gone for good. One that stops with power acts again as soon as it runs, even without power.
function GameUtils.run_beacons(beacons, running)
  for _, beacon in ipairs(beacons) do
    if beacon.valid then beacon.disabled_by_script = not running end
  end
end

-- Writes what each machine had and reads it back, because the game can cut a value without an error. A machine that
-- the hub removed meanwhile is no loss. Returns whether all took it, the first that did not, and all of them.
local function put_back(what, rows, write)
  local refused, first = {}, nil
  local function place(entity) return string.format("%s at (%.1f, %.1f)", entity.name, entity.position.x, entity.position.y) end
  for _, row in ipairs(rows) do
    if row.entity.valid then
      local ok, took = pcall(write, row.entity, row)
      if not ok then log(string.format("[Restore] %s write failed for %s: %s", what, place(row.entity), tostring(took))) end
      if not (ok and took) then refused[#refused + 1] = row.entity end
    end
  end
  if refused[1] then first = place(refused[1]) end
  return first == nil, first, refused
end

function GameUtils.write_energy(rows)
  return put_back("Stored energy", rows, function(entity, row)
    entity.energy = row.energy
    return entity.energy == row.energy
  end)
end

function GameUtils.write_temperature(rows)
  return put_back("Temperature", rows, function(entity, row)
    entity.temperature = row.temperature
    return GameUtils.same_temperature(row.temperature, entity.temperature)
  end)
end

function GameUtils.write_burner_heat(rows)
  return put_back("Burner heat", rows, function(entity, row)
    entity.burner.heat = row.heat
    return entity.burner.heat == row.heat
  end)
end

GameUtils.BELT_ENTITY_TYPES = {
  ["transport-belt"] = true,
  ["underground-belt"] = true,
  ["splitter"] = true,
  ["lane-splitter"] = true,
  ["loader"] = true,
  ["loader-1x1"] = true,
  ["linked-belt"] = true,
}

function GameUtils.cross_surface_linked_belts(surface)
  local crossing = 0
  for _, belt in ipairs(surface.find_entities_filtered({ type = "linked-belt" })) do
    local partner = GameUtils.safe_get(belt, "linked_belt_neighbour")
    if partner and partner.valid and partner.surface_index ~= surface.index then
      crossing = crossing + 1
    end
  end
  return crossing
end


function GameUtils.make_stable_id(entity)
  local position = entity.position or {x = 0, y = 0}
  local orientation_part = entity.orientation and string.format(":%.3f", entity.orientation) or ""
  return string.format("%s@%.3f,%.3f#%s%s",
    entity.name,
    position.x,
    position.y,
    entity.direction or 0,
    orientation_part)
end

local reported_bad_reads = {}

function GameUtils.safe_get(obj, property)
  local ok, val = pcall(function() return obj[property] end)
  if ok then return val end
  if not reported_bad_reads[property] then
    reported_bad_reads[property] = true
    log(string.format("[GameUtils][WARN] safe_get('%s') failed: %s — value unknown. Reported once per name.",
      tostring(property), tostring(val)))
  end
  return nil
end

function GameUtils.extract_color(entity)
  -- intentional probe; failure expected (entity may have no color), no log
  local ok, color = pcall(function() return entity.color end)
  if ok and color then
    return { r = color.r or 0, g = color.g or 0, b = color.b or 0, a = color.a or 1 }
  end
  return nil
end

function GameUtils.pcall_warn(context, fn)
  local ok, err = pcall(fn)
  if not ok then
    log(string.format("%s: %s", context, tostring(err)))
  end
end

-- For work that is tried again and again. Logs a message when it differs from the last one. Nil after a success.
function GameUtils.log_change(owner, key, message)
  if message and owner[key] ~= message then log(message) end
  owner[key] = message
end

local LIMITED_WARN_EVERY_FAILURES = 1000
local LIMITED_WARN_CHANGED_MESSAGE_EVERY_FAILURES = 100
local limited_warnings = {}

function GameUtils.pcall_warn_limited(context, fn)
  local ok, err = pcall(fn)
  if ok then return end
  local message = tostring(err)
  local state = limited_warnings[context]
  if not state then
    limited_warnings[context] = {count = 1, message = message, logged_at = 1}
    log(string.format("%s: %s", context, message))
    return
  end
  state.count = state.count + 1
  if state.count % LIMITED_WARN_EVERY_FAILURES == 0 then
    state.message, state.logged_at = message, state.count
    log(string.format("%s: %s (%d failures so far)", context, message, state.count))
  elseif message ~= state.message and state.count - state.logged_at >= LIMITED_WARN_CHANGED_MESSAGE_EVERY_FAILURES then
    state.message, state.logged_at = message, state.count
    log(string.format("%s: %s (%d failures so far)", context, message, state.count))
  end
end

function GameUtils.delete_platform(platform)
  if not (platform and platform.valid) then return false end
  local surface = platform.surface
  if surface and surface.valid then
    return VersionCompat.delete_platform(platform) == true
  end
  log(string.format(
    "[GameUtils] delete_platform: platform '%s' has no valid surface; cannot fully remove (platform.destroy is a no-op)",
    tostring(platform.name)))
  return false
end

function GameUtils.platform_has_hub(platform)
  if not (platform and platform.valid) then return false end
  local hub = platform.hub
  return hub ~= nil and hub.valid
end

return GameUtils
