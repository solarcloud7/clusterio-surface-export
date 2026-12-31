local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local GameUtils = require("modules/surface_export/utils/game-utils")
local EntityFlags = require("modules/surface_export/core/entity-flags")
local FurnaceProgress = require("modules/surface_export/import_phases/furnace_progress")
local WorldHandlers = require("modules/surface_export/export_scanners/entity-handlers-world")

local EntityHandlers = {}

EntityHandlers.skip_belt_items = false
-- What each machine held before the lock stopped the beacons.
EntityHandlers.burner_heat = nil

function EntityHandlers.attach_missing_inventories(entity, data)
  data = data or {}
  if data.inventories == nil then
    local inventories = InventoryScanner.extract_all_inventories(entity)
    if #inventories > 0 then
      data.inventories = inventories
    end
  end
  return data
end

function EntityHandlers.extract_entity_burner(entity)
  local burner = entity.burner
  local currently_burning = nil
  local burning = burner.currently_burning
  if burning then
    local name = burning.name
    if type(name) ~= "string" and name then
      name = name.name
    end
    local quality = burning.quality
    if type(quality) ~= "string" and quality then
      quality = quality.name
    end
    currently_burning = {
      name = name,
      quality = quality or GameUtils.QUALITY_NORMAL
    }
  end
  local locked = (EntityHandlers.burner_heat or {})[entity.unit_number]
  return {
    currently_burning = currently_burning,
    remaining_burning_fuel = burner.remaining_burning_fuel,
    heat = locked and locked.before or burner.heat
  }
end

function EntityHandlers.extract_common_state(entity, data)
  for field, entity_type in pairs(EntityFlags) do
    if entity.type == entity_type then
      data[field] = GameUtils.safe_get(entity, field)
    end
  end

  if entity.burner then
    data.burner = EntityHandlers.extract_entity_burner(entity)
  end

  local carries_loader_type = entity.type == "loader" or entity.type == "loader-1x1"
  if not carries_loader_type and entity.type == "entity-ghost" then
    carries_loader_type = entity.ghost_type == "loader" or entity.ghost_type == "loader-1x1"
  end
  if carries_loader_type then
    data.loader_type = entity.loader_type
  end

  -- intentional probe; failure expected on entities without an energy buffer, no log
  local energy_ok, energy = pcall(function() return entity.energy end)
  if energy_ok and energy and (GameUtils.ENERGY_STORAGE_TYPES[entity.type] or energy > 0) then
    data.energy = energy
  end

  data.temperature = GameUtils.read_temperature(entity)

  if entity.type == "electric-energy-interface" then
    data.power = {}
    for _, field in ipairs({"electric_buffer_size", "power_production", "power_usage"}) do data.power[field] = string.format("%a", entity[field]) end
  end

  if GameUtils.CRAFT_TYPES[entity.type] then
    for field, value in pairs(GameUtils.read_craft(entity)) do data[field] = value end
  else
    -- intentional probe; failure expected on entities without bonus production, no log
    local bp_ok, bonus_progress = pcall(function() return entity.bonus_progress end)
    if bp_ok and bonus_progress and bonus_progress > (data.bonus_progress or 0) then
      data.bonus_progress = bonus_progress
    end
    -- The game's JSON can change the last digit of a fraction. The numbers stay for servers that do not know the texts.
    if (data.crafting_progress or 0) > 0 or (data.bonus_progress or 0) > 0 then
      data.exact_craft = {
        crafting_progress = string.format("%a", data.crafting_progress or 0),
        bonus_progress = string.format("%a", data.bonus_progress or 0),
      }
    end
  end

  if entity.type == "character-corpse" then
    data.character_corpse_death_cause = entity.character_corpse_death_cause
    data.corpse_death_ticks_ago = game.tick - entity.character_corpse_tick_of_death
    local loot = entity.get_inventory(defines.inventory.character_corpse)
    data.corpse_inventory_size = loot and #loot or 0
  end
end

function EntityHandlers.handle_entity(entity, category)
  local handler = EntityHandlers[category]
  local data
  if handler then
    data = handler(entity) or {}
  else
    data = {}

    data.fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  end

  data = EntityHandlers.attach_missing_inventories(entity, data)

  EntityHandlers.extract_common_state(entity, data)

  if next(data) then
    return data
  end

  return nil
end

local function capture_craft(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  data.fluidboxes = InventoryScanner.extract_fluidboxes(entity)

  local recipe, recipe_quality = entity.get_recipe()
  if recipe then
    data.recipe = recipe.name
  end

  if recipe_quality and recipe_quality.name ~= GameUtils.QUALITY_NORMAL then
    data.recipe_quality = recipe_quality.name
  end

  if entity.crafting_progress then
    data.crafting_progress = entity.crafting_progress
  end

  -- Rolled when the craft starts.
  local result_quality = GameUtils.safe_get(entity, "result_quality")
  if result_quality ~= nil then
    data.result_quality = type(result_quality) == "string" and result_quality or result_quality.name
  end

  return data, recipe
end

EntityHandlers["assembling-machine"] = function(entity)
  return (capture_craft(entity))
end

EntityHandlers["furnace"] = function(entity)
  local data, recipe = capture_craft(entity)
  local waiting = FurnaceProgress.add_waiting(entity, data)
  if data.recipe and (data.crafting_progress or 0) > 0 then
    -- The items already consumed by the running craft are absent from the inventory.
    data.furnace_ingredients = {}
    for _, ingredient in pairs((recipe or prototypes.recipe[data.recipe]).ingredients) do
      table.insert(data.furnace_ingredients, {
        type = ingredient.type, name = ingredient.name, amount = ingredient.amount,
      })
    end
  end
  -- An idle furnace keeps its bonus until it starts another recipe.
  local last = not recipe and (entity.bonus_progress or 0) > 0 and entity.previous_recipe
  if last then data.bonus_recipe = { name = last.name.name, quality = last.quality and last.quality.name } end
  if waiting and not recipe then data.bonus_recipe = { name = waiting.recipe, quality = waiting.quality } end
  return data
end

EntityHandlers["transport-belt"] = function(entity)
  return {
    items = EntityHandlers.skip_belt_items and {} or InventoryScanner.extract_belt_items(entity)
  }
end

EntityHandlers["underground-belt"] = function(entity)
  local data = {
    items = EntityHandlers.skip_belt_items and {} or InventoryScanner.extract_belt_items(entity),
    belt_to_ground_type = entity.belt_to_ground_type
  }

  return data
end

EntityHandlers["splitter"] = function(entity)
  local data = {
    items = EntityHandlers.skip_belt_items and {} or InventoryScanner.extract_belt_items(entity)
  }

  if entity.splitter_filter then
    local sf = entity.splitter_filter
    -- No quality means any quality. A bare item name means normal quality only.
    data.filter = type(sf) == "string" and { name = sf, quality = GameUtils.QUALITY_NORMAL, comparator = "=" }
      or { name = sf.name, quality = sf.quality, comparator = sf.comparator }
  end

  if entity.splitter_input_priority then
    data.input_priority = entity.splitter_input_priority
  end
  if entity.splitter_output_priority then
    data.output_priority = entity.splitter_output_priority
  end

  return data
end

EntityHandlers["loader"] = function(entity)
  local data = {
    fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  }

  data.loader_filter_mode = GameUtils.safe_get(entity, "loader_filter_mode")

  local stack_size_override = GameUtils.safe_get(entity, "loader_belt_stack_size_override")
  if stack_size_override ~= nil and stack_size_override > 0 then
    data.loader_belt_stack_size_override = stack_size_override
  end

  return data
end

EntityHandlers["loader-1x1"] = EntityHandlers["loader"]

EntityHandlers["linked-belt"] = function(entity)
  local data = {
    items = EntityHandlers.skip_belt_items and {} or InventoryScanner.extract_belt_items(entity),
    fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  }

  data.linked_belt_type = GameUtils.safe_get(entity, "linked_belt_type")

  local partner = GameUtils.safe_get(entity, "linked_belt_neighbour")
  if partner and partner.valid and partner.type == "linked-belt" and partner.unit_number
      and partner.surface_index == entity.surface_index then
    data.linked_partner_id = partner.unit_number
  end

  return data
end

EntityHandlers["plant"] = function(entity)
  local data = {
    fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  }

  local grown_ok, grown_ticks_remaining = pcall(function() return entity.tick_grown - game.tick end)
  if grown_ok then
    data.grown_ticks_remaining = grown_ticks_remaining
  else
    log(string.format("[entity-handlers] plant grow-tick read failed on %s: %s",
      entity.name, tostring(grown_ticks_remaining)))
  end

  return data
end

EntityHandlers["valve"] = function(entity)
  return {
    fluidboxes = InventoryScanner.extract_fluidboxes(entity),
    valve_threshold_override = GameUtils.safe_get(entity, "valve_threshold_override")
  }
end

EntityHandlers["inserter"] = function(entity)
  local data = {}

  data.held_item = InventoryScanner.extract_inserter_held_item(entity)

  data.pickup_position = entity.pickup_position
  data.drop_position = entity.drop_position

  if entity.inserter_filter_mode then
    data.filter_mode = entity.inserter_filter_mode
  end

  data.use_filters = GameUtils.safe_get(entity, "use_filters")

  if entity.inserter_stack_size_override and entity.inserter_stack_size_override > 0 then
    data.stack_size_override = entity.inserter_stack_size_override
  end

  if entity.inserter_spoil_priority then
    data.spoil_priority = entity.inserter_spoil_priority
  end

  return data
end

EntityHandlers["container"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  if entity.type == "logistic-container" then
    data.request_from_buffers = GameUtils.safe_get(entity, "request_from_buffers")
  end
  if entity.type == "logistic-container" and entity.prototype.logistic_mode == "storage" then
    local storage_filter = GameUtils.safe_get(entity, "storage_filter")
    if storage_filter then
      local filter_name = storage_filter.name
      if type(filter_name) ~= "string" and filter_name then
        filter_name = filter_name.name
      end
      local quality = storage_filter.quality
      if type(quality) ~= "string" and quality then
        quality = quality.name
      end
      if filter_name then
        data.storage_filter = { name = filter_name, quality = quality or GameUtils.QUALITY_NORMAL }
      end
    end
  end

  if entity.type == "infinity-container" then
    data.override_logistic_mode = GameUtils.safe_get(entity, "override_logistic_mode")
    data.saved_request_filters = GameUtils.safe_get(entity, "saved_request_filters")
    data.saved_storage_filters = GameUtils.safe_get(entity, "saved_storage_filters")
    data.saved_request_from_buffers = GameUtils.safe_get(entity, "saved_request_from_buffers")
    data.saved_set_requests = GameUtils.safe_get(entity, "saved_set_requests")
  end

  if entity.type == "linked-container" then
    local link_id = GameUtils.safe_get(entity, "link_id")
    if link_id ~= nil and link_id ~= 0 then
      data.link_id = link_id
    end
  end

  if entity.type == "proxy-container" then
    -- The chosen inventory stays while nothing is linked.
    local target = entity.proxy_target_entity
    data.proxy_target_inventory = entity.proxy_target_inventory
    if target and target.valid then
      data.proxy_target_id = target.unit_number or GameUtils.make_stable_id(target)
    end
  end

  return data
end

EntityHandlers["pump"] = function(entity)
  local data = {
    fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  }

  local filter_success, fluid_filter = pcall(function() return entity.get_fluid_filter(1) end)
  if not filter_success then
    log(string.format("[entity-handlers] get_fluid_filter failed on %s: %s", entity.name, tostring(fluid_filter)))
  elseif fluid_filter then
    data.fluid_filter = fluid_filter.name
  end

  return data
end

for k, fn in pairs(WorldHandlers) do
  EntityHandlers[k] = fn
end

return EntityHandlers
