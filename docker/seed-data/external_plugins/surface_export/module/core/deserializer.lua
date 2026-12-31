local ConnectionRestoration = require("modules/surface_export/import_phases/connection_restoration")
local DeserializerItems = require("modules/surface_export/core/deserializer-items")
local DeserializerBehaviors = require("modules/surface_export/core/deserializer-behaviors")
local Util = require("modules/surface_export/utils/util")
local EntityFlags = require("modules/surface_export/core/entity-flags")
local MachineText = require("modules/surface_export/utils/machine-text")

local Deserializer = {}

local function safe_call(context, func)
  local ok, err = pcall(func)
  if not ok then
    log(string.format("[Deserializer Error] %s: %s", context, tostring(err)))
  end
  return ok
end

local SIMPLE_RESTORE_RULES = {
  { field = "crafting_progress", number = true, safecall = true,
    types = { ["assembling-machine"] = true, ["rocket-silo"] = true } },
  { field = "result_quality", safecall = true, types = { ["assembling-machine"] = true } },
  { field = "character_corpse_death_cause", safecall = true, types = { ["character-corpse"] = true } },
  { field = "bonus_progress", number = true, safecall = true },
  { field = "player_description", prop = "combinator_description", safecall = true },
  { field = "ignore_unprioritised_targets", present = true, safecall = true, no_entity_guard = true },
  { field = "use_filters", present = true },
  { field = "filter_mode", prop = "inserter_filter_mode" },
  { field = "stack_size_override", prop = "inserter_stack_size_override" },
  { field = "spoil_priority", prop = "inserter_spoil_priority", safecall = true },
  { field = "filter", prop = "splitter_filter", safecall = true,
    types = { ["splitter"] = true, ["lane-splitter"] = true } },
  { field = "loader_filter_mode", safecall = true, types = { ["loader"] = true, ["loader-1x1"] = true } },
  { field = "loader_belt_stack_size_override", safecall = true,
    types = { ["loader"] = true, ["loader-1x1"] = true } },
  { field = "mining_drill_filter_mode", safecall = true, types = { ["mining-drill"] = true } },
  { field = "storage_filter", safecall = true, types = { ["logistic-container"] = true } },
  { field = "request_from_buffers", present = true, safecall = true, types = { ["logistic-container"] = true } },
  { field = "valve_threshold_override", safecall = true, types = { ["valve"] = true } },
  { field = "send_to_orbit_automatically", present = true, safecall = true, types = { ["rocket-silo"] = true } },
  { field = "use_transitional_requests", present = true, safecall = true, types = { ["rocket-silo"] = true } },
  { field = "alert_parameters", safecall = true, types = { ["programmable-speaker"] = true } },
  { field = "speaker_parameters", prop = "parameters", safecall = true, types = { ["programmable-speaker"] = true } },
  { field = "linked_belt_type", safecall = true, types = { ["linked-belt"] = true } },
  { field = "link_id", safecall = true, types = { ["linked-container"] = true } },
  { field = "override_logistic_mode", safecall = true, types = { ["infinity-container"] = true } },
  { field = "saved_request_filters", safecall = true, types = { ["infinity-container"] = true } },
  { field = "saved_storage_filters", safecall = true, types = { ["infinity-container"] = true } },
  { field = "saved_request_from_buffers", present = true, safecall = true,
    types = { ["infinity-container"] = true } },
  { field = "saved_set_requests", present = true, safecall = true, types = { ["infinity-container"] = true } },
  { field = "input_priority", prop = "splitter_input_priority", safecall = true },
  { field = "output_priority", prop = "splitter_output_priority", safecall = true },
  { field = "color", safecall = true },
  { field = "always_on", present = true, safecall = true },
  { field = "rocket_parts" },
  { field = "artillery_auto_targeting", present = true, safecall = true },
  { field = "autopilot_destination" },
  { field = "switch_state", prop = "power_switch_state", present = true, safecall = true,
    types = { ["power-switch"] = true } },
  { field = "automatic_targeting_parameters", prop = "vehicle_automatic_targeting_parameters",
    present = true, safecall = true, types = { ["spider-vehicle"] = true } },
}

for field, entity_type in pairs(EntityFlags) do
  SIMPLE_RESTORE_RULES[#SIMPLE_RESTORE_RULES + 1] = {
    field = field, present = true, safecall = true, types = { [entity_type] = true },
  }
end

local function apply_simple_restore_rules(entity, data)
  for _, rule in ipairs(SIMPLE_RESTORE_RULES) do
    local value = data[rule.field]
    if rule.number then value = tonumber(value) end
    local has_value = value ~= nil and (rule.present or value ~= false)
    local prop = rule.prop or rule.field
    local applies
    if rule.types then
      applies = rule.types[entity.type] or false
    elseif rule.no_entity_guard then
      applies = true
    else
      -- intentional probe; failure expected on classes where the read throws, no log
      local read_ok, read_val = pcall(function() return entity[prop] end)
      applies = read_ok and read_val ~= nil
    end
    if has_value and applies then
      if rule.safecall then
        safe_call(string.format("%s for %s", prop, entity.name),
          function() entity[prop] = value end)
      else
        entity[prop] = value
      end
    end
  end
end

function Deserializer.create_entity(surface, entity_data)
  if entity_data.name == "space-platform-hub" then
    log("[Deserializer] Skipping space-platform-hub (created automatically with platform)")
    return nil
  end

  local params = {
    name = entity_data.name,
    position = entity_data.position,
    direction = entity_data.direction or defines.direction.north,
    force = entity_data.force or "player",
    create_build_effect_smoke = false,
    raise_built = false
  }

  if entity_data.orientation then
    params.orientation = entity_data.orientation
  end

  if entity_data.quality then
    params.quality = entity_data.quality
  end

  if entity_data.type == "underground-belt" and entity_data.specific_data then
    params.type = entity_data.specific_data.belt_to_ground_type
  end

  if (entity_data.type == "loader" or entity_data.type == "loader-1x1")
      and entity_data.specific_data and entity_data.specific_data.loader_type then
    params.type = entity_data.specific_data.loader_type
  end

  if entity_data.type == "resource" and entity_data.specific_data
      and entity_data.specific_data.amount then
    params.amount = entity_data.specific_data.amount
  end

  if entity_data.type == "item-request-proxy" then
    local sd = entity_data.specific_data or {}
    local tp = sd.target_position or entity_data.position
    local tpx, tpy = tp.x or tp[1], tp.y or tp[2]
    local target, fallback
    for _, candidate in ipairs(surface.find_entities_filtered({
      area = { { tpx - 0.3, tpy - 0.3 }, { tpx + 0.3, tpy + 0.3 } } })) do
      if candidate.valid and candidate.unit_number and candidate.type ~= "item-request-proxy" then
        if sd.target_name and candidate.name == sd.target_name then
          target = candidate
          break
        end
        fallback = fallback or candidate
      end
    end
    target = target or (not sd.target_name and fallback) or nil
    if not target and fallback then
      log(string.format("[Deserializer] item-request-proxy target name '%s' not found at (%.1f, %.1f); nearest candidate '%s' NOT used — proxy dropped",
        tostring(sd.target_name), tpx, tpy, fallback.name))
    end
    if not target then
      log(string.format("[Deserializer Error] item-request-proxy at (%.1f, %.1f): no target entity at (%.1f, %.1f) — proxy dropped",
        entity_data.position.x or entity_data.position[1] or 0,
        entity_data.position.y or entity_data.position[2] or 0, tpx, tpy))
      return nil
    end
    params.target = target
    params.modules = sd.insert_plan
    params.removal_plan = sd.removal_plan
  end

  if entity_data.type == "character-corpse" and entity_data.specific_data
      and entity_data.specific_data.corpse_inventory_size then
    params.inventory_size = entity_data.specific_data.corpse_inventory_size
  end

  if entity_data.type == "entity-ghost" and entity_data.specific_data then
    params.inner_name = entity_data.specific_data.ghost_name
    if entity_data.specific_data.ghost_quality then
      params.quality = entity_data.specific_data.ghost_quality
    end
    -- The blueprint also gives the end of an underground or linked belt, which cannot be changed later.
    local settings = entity_data.specific_data.ghost_settings
    params.type = entity_data.specific_data.loader_type or (settings and settings.blueprint.type)
  elseif entity_data.type == "tile-ghost" and entity_data.specific_data then
    params.inner_name = entity_data.specific_data.ghost_name
  end

  local success, result = pcall(function()
    return surface.create_entity(params)
  end)

  if not success then
    log(string.format("[Deserializer Error] create_entity %s at (%.1f, %.1f): %s",
      entity_data.name,
      entity_data.position.x or entity_data.position[1] or 0,
      entity_data.position.y or entity_data.position[2] or 0,
      tostring(result)))
    return nil
  end

  local entity = result
  if not entity then
    return nil
  end

  if entity.valid and (entity.type == "assembling-machine" or entity.type == "rocket-silo")
    and entity_data.specific_data and entity_data.specific_data.recipe then
    local recipe_success = safe_call(
      string.format("set_recipe %s for %s", entity_data.specific_data.recipe, entity.name),
      function() entity.set_recipe(entity_data.specific_data.recipe, entity_data.specific_data.recipe_quality) end
    )
    if recipe_success then
      if entity_data.direction and entity.direction ~= entity_data.direction then
        entity.direction = entity_data.direction
      end
    end
  end

  if entity_data.mirror then
    safe_call(string.format("mirroring for %s", entity.name),
      function() entity.mirroring = true end)
  end

  if entity_data.health and entity.health then
    entity.health = entity_data.health
  end

  return entity
end

function Deserializer.restore_entity_state(entity, entity_data)
  if not entity.valid then
    return
  end

  -- Only mods and scripts set these.
  for _, field in ipairs({ "destructible", "protected", "local_effect" }) do
    if entity_data[field] ~= nil then
      local ok, err = pcall(function() entity[field] = entity_data[field] end)
      if not ok then log("[Deserializer] " .. field .. " restore failed for " .. entity.name .. ": " .. tostring(err)) end
    end
  end

  if entity_data.name_tag ~= nil then
    -- Assigning an occupied tag silently strips its owner, even on another
    -- surface. Never take it, even temporarily. The transfer gate checks ownership.
    local ok, err = pcall(function()
      local owner = game.get_entity_by_tag(entity_data.name_tag)
      if owner == nil then entity.name_tag = entity_data.name_tag end
    end)
    if not ok then log("[Deserializer] name_tag restore failed for " .. entity.name .. ": " .. tostring(err)) end
  end

  if entity_data.backer_name ~= nil then
    safe_call(string.format("backer_name for %s", entity.name),
      function() entity.backer_name = entity_data.backer_name end)
  end

  if entity_data.custom_status ~= nil then
    local ok, err = pcall(function() entity.custom_status = entity_data.custom_status end)
    if not ok then log("[Deserializer] custom_status restore failed for " .. entity.name .. ": " .. tostring(err)) end
  end

  if type(entity_data.last_user) == "string" then
    local player = game.get_player(entity_data.last_user)
    if player then
      local ok, err = pcall(function() entity.last_user = player end)
      if not ok then log("[Deserializer] last_user restore failed for " .. entity.name .. ": " .. tostring(err)) end
    end
  end

  if entity_data.tags then
    safe_call(string.format("tags for %s", entity.name),
      function() entity.tags = entity_data.tags end)
  end

  if not entity_data.specific_data then
    return
  end

  local data = entity_data.specific_data

  if entity.type == "entity-ghost" then
    if data.insert_plan and #data.insert_plan > 0 then
      safe_call(string.format("insert_plan for ghost of %s", tostring(data.ghost_name)),
        function() entity.insert_plan = data.insert_plan end)
    end
    return
  end

  if entity.type == "tile-ghost" then
    return
  end

  if entity.type == "display-panel" then
    for _, field in ipairs({ "display_panel_text", "display_panel_always_show", "display_panel_show_in_chart", "display_panel_icon" }) do
      if data[field] ~= nil then
        safe_call(string.format("%s for %s", field, entity.name), function() entity[field] = data[field] end)
      end
    end
    if data.display_panel_messages then
      safe_call(string.format("display-panel messages for %s", entity.name), function()
        entity.get_or_create_control_behavior().records = data.display_panel_messages
      end)
    end
    return
  end

  if entity.type == "item-request-proxy" then return end

  local IS_CRAFTER = { ["assembling-machine"] = true, ["rocket-silo"] = true }
  if data.recipe and IS_CRAFTER[entity.type] then
    local current_recipe, current_quality = entity.get_recipe()
    local current_recipe_name = current_recipe and current_recipe.name
    local current_quality_name = (current_quality and current_quality.name) or Util.QUALITY_NORMAL
    local wanted_quality_name = data.recipe_quality or Util.QUALITY_NORMAL
    if current_recipe_name ~= data.recipe or current_quality_name ~= wanted_quality_name then
      safe_call(string.format("set_recipe %s (quality %s) for %s", data.recipe, wanted_quality_name, entity.name),
        function() entity.set_recipe(data.recipe, data.recipe_quality) end)
    end
  end

  if data.grown_ticks_remaining ~= nil then
    -- A plant can have been grown for longer than this world exists. The game refuses a date before its start.
    safe_call(string.format("plant grow-tick for %s", entity.name),
      function() entity.tick_grown = math.max(0, game.tick + data.grown_ticks_remaining) end)
  end

  if data.corpse_death_ticks_ago ~= nil then
    safe_call(string.format("corpse death-tick for %s", entity.name),
      function() entity.character_corpse_tick_of_death = math.max(0, game.tick - data.corpse_death_ticks_ago) end)
  end

  apply_simple_restore_rules(entity, data)

  if entity.type == "inserter" and entity.prototype.allow_custom_vectors then
    if data.pickup_position ~= nil then
      safe_call(string.format("pickup_position for %s", entity.name),
        function() entity.pickup_position = data.pickup_position end)
    end
    if data.drop_position ~= nil then
      safe_call(string.format("drop_position for %s", entity.name),
        function() entity.drop_position = data.drop_position end)
    end
  end

  if entity.type == "linked-belt" and entity_data.direction ~= nil then
    safe_call(string.format("linked-belt direction for %s", entity.name),
      function() entity.direction = entity_data.direction end)
  end

  if data.schedule and entity.train then
    entity.train.schedule = data.schedule
  end

  -- Earlier files carry the combinator parameters here too.
  if data.parameters then
    local cb = entity.get_control_behavior()
    if cb then
      safe_call(string.format("combinator parameters for %s", entity.name),
        function() cb.parameters = data.parameters end)
    end
  end

  if data.priority_targets and #data.priority_targets > 0 then
    local slots_written = true
    for _, target in ipairs(data.priority_targets) do
      slots_written = safe_call(string.format("set_priority_target %d=%s for %s", target.index, target.name, entity.name),
        function() entity.set_priority_target(target.index, target.name) end) and slots_written
    end
    if not slots_written then
      for position, target in ipairs(data.priority_targets) do
        safe_call(string.format("set_priority_target %d=%s for %s (in order)", position, target.name, entity.name),
          function() entity.set_priority_target(position, target.name) end)
      end
    end
  end

  -- Exports from before each inventory carried its own limit.
  if data.bar then
    safe_call(string.format("inventory bar for %s", entity.name), function()
      local inv = entity.get_inventory(defines.inventory.chest)
      if inv and inv.valid then
        inv.set_bar(data.bar)
      end
    end)
  end

  for _, pack in ipairs(data.started_packs or {}) do
    safe_call(string.format("started %s in %s", pack.name, entity.name), function()
      entity.set_stored_durability(pack.name, { durability = tonumber(pack.durability), quality = pack.quality })
    end)
  end

  if data.fluid_filter then
    safe_call(string.format("fluid_filter for %s", entity.name), function()
      if not entity.set_fluid_filter(1, data.fluid_filter) then
        error(string.format("the engine refused the filter '%s'", tostring(data.fluid_filter)))
      end
    end)
  end

  if data.filter and entity.type == "mining-drill" and (entity.filter_slot_count or 0) > 0 then
    local filter_name = type(data.filter) == "table" and data.filter.name or data.filter
    safe_call(string.format("set_filter for %s", entity.name),
      function() entity.set_filter(1, filter_name) end)
  end

  if entity.type == "train-stop" then
    if data.manual_trains_limit and entity.trains_limit ~= nil then
      safe_call(string.format("trains_limit for %s", entity.name),
        function() entity.trains_limit = data.manual_trains_limit end)
    end

    if data.priority ~= nil then
      safe_call(string.format("train-stop priority for %s", entity.name),
        function() entity.train_stop_priority = data.priority end)
    end
  end

  if data.equipment_grid and entity.grid and entity.grid.valid then
    DeserializerItems.restore_equipment_grid(entity.grid, data.equipment_grid)
  end

  if entity.train then
    if data.enable_logistics_while_moving ~= nil and entity.enable_logistics_while_moving ~= nil then
      safe_call(string.format("enable_logistics_while_moving for %s", entity.name),
        function() entity.enable_logistics_while_moving = data.enable_logistics_while_moving end)
    end

    if data.copy_color_from_train_stop ~= nil and entity.copy_color_from_train_stop ~= nil then
      safe_call(string.format("copy_color_from_train_stop for %s", entity.name),
        function() entity.copy_color_from_train_stop = data.copy_color_from_train_stop end)
    end
  end

  if entity.type == "space-platform-hub" then
    for _, hub_field in ipairs({
      "providing_to_other_platforms",
      "request_missing_construction_materials",
      "request_from_buffers",
    }) do
      if data[hub_field] ~= nil then
        safe_call(string.format("%s for %s", hub_field, entity.name),
          function() entity[hub_field] = data[hub_field] end)
      end
    end
  end

  if entity.type == "car" or entity.type == "spider-vehicle" then
    if data.orientation and entity.orientation ~= nil then
      safe_call(string.format("vehicle orientation for %s", entity.name),
        function() entity.orientation = data.orientation end)
    end

    if data.driver_is_gunner ~= nil then
      safe_call(string.format("driver_is_gunner for %s", entity.name),
        function() entity.driver_is_gunner = data.driver_is_gunner end)
    end

    if data.selected_gun_index and entity.selected_gun_index ~= nil then
      safe_call(string.format("selected_gun_index for %s", entity.name),
        function() entity.selected_gun_index = data.selected_gun_index end)
    end

    if data.enable_logistics_while_moving ~= nil and entity.enable_logistics_while_moving ~= nil then
      safe_call(string.format("vehicle logistics for %s", entity.name),
        function() entity.enable_logistics_while_moving = data.enable_logistics_while_moving end)
    end

    if data.label and entity.type == "spider-vehicle" then
      safe_call(string.format("spidertron label for %s", entity.name),
        function() entity.entity_label = data.label end)
    end
  end

  if data.burner and entity.burner then
    local burner_data = data.burner
    local burning = burner_data.currently_burning
    if burning and burning.name then
      if prototypes.item[burning.name] then
        safe_call("burning fuel of " .. MachineText.name(entity), function()
          entity.burner.currently_burning = {
            name = burning.name,
            quality = burning.quality or Util.QUALITY_NORMAL
          }
        end)
      else
        log(string.format("[Deserializer] Skipped burning fuel '%s' of %s (unknown item, mod missing?)",
          tostring(burning.name), MachineText.name(entity)))
      end
    else
      -- A new burner inserter starts with free wood.
      safe_call("clearing the fuel of " .. MachineText.name(entity),
        function() entity.burner.currently_burning = nil end)
    end
    if burner_data.remaining_burning_fuel then
      safe_call("remaining fuel of " .. MachineText.name(entity),
        function() entity.burner.remaining_burning_fuel = burner_data.remaining_burning_fuel end)
    end
  end

  for field, value in pairs(data.power or {}) do
    safe_call(field .. " of " .. MachineText.name(entity), function() entity[field] = tonumber(value) end)
  end

  if data.energy ~= nil then
    safe_call("stored energy of " .. MachineText.name(entity),
      function() entity.energy = data.energy end)
  end

  if data.temperature ~= nil then
    safe_call("temperature of " .. MachineText.name(entity),
      function() entity.temperature = tonumber(data.temperature) end)
  end
end

Deserializer.new_item_state_session = DeserializerItems.new_item_state_session
Deserializer.release_item_state_session = DeserializerItems.release_item_state_session
Deserializer.restore_item_properties = DeserializerItems.restore_item_properties
Deserializer.restore_inventories = DeserializerItems.restore_inventories
Deserializer.restore_equipment_grid = DeserializerItems.restore_equipment_grid
Deserializer.restore_nested_inventory = DeserializerItems.restore_nested_inventory
Deserializer.create_ground_item = DeserializerItems.create_ground_item
Deserializer.place_stack = DeserializerItems.place_stack

Deserializer.place_tiles = DeserializerBehaviors.place_tiles
Deserializer.restore_deferred_control_behavior = DeserializerBehaviors.restore_deferred_control_behavior
Deserializer.restore_control_behavior = DeserializerBehaviors.restore_control_behavior
Deserializer.restore_logistic_sections = DeserializerBehaviors.restore_logistic_sections
Deserializer.restore_entity_filters = DeserializerBehaviors.restore_entity_filters
Deserializer.restore_proxy_targets = DeserializerBehaviors.restore_proxy_targets
Deserializer.restore_linked_belts = DeserializerBehaviors.restore_linked_belts

Deserializer.restore_circuit_connections = ConnectionRestoration.restore_circuit_connections
Deserializer.prune_pole_copper = ConnectionRestoration.prune_pole_copper

return Deserializer
