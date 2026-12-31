local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local GameUtils = require("modules/surface_export/utils/game-utils")
local GhostSettings = require("modules/surface_export/utils/ghost-settings")

local WorldHandlers = {}

WorldHandlers["train"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  if entity.train and entity.type == "locomotive" then
    data.schedule = entity.train.schedule
  end

  if entity.orientation then
    data.orientation = entity.orientation
  end

  data.color = GameUtils.extract_color(entity)

  data.enable_logistics_while_moving = GameUtils.safe_get(entity, "enable_logistics_while_moving")

  data.copy_color_from_train_stop = GameUtils.safe_get(entity, "copy_color_from_train_stop")

  if entity.grid and entity.grid.valid and #entity.grid.equipment > 0 then
    data.equipment_grid = InventoryScanner.extract_equipment_grid(entity.grid)
  end

  return data
end

local function capture_vehicle(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  if entity.grid and entity.grid.valid and #entity.grid.equipment > 0 then
    data.equipment_grid = InventoryScanner.extract_equipment_grid(entity.grid)
  end

  data.enable_logistics_while_moving = GameUtils.safe_get(entity, "enable_logistics_while_moving")
  data.driver_is_gunner = GameUtils.safe_get(entity, "driver_is_gunner")

  -- intentional probe; only cars and spidertrons have one here, no log
  local gun_success, selected_gun_index = pcall(function() return entity.selected_gun_index end)
  if gun_success and selected_gun_index then
    data.selected_gun_index = selected_gun_index
  end

  data.color = GameUtils.extract_color(entity)

  return data
end

WorldHandlers["car"] = function(entity)
  local data = capture_vehicle(entity)
  data.orientation = entity.orientation
  return data
end

WorldHandlers["spider-vehicle"] = function(entity)
  local data = capture_vehicle(entity)

  if entity.autopilot_destination then
    data.autopilot_destination = entity.autopilot_destination
  end

  -- intentional probe; only spidertrons aim by themselves, no log
  local targeting_success, auto_targeting = pcall(function() return entity.vehicle_automatic_targeting_parameters end)
  if targeting_success and auto_targeting then
    data.automatic_targeting_parameters = {
      auto_target_without_gunner = auto_targeting.auto_target_without_gunner,
      auto_target_with_gunner = auto_targeting.auto_target_with_gunner
    }
  end

  -- intentional probe; the game documents it for spidertrons only, no log
  local label_success, label = pcall(function() return entity.entity_label end)
  if label_success and label and label ~= "" then
    data.label = label
  end

  return data
end

WorldHandlers["combinator"] = function(entity)
  local data = {}

  -- intentional probe; only combinators have one, no log
  local desc_success, description = pcall(function() return entity.combinator_description end)
  if desc_success and description and description ~= "" then
    data.player_description = description
  end

  return data
end

local PRIORITY_SLOT_SCAN_LIMIT = 64

WorldHandlers["turret"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  -- intentional probe; only turrets have them, and artillery is not one, no log
  local priority_success, priority_targets = pcall(function() return entity.priority_targets end)
  if priority_success and priority_targets and #priority_targets > 0 then
    local by_slot = {}
    for slot = 1, PRIORITY_SLOT_SCAN_LIMIT do
      if #by_slot == #priority_targets then break end
      -- intentional probe; the game raises an error past the last slot, no log
      local slot_ok, target_proto = pcall(function() return entity.get_priority_target(slot) end)
      if not slot_ok then break end
      if target_proto then
        by_slot[#by_slot + 1] = { index = slot, name = target_proto.name }
      end
    end
    local slots_agree = #by_slot == #priority_targets
    for i, target_proto in ipairs(priority_targets) do
      slots_agree = slots_agree and by_slot[i].name == target_proto.name
    end
    if slots_agree then
      data.priority_targets = by_slot
    else
      data.priority_targets = {}
      for i, target_proto in ipairs(priority_targets) do
        table.insert(data.priority_targets, {
          index = i,
          name = target_proto.name
        })
      end
    end
  end

  data.ignore_unprioritised_targets = GameUtils.safe_get(entity, "ignore_unprioritised_targets")

  return data
end

WorldHandlers["resource"] = function(entity)
  return { amount = entity.amount }
end

WorldHandlers["mining-drill"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity),
    fluidboxes = InventoryScanner.extract_fluidboxes(entity)
  }

  -- intentional probe; not every mining-drill prototype exposes these, absence is not a finding
  local mp_ok, mining_progress = pcall(function() return entity.mining_progress end)
  if mp_ok and mining_progress and mining_progress > 0 then
    data.mining_progress = mining_progress
  end
  -- intentional probe; same rationale as mining_progress
  local bmp_ok, bonus_mining_progress = pcall(function() return entity.bonus_mining_progress end)
  if bmp_ok and bonus_mining_progress and bonus_mining_progress > 0 then
    data.bonus_mining_progress = bonus_mining_progress
  end

  if (entity.filter_slot_count or 0) > 0 then
    local filter_success, filter = pcall(function() return entity.get_filter(1) end)
    if not filter_success then
      log(string.format("[EntityHandlers] mining-drill get_filter(1) failed on %s: %s",
        entity.name, tostring(filter)))
    elseif filter then
      local name = filter
      if type(name) ~= "string" then
        name = filter.name
        if type(name) ~= "string" and name then name = name.name end
      end
      if name then
        data.filter = { name = name }
      end
    end
  end

  data.mining_drill_filter_mode = GameUtils.safe_get(entity, "mining_drill_filter_mode")

  return data
end

WorldHandlers["lab"] = function(entity)
  return {
    inventories = InventoryScanner.extract_all_inventories(entity),
    started_packs = GameUtils.read_started_packs(entity)
  }
end

WorldHandlers["roboport"] = function(entity)
  return {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }
end

WorldHandlers["artillery-turret"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  data.artillery_auto_targeting = GameUtils.safe_get(entity, "artillery_auto_targeting")

  return data
end

WorldHandlers["rocket-silo"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  -- intentional probe; failure expected on the rocket types routed to this handler, no log
  local recipe_ok, recipe, recipe_quality = pcall(function() return entity.get_recipe() end)
  if recipe_ok then
    if recipe then
      data.recipe = recipe.name
    end
    if recipe_quality and recipe_quality.name ~= GameUtils.QUALITY_NORMAL then
      data.recipe_quality = recipe_quality.name
    end
  end

  data.rocket_parts = GameUtils.safe_get(entity, "rocket_parts")
  data.send_to_orbit_automatically = GameUtils.safe_get(entity, "send_to_orbit_automatically")
  data.use_transitional_requests = GameUtils.safe_get(entity, "use_transitional_requests")

  return data
end

WorldHandlers["gate"] = function(_entity)
  return nil
end

WorldHandlers["power-switch"] = function(entity)
  local data = {}

  data.switch_state = GameUtils.safe_get(entity, "power_switch_state")

  return next(data) and data or nil
end

WorldHandlers["agricultural-tower"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }

  return data
end

WorldHandlers["programmable-speaker"] = function(entity)
  -- Playback belongs to the entity even when it has no circuit behavior.
  local data = {
    speaker_parameters = GameUtils.safe_get(entity, "parameters"),
    alert_parameters = GameUtils.safe_get(entity, "alert_parameters"),
  }

  return next(data) and data or nil
end

WorldHandlers["lamp"] = function(entity)
  local data = {}

  data.color = GameUtils.extract_color(entity)

  data.always_on = GameUtils.safe_get(entity, "always_on")

  return next(data) and data or nil
end

WorldHandlers["entity-ghost"] = function(entity)
  local data = {
    ghost_name = entity.ghost_name
  }

  if entity.insert_plan and #entity.insert_plan > 0 then
    data.insert_plan = entity.insert_plan
  end

  if entity.quality and entity.quality.name ~= GameUtils.QUALITY_NORMAL then
    data.ghost_quality = entity.quality.name
  end

  -- Without these the check before a transfer's deletion refuses.
  local ok, settings = pcall(GhostSettings.read, entity)
  if ok then
    data.ghost_settings = settings
  else
    log(string.format("[Export] Settings of the %s ghost at (%.1f, %.1f) are unreadable: %s",
      tostring(entity.ghost_name), entity.position.x, entity.position.y, tostring(settings)))
  end

  return data
end

WorldHandlers["tile-ghost"] = function(entity)
  local data = {
    ghost_name = entity.ghost_name
  }

  return data
end

WorldHandlers["item-request-proxy"] = function(entity)
  local data = {}

  if entity.insert_plan and #entity.insert_plan > 0 then
    data.insert_plan = entity.insert_plan
  end
  if #entity.removal_plan > 0 then data.removal_plan = entity.removal_plan end

  if entity.proxy_target and entity.proxy_target.valid then
    data.target_position = entity.proxy_target.position
    data.target_name = entity.proxy_target.name
  end

  return next(data) and data or nil
end

WorldHandlers["space-platform-hub"] = function(entity)
  local data = {
    inventories = InventoryScanner.extract_all_inventories(entity)
  }
  data.providing_to_other_platforms = GameUtils.safe_get(entity, "providing_to_other_platforms")
  data.request_missing_construction_materials = GameUtils.safe_get(entity, "request_missing_construction_materials")
  data.request_from_buffers = GameUtils.safe_get(entity, "request_from_buffers")
  data.damaged_tiles = entity.surface.platform.damaged_tiles
  return data
end

WorldHandlers["display-panel"] = function(entity)
  local data = {}
  data.display_panel_text = entity.display_panel_text
  data.display_panel_always_show = entity.display_panel_always_show
  data.display_panel_show_in_chart = entity.display_panel_show_in_chart
  data.display_panel_icon = GameUtils.safe_get(entity, "display_panel_icon")
  local behavior = entity.get_control_behavior()
  if behavior and behavior.records and #behavior.records > 0 then
    data.display_panel_messages = behavior.records
  end
  return next(data) and data or nil
end

WorldHandlers["train-stop"] = function(entity)
  local data = {}

  data.color = GameUtils.extract_color(entity)

  -- intentional probe; only train stops have a limit, no log
  local limit_success, trains_limit = pcall(function() return entity.trains_limit end)
  if limit_success and trains_limit then
    data.manual_trains_limit = trains_limit
  end

  -- intentional probe; only train stops have a priority, no log
  local priority_success, priority = pcall(function() return entity.train_stop_priority end)
  if priority_success and priority then
    data.priority = priority
  end

  return next(data) and data or nil
end

return WorldHandlers
