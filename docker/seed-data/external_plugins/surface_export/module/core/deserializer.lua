local ConnectionRestoration = require("modules/surface_export/import_phases/connection_restoration")
local Util = require("modules/surface_export/utils/util")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local EntityFlags = require("modules/surface_export/core/entity-flags")

local Deserializer = {}

local function safe_call(context, func)
  local ok, err = pcall(func)
  if not ok then
    log(string.format("[Deserializer Error] %s: %s", context, tostring(err)))
  end
  return ok
end

function Deserializer.new_item_state_session()
  return { applied = 0, declined = 0, failed = 0, logged = 0 }
end

function Deserializer.release_item_state_session(session)
  if session and session.scratch then
    Util.pcall_warn("[Deserializer] item-state scratch release", function()
      InventoryScanner.release_item_state_cache(session.scratch)
    end)
    session.scratch = false
  end
end

local function session_scratch(session)
  if session.scratch == nil then
    local ok, cache = pcall(InventoryScanner.new_item_state_cache)
    session.scratch = ok and cache or false
    if not ok then
      log(string.format("[Deserializer] item-state scratch unavailable (%s) — every export_string is declined; "
        .. "the plain stack is still placed", tostring(cache)))
    end
  end
  return session.scratch or nil
end

local function restore_item_scalar_properties(stack, item_data)
  if not stack or not stack.valid_for_read then return end

  if item_data.health and stack.health then
    stack.health = item_data.health
  end
  if item_data.durability and stack.durability then
    stack.durability = item_data.durability
  end
  if item_data.ammo and stack.ammo then
    stack.ammo = item_data.ammo
  end
  if item_data.spoil_percent and stack.spoil_percent then
    stack.spoil_percent = item_data.spoil_percent
  end
  if item_data.label and stack.is_item_with_label then
    -- An unlabelled stack reads nil, but the setter accepts only strings.
    if item_data.label.text ~= nil then stack.label = item_data.label.text end
    if item_data.label.color then
      stack.label_color = item_data.label.color
    end
    if item_data.label.allow_manual_change ~= nil then
      stack.allow_manual_label_change = item_data.label.allow_manual_change
    end
  end
  if item_data.custom_description and stack.custom_description then
    stack.custom_description = item_data.custom_description
  end
  if item_data.entity_data and stack.prototype.type == "item-with-entity-data" then
    local values = item_data.entity_data
    safe_call(string.format("item entity-data for %s", stack.name), function()
      if values.entity_label ~= nil then stack.entity_label = values.entity_label end
      if values.entity_color ~= nil then stack.entity_color = values.entity_color end
      if values.entity_enable_logistics_while_moving ~= nil then
        stack.entity_enable_logistics_while_moving = values.entity_enable_logistics_while_moving
      end
      if values.entity_logistics_enabled ~= nil then
        stack.entity_logistics_enabled = values.entity_logistics_enabled
      end
      if values.entity_request_from_buffers ~= nil then
        stack.entity_request_from_buffers = values.entity_request_from_buffers
      end
      if values.entity_logistic_sections ~= nil then
        stack.entity_logistic_sections = values.entity_logistic_sections
      end
      for _, field in ipairs({ "entity_driver_is_gunner", "entity_auto_target_with_gunner", "entity_auto_target_without_gunner" }) do
        if values[field] ~= nil then stack[field] = values[field] end
      end
    end)
  end
end

local function restore_export_string_with_session(stack, item, session)
  local name = stack.name
  local quality = (stack.quality and stack.quality.name) or Util.QUALITY_NORMAL
  local count = stack.count

  local scratch = session_scratch(session)
  local keeps, seen = false, "no scratch inventory"
  if scratch then
    keeps, seen = InventoryScanner.export_string_keeps_identity(scratch, name, quality, count, item.export_string)
  end
  if not keeps then
    session.declined = session.declined + 1
    restore_item_scalar_properties(stack, item)
    session.logged = session.logged + 1
    if session.logged <= 10 then
      log(string.format("[Deserializer] ITEM STATE DECLINED export_string for %s (%s) x%d: the scratch preflight "
        .. "read %s — the live stack keeps the plain item and its scalar properties, and was not written",
        name, quality, count, tostring(seen)))
    end
    return false
  end

  local ok, result = pcall(function() return stack.import_stack(item.export_string) end)
  if ok and result == 0 then
    -- The text of a blueprint leaves out whether its label may be changed by hand.
    restore_item_scalar_properties(stack, item)
    session.applied = session.applied + 1
    return true
  end
  session.failed = session.failed + 1
  session.logged = session.logged + 1
  if session.logged <= 10 then
    log(string.format("[Deserializer] ITEM STATE export_string WRITE FAILED for %s: %s", name,
      ok and ("import_stack returned " .. tostring(result)) or tostring(result)))
  end
  return false
end

local function restore_export_string_stack(stack, item, session)
  if not (stack and stack.valid_for_read) then
    log(string.format("[Deserializer] ITEM STATE export_string skipped for '%s': the plain stack did not take, "
      .. "so there is nothing to write the string onto", tostring(item.name)))
    return false
  end
  if session then return restore_export_string_with_session(stack, item, session) end

  local name = stack.name
  local transient = Deserializer.new_item_state_session()
  local ok, applied = pcall(restore_export_string_with_session, stack, item, transient)
  Deserializer.release_item_state_session(transient)
  if not ok then error(applied, 0) end
  if transient.declined + transient.failed > 0 then
    log(string.format("[Deserializer] ITEM STATE for %s on a restore with no session: declined %d failed %d — "
      .. "the guard ran, but these counts reach no import metrics",
      name, transient.declined, transient.failed))
  end
  return applied
end

local function place_plain_stack(stack, item)
  local stack_params = { name = item.name, count = item.count }
  if item.quality and item.quality ~= Util.QUALITY_NORMAL then
    stack_params.quality = item.quality
  end
  return pcall(function() stack.set_stack(stack_params) end)
end

local function restore_item_properties(stack, item_data, item_state)
  if not stack or not stack.valid_for_read then return end

  restore_item_scalar_properties(stack, item_data)

  if item_data.grid then
    -- A new packed vehicle has no grid until one is made.
    local grid = stack.grid or (stack.prototype.type == "item-with-entity-data" and stack.create_grid())
    Deserializer.restore_equipment_grid(grid, item_data.grid, item_state)
  end
  if item_data.nested_inventory and stack.is_item_with_inventory then
    local sub_inventory = stack.get_inventory(defines.inventory.item_main)
    if sub_inventory and sub_inventory.valid then
      Deserializer.restore_nested_inventory(sub_inventory, item_data.nested_inventory, item_state)
    end
  end
end

Deserializer.restore_item_properties = restore_item_properties

-- Every placed item is read back whole. One that lost anything counts as failed, which refuses the transfer.
local function restore_placed_stack(stack, item, item_state)
  if not InventoryScanner.has_state(item) or not stack or not stack.valid_for_read then return true end
  local session = item_state or Deserializer.new_item_state_session()
  local before = session.declined + session.failed
  local restore = item.export_string and restore_export_string_stack or restore_item_properties
  local ok, err = pcall(function()
    restore(stack, item, session)
    if session.declined + session.failed == before then InventoryScanner.verify_item_state(stack, item) end
  end)
  if not ok then
    session.failed = session.failed + 1
    session.logged = session.logged + 1
    if session.logged <= 10 then log("[Deserializer] ITEM STATE of " .. stack.name .. " differs: " .. tostring(err)) end
  end
  local complete = session.declined + session.failed == before
  if not item_state then Deserializer.release_item_state_session(session) end
  return complete, err or "its contents were declined"
end

local SIMPLE_RESTORE_RULES = {
  { field = "crafting_progress", safecall = true, types = { ["assembling-machine"] = true, ["rocket-silo"] = true } },
  { field = "result_quality", safecall = true, types = { ["assembling-machine"] = true } },
  { field = "character_corpse_death_cause", safecall = true, types = { ["character-corpse"] = true } },
  { field = "bonus_progress", safecall = true },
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
    local has_value
    if rule.present then
      has_value = value ~= nil
    else
      has_value = value and true or false
    end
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
  
  if entity_data.type == "assembling-machine" or entity_data.type == "furnace" then
    log(string.format("[DEBUG] Creating %s at (%.1f, %.1f) with direction=%s (type=%s)",
      entity_data.name,
      entity_data.position.x or entity_data.position[1],
      entity_data.position.y or entity_data.position[2],
      tostring(entity_data.direction),
      type(entity_data.direction)))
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

  if (entity_data.type == "assembling-machine" or entity_data.type == "furnace") and entity.valid then
    log(string.format("[DEBUG] Created %s - requested direction=%s, actual direction=%s, recipe=%s",
      entity_data.name,
      tostring(entity_data.direction),
      tostring(entity.direction),
      tostring(entity_data.specific_data and entity_data.specific_data.recipe or "none")))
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

function Deserializer.restore_segmented_unit_state(entity, wanted)
  local unit = entity.segmented_unit
  if not (unit and unit.valid) then
    log(string.format("[Deserializer] segmented_unit activity state DROPPED for %s: no unit on the entity",
      entity.name))
    return false
  end

  if wanted.minimum_activity_mode ~= nil then
    safe_call(string.format("minimum_activity_mode for %s", entity.name),
      function() unit.minimum_activity_mode = wanted.minimum_activity_mode end)
  end

  if wanted.activity_mode ~= nil then
    safe_call(string.format("activity_mode for %s", entity.name),
      function() unit.activity_mode = wanted.activity_mode end)
  end

  return true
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
    else
      log(string.format("[Deserializer] last_user '%s' is not a player on this instance — %s left unattributed",
        tostring(entity_data.last_user), entity.name))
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
    if data.display_panel_text ~= nil then
      safe_call(string.format("display_panel_text for %s", entity.name),
        function() entity.display_panel_text = data.display_panel_text end)
    end
    if data.display_panel_always_show ~= nil then
      safe_call(string.format("display_panel_always_show for %s", entity.name),
        function() entity.display_panel_always_show = data.display_panel_always_show end)
    end
    if data.display_panel_show_in_chart ~= nil then
      safe_call(string.format("display_panel_show_in_chart for %s", entity.name),
        function() entity.display_panel_show_in_chart = data.display_panel_show_in_chart end)
    end
    if data.display_panel_icon ~= nil then
      safe_call(string.format("display_panel_icon for %s", entity.name),
        function() entity.display_panel_icon = data.display_panel_icon end)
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
    safe_call(string.format("plant grow-tick for %s", entity.name),
      function() entity.tick_grown = game.tick + data.grown_ticks_remaining end)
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
    
    if data.color and entity.color ~= nil then
      safe_call(string.format("train-stop color for %s", entity.name),
        function() entity.color = data.color end)
    end
  end

  if data.equipment_grid and entity.grid and entity.grid.valid then
    Deserializer.restore_equipment_grid(entity.grid, data.equipment_grid)
  end

  if entity.train then
    if data.color and entity.color ~= nil then
      safe_call(string.format("train color for %s", entity.name),
        function() entity.color = data.color end)
    end
    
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
    if data.color and entity.color ~= nil then
      safe_call(string.format("vehicle color for %s", entity.name),
        function() entity.color = data.color end)
    end
    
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
        safe_call(string.format("burner currently_burning for %s", entity.name), function()
          entity.burner.currently_burning = {
            name = burning.name,
            quality = burning.quality or Util.QUALITY_NORMAL
          }
        end)
      else
        log(string.format("[Deserializer] Skipped burner currently_burning '%s' for %s (unknown item, mod missing?)",
          tostring(burning.name), entity.name))
      end
    else
      -- A new burner inserter starts with free wood.
      safe_call(string.format("clear burner currently_burning for %s", entity.name),
        function() entity.burner.currently_burning = nil end)
    end
    if burner_data.remaining_burning_fuel then
      safe_call(string.format("burner remaining_burning_fuel for %s", entity.name),
        function() entity.burner.remaining_burning_fuel = burner_data.remaining_burning_fuel end)
    end
  end

  if data.energy ~= nil then
    safe_call(string.format("energy for %s", entity.name),
      function() entity.energy = data.energy end)
  end

  if data.temperature ~= nil then
    safe_call(string.format("temperature for %s", entity.name),
      function() entity.temperature = data.temperature end)
  end

  if data.segmented_unit then
    Deserializer.restore_segmented_unit_state(entity, data.segmented_unit)
  end
end

-- The game refuses every script write to a machine's dump slots (insert and set_stack, with or without a
-- recipe). Their contents go back into the slots the machine does take them in: the product slots of its
-- recipe, then its ingredient slots. A machine whose circuit took its recipe away has neither, so it gets
-- a recipe that holds the items. Its circuit control is written back after validation and decides again,
-- and the game then moves the items wherever that decision puts them, as it did on the source.
-- What no slot of the machine takes is surplus (owner decision): it is logged, recorded with the machine
-- under dump_items, and the import takes it out of the expected totals.
local function dump_recipes_for(entity, items)
  local machine_categories = entity.prototype.crafting_categories or {}
  local found, order, counted = {}, {}, {}
  for _, item in ipairs(items) do
    if not counted[item.name] then
      counted[item.name] = {}
      for _, filter in ipairs({ "has-product-item", "has-ingredient-item" }) do
        local recipes = prototypes.get_recipe_filtered({
          { filter = filter, elem_filters = { { filter = "name", name = item.name } } },
        })
        for name, recipe in pairs(recipes) do
          local craftable = false
          for _, category in pairs(recipe.categories) do
            if machine_categories[category] then craftable = true end
          end
          local force_recipe = entity.force.recipes[name]
          if craftable and force_recipe and force_recipe.enabled and not counted[item.name][name] then
            counted[item.name][name] = true
            if not found[name] then
              found[name] = { name = name, holds = 0, slots = #recipe.products + #recipe.ingredients }
              order[#order + 1] = found[name]
            end
            found[name].holds = found[name].holds + 1
          end
        end
      end
    end
  end
  table.sort(order, function(a, b)
    if a.holds ~= b.holds then return a.holds > b.holds end
    if a.slots ~= b.slots then return a.slots < b.slots end
    return a.name < b.name
  end)
  return order
end

local function restore_dump_items(entity, entity_data, inv_data, overflow_losses, item_state)
  local where = string.format("%s at (%s, %s)", entity.name, tostring(entity.position.x), tostring(entity.position.y))
  local recipe_set
  local control = entity_data.control_behavior
  if not entity.get_recipe() and control and control.circuit_set_recipe then
    local first = inv_data.items[1]
    local quality = first and first.quality ~= Util.QUALITY_NORMAL and first.quality or nil
    for _, candidate in ipairs(dump_recipes_for(entity, inv_data.items)) do
      local set_ok, set_err = pcall(entity.set_recipe, candidate.name, quality)
      if not set_ok then
        log(string.format("[Import] %s: recipe %s could not be set for its dump leftovers: %s",
          where, candidate.name, tostring(set_err)))
      end
      local now = entity.get_recipe()
      if now and now.name == candidate.name then
        recipe_set = candidate.name
        break
      end
    end
  end

  for _, item in ipairs(inv_data.items) do
    local placed = 0
    -- Such an item needs a slot of its own, where what it holds can be put back and read again.
    local whole = item.export_string or item.grid or item.label or item.custom_description or item.nested_inventory or item.entity_data
    for _, inv_name in ipairs({ "crafter_output", "crafter_input" }) do
      local inventory = entity.get_inventory(defines.inventory[inv_name])
      if inventory and whole then
        -- The machine itself refuses the slots of its other ingredients.
        for i = 1, #inventory do
          if placed == 0 and Deserializer.place_stack(inventory[i], item, item_state) then placed = item.count end
        end
      elseif inventory and not whole and placed < item.count then
        -- A leftover can join a stack that is already there, so its state goes in with it.
        local ok, inserted = pcall(inventory.insert, { name = item.name, count = item.count - placed, quality = item.quality,
          health = item.health, durability = item.durability, ammo = item.ammo, spoil_percent = item.spoil_percent })
        if not ok then
          log(string.format("[Import] %s: %s refused %s from its dump slots: %s",
            where, inv_name, item.name, tostring(inserted)))
        elseif type(inserted) == "number" and inserted > 0 then
          placed = placed + inserted
        end
      end
    end
    if placed > 0 then
      log(string.format("[Import] %s: %d %s from its dump slots put in its recipe slots%s",
        where, placed, item.name,
        recipe_set and string.format(" (recipe %s set for them; its circuit decides again once it runs)", recipe_set) or ""))
    end
    if placed < item.count then
      local lost = item.count - placed
      log(string.format("[Import] %s: %d of %d %s from its dump slots fit no slot of the machine; "
        .. "left behind as surplus and not counted", where, lost, item.count, item.name))
      if overflow_losses then
        local item_key = Util.make_quality_key(item.name, item.quality or Util.QUALITY_NORMAL)
        overflow_losses.dump_items = overflow_losses.dump_items or {}
        overflow_losses.dump_items[item_key] = (overflow_losses.dump_items[item_key] or 0) + lost
        overflow_losses.items[item_key] = (overflow_losses.items[item_key] or 0) + lost
        overflow_losses.total = overflow_losses.total + lost
        if #overflow_losses.entities < 50 then
          table.insert(overflow_losses.entities, {
            name = entity.name,
            position = entity.position,
            item = item.name,
            quality = item.quality or Util.QUALITY_NORMAL,
            lost = lost,
            actual = placed,
            expected = item.count,
            slot = "assembling_machine_dump",
          })
        end
      end
    end
  end
end

function Deserializer.restore_inventories(entity, entity_data, overflow_losses, item_state)
  if not entity.valid or not entity_data.specific_data then
    return
  end
  
  local has_inventories = entity_data.specific_data.inventories ~= nil

  if not has_inventories then
    return
  end

  if has_inventories then
  local sorted_inventories = {}
  for _, inv_data in ipairs(entity_data.specific_data.inventories) do
    if inv_data.type == "crafter_modules" then
      table.insert(sorted_inventories, 1, inv_data)
    else
      table.insert(sorted_inventories, inv_data)
    end
  end
  local dump_data
  for _, inv_data in ipairs(sorted_inventories) do
    if inv_data.type == "assembling_machine_dump" and entity.type == "assembling-machine" then
      dump_data = inv_data
      goto continue
    end
    local inv_index = defines.inventory[inv_data.type]
    if not inv_index then
      log(string.format("[FactorioSurfaceExport] Warning: Unknown inventory type '%s' for entity %s", inv_data.type, entity.name))
      goto continue
    end
    
    local inventory = entity.get_inventory(inv_index)

    if inventory then
      inventory.clear()

      for _, item in ipairs(inv_data.items) do
        if item.export_string then
          local slot_index = nil
          if item.slot and item.slot <= #inventory and not inventory[item.slot].valid_for_read then
            slot_index = item.slot
          else
            for i = 1, #inventory do
              if not inventory[i].valid_for_read then
                slot_index = i
                break
              end
            end
          end

          if slot_index then
            local stack = inventory[slot_index]
            local placed_ok, placed_err = place_plain_stack(stack, item)
            if not placed_ok then
              log(string.format("[FactorioSurfaceExport] Warning: Skipped unknown item '%s' for %s (mod missing?): "
                .. "%s — its export_string is dropped with it, and the absent item fails the census",
                item.name, entity.name, tostring(placed_err)))
            else
              restore_placed_stack(stack, item, item_state)
            end
          else
            log(string.format("[Deserializer] No free slot in %s for '%s' — the item is dropped and the absent "
              .. "item fails the census", entity.name, tostring(item.name)))
          end
        else
          local stack_params = {
            name = item.name,
            count = item.count
          }
          if item.quality and item.quality ~= Util.QUALITY_NORMAL then
            stack_params.quality = item.quality
          end

          local ok, err
          if item.slot and item.slot <= #inventory then
            ok, err = pcall(function()
              -- A furnace can buffer more than one ordinary stack in its single input slot.
              -- set_stack clips the buffer to the item stack size before cargo validation.
              if entity.type == "furnace" and inv_index == defines.inventory.crafter_input and #inventory == 1 then
                inventory.insert(stack_params)
              else
                inventory[item.slot].set_stack(stack_params)
              end
            end)
            if entity.name == "beacon" then
              local slot = inventory[item.slot]
              log(string.format("[DiagBeacon] set_stack slot=%d item=%s q=%s ok=%s err=%s valid=%s count=%s",
                item.slot, item.name, tostring(item.quality), tostring(ok), tostring(err),
                tostring(slot.valid_for_read), tostring(slot.valid_for_read and slot.count or "n/a")))
            end
          else
            ok, err = pcall(function()
              return inventory.insert(stack_params)
            end)
          end

          if not ok then
            log(string.format("[FactorioSurfaceExport] Warning: Skipped unknown item '%s' for %s (mod missing?): %s",
              item.name, entity.name, tostring(err)))
          elseif item.slot and item.slot <= #inventory then
            local slot = inventory[item.slot]
            if slot.valid_for_read then
              restore_placed_stack(slot, item, item_state)
            end
            if not slot.valid_for_read or slot.count < item.count then
              local actual_count = slot.valid_for_read and slot.count or 0
              local lost = item.count - actual_count
              log(string.format("[FactorioSurfaceExport] Warning: set_stack partial for slot %d: %d/%d of %s into %s",
                item.slot, actual_count, item.count, item.name, entity.name))
              if overflow_losses and lost > 0 then
                local item_key = Util.make_quality_key(item.name, item.quality or Util.QUALITY_NORMAL)
                overflow_losses.items[item_key] = (overflow_losses.items[item_key] or 0) + lost
                overflow_losses.total = overflow_losses.total + lost
                if #overflow_losses.entities < 50 then
                  table.insert(overflow_losses.entities, {
                    name = entity.name,
                    position = entity.position,
                    item = item.name,
                    quality = item.quality or Util.QUALITY_NORMAL,
                    lost = lost,
                    actual = actual_count,
                    expected = item.count,
                  })
                end
              end
            end
          else
            local inserted = err
            if type(inserted) == "number" and inserted < item.count then
              log(string.format("[FactorioSurfaceExport] Warning: Only inserted %d/%d of %s into %s",
                inserted, item.count, item.name, entity.name))
            end

            if inserted > 0 then
              local inserted_stack = inventory.find_item_stack(item.name)
              restore_placed_stack(inserted_stack, item, item_state)
            end
          end
        end
      end
      -- Slots behind the limit may be filled, so it comes last.
      if inv_data.bar then
        safe_call(string.format("inventory limit of %s", entity.name), function() inventory.set_bar(inv_data.bar) end)
      end
    end
    ::continue::
  end
  if dump_data then
    restore_dump_items(entity, entity_data, dump_data, overflow_losses, item_state)
  end
  end


end

function Deserializer.restore_equipment_grid(grid, grid_data, item_state)
  if not grid or not grid.valid then
    return
  end

  grid.clear()

  local equipment_list = grid_data.equipment or grid_data
  
  for _, equip_data in ipairs(equipment_list) do
    local equipment = grid.put({
      name = equip_data.ghost_name or equip_data.name,
      position = equip_data.position,
      quality = equip_data.quality,
      ghost = equip_data.ghost_name ~= nil
    })
    if equipment and equip_data.to_be_removed then grid.order_removal(equipment) end

    if equipment then
      -- Only mods and scripts set these. The energy below has to fit the buffer.
      for field, value in pairs(equip_data.power or {}) do
        safe_call(string.format("equipment %s for %s", field, tostring(equip_data.name)), function() equipment[field] = value end)
      end

      if equip_data.energy then
        safe_call(string.format("equipment energy for %s", tostring(equip_data.name)),
          function() equipment.energy = equip_data.energy end)
      end

      if equip_data.shield then
        safe_call(string.format("equipment shield for %s", tostring(equip_data.name)),
          function() equipment.shield = equip_data.shield end)
      end
      
      if equip_data.burner and equipment.burner then
        local burner = equipment.burner

        local eq_burning = equip_data.burner.currently_burning
        if eq_burning then
          local fuel_name = type(eq_burning) == "table" and eq_burning.name or eq_burning
          local fuel_quality = (type(eq_burning) == "table" and eq_burning.quality) or Util.QUALITY_NORMAL
          if fuel_name and prototypes.item[fuel_name] then
            safe_call(string.format("equipment burner currently_burning for %s", tostring(equip_data.name)),
              function() burner.currently_burning = { name = fuel_name, quality = fuel_quality } end)
          elseif fuel_name then
            log(string.format("[Deserializer] Skipped equipment burner currently_burning '%s' for %s (unknown item, mod missing?)",
              tostring(fuel_name), tostring(equip_data.name)))
          end
        end

        if equip_data.burner.remaining_burning_fuel then
          safe_call(string.format("equipment burner remaining_burning_fuel for %s", tostring(equip_data.name)),
            function() burner.remaining_burning_fuel = equip_data.burner.remaining_burning_fuel end)
        end
        
        if equip_data.burner.inventory and burner.inventory and burner.inventory.valid then
          Deserializer.restore_nested_inventory(burner.inventory, equip_data.burner.inventory, item_state)
        end

        if equip_data.burner.burnt_result_inventory and burner.burnt_result_inventory and burner.burnt_result_inventory.valid then
          Deserializer.restore_nested_inventory(burner.burnt_result_inventory, equip_data.burner.burnt_result_inventory, item_state)
        end
      end
    end
  end
  if grid_data.inhibit_movement_bonus ~= nil then grid.inhibit_movement_bonus = grid_data.inhibit_movement_bonus end
end

function Deserializer.restore_nested_inventory(inventory, items_data, item_state)
  if not inventory or not inventory.valid or not items_data then
    return
  end

  inventory.clear()

  -- Each item gets its own slot, so two of the same kind keep their own contents.
  for _, item in ipairs(items_data) do
    local stack = inventory.find_empty_stack()
    local placed_ok, placed_err = false, "no free slot"
    if stack then placed_ok, placed_err = place_plain_stack(stack, item) end
    if not placed_ok then
      log(string.format("[Deserializer] Failed to place nested item '%s' x%d: %s",
        tostring(item.name), item.count or 0, tostring(placed_err)))
    elseif item.export_string then
      restore_export_string_stack(stack, item, item_state)
    else
      restore_item_properties(stack, item, item_state)
    end
  end
end

function Deserializer.create_ground_item(surface, item_data)
  local stack = { name = item_data.name, count = item_data.count, quality = item_data.quality }
  local function create(position, attempt)
    local ok, entity = pcall(function()
      return surface.create_entity({ name = "item-on-ground", position = position, stack = stack })
    end)
    if ok then return entity and entity.valid and entity or nil end
    log(string.format("[Deserializer] create_ground_item '%s' x%s errored on %s: %s",
      tostring(item_data.name), tostring(item_data.count), attempt, tostring(entity)))
  end
  local entity = create(item_data.position, "first attempt")
  if not entity then
    local pos = surface.find_non_colliding_position("item-on-ground", item_data.position, 8, 0.25)
    entity = pos and create(pos, "retry")
  end
  if not entity then return nil end

  local complete, err = restore_placed_stack(entity.stack, item_data)
  if complete then return entity end
  -- The caller counts it as lost, which refuses the transfer.
  log(string.format("[Deserializer] ground item '%s' could not be fully restored: %s",
    tostring(item_data.name), tostring(err)))
  entity.destroy()
  return nil
end

function Deserializer.place_tiles(surface, tiles)
  if not surface or not surface.valid or not tiles then
    return 0, 0
  end

  local foundation_tiles = {}
  local other_tiles = {}
  
  for _, tile_data in ipairs(tiles) do
    if tile_data.name == "space-platform-foundation" then
      table.insert(foundation_tiles, {
        name = tile_data.name,
        position = tile_data.position
      })
    else
      table.insert(other_tiles, {
        name = tile_data.name,
        position = tile_data.position
      })
    end
  end

  local placed_count = 0
  local failed_count = 0

  if #foundation_tiles > 0 then
    local ok, err = pcall(function()
      surface.set_tiles(foundation_tiles, true, false, true, false)
    end)
    if ok then
      placed_count = placed_count + #foundation_tiles
    else
      log(string.format("[FactorioSurfaceExport] Foundation tile placement failed: %s", tostring(err)))
      failed_count = failed_count + #foundation_tiles
    end
  end

  if #other_tiles > 0 then
    local ok, err = pcall(function()
      surface.set_tiles(other_tiles, true, false, true, false)
    end)
    if ok then
      placed_count = placed_count + #other_tiles
    else
      log(string.format("[FactorioSurfaceExport] Other tile placement failed: %s", tostring(err)))
      failed_count = failed_count + #other_tiles
    end
  end

  return placed_count, failed_count
end

local CONTROL_BEHAVIOR_OWN_RESTORE = {
  constant_sections = true,
  empty_slots_signal_cleared = true,
  cleared_signals = true,
  speaker_parameters = true,
}

local CONTROL_BEHAVIOR_DEFERRED = {
  circuit_set_recipe = true,
}

function Deserializer.restore_deferred_control_behavior(entity, entity_data)
  local cb_data = entity_data.control_behavior
  if not entity.valid or not cb_data then
    return 0
  end
  local written = 0
  for name in pairs(CONTROL_BEHAVIOR_DEFERRED) do
    local value = cb_data[name]
    if value ~= nil then
      local ok, err = pcall(function() entity.get_or_create_control_behavior()[name] = value end)
      if ok then
        written = written + 1
      else
        log(string.format("[Deserializer Error] cb.%s for %s: %s", name, entity.name, tostring(err)))
      end
    end
  end
  return written
end

-- Everything in a force that uses a named list shares it. If the destination already has the
-- name, the section only joins that list, as a blueprint paste does. `groups` keeps apart, for each
-- force, the names the destination had and the names this import brought.
local function add_section(owner, force, name, groups)
  local theirs = false
  if name ~= nil and name ~= "" then
    local lists = groups[force.name] or { joined = {}, created = {} }
    groups[force.name] = lists
    theirs = true
    if not lists.joined[name] and not lists.created[name] then
      theirs = force.get_logistic_group(name) ~= nil
      lists[theirs and "joined" or "created"][name] = true
    end
  end
  return assert(owner.add_section(name), "no section was added"), not theirs
end

function Deserializer.restore_control_behavior(entity, entity_data, groups)
  if not entity.valid or not entity_data.control_behavior then
    return
  end

  local cb = entity.get_or_create_control_behavior()
  if not cb then
    return
  end

  local cb_data = entity_data.control_behavior

  local function safe_set(prop, value)
    if value ~= nil then
      local ok, err = pcall(function() cb[prop] = value end)
      if not ok then
        log(string.format("[Deserializer Error] cb.%s for %s: %s", prop, entity.name, tostring(err)))
      end
    end
  end

  local names = {}
  for name in pairs(cb_data) do
    if type(name) == "string" and not CONTROL_BEHAVIOR_OWN_RESTORE[name] and not CONTROL_BEHAVIOR_DEFERRED[name] then
      names[#names + 1] = name
    end
  end
  table.sort(names)
  for _, name in ipairs(names) do
    safe_set(name, cb_data[name])
  end

  if cb_data.empty_slots_signal_cleared then
    local ok, err = pcall(function() cb.empty_slots_signal = nil end)
    if not ok then
      log(string.format("[Deserializer Error] clearing cb.empty_slots_signal for %s: %s", entity.name, tostring(err)))
    end
  end
  for _, name in ipairs(cb_data.cleared_signals or {}) do
    local ok, err = pcall(function() cb[name] = nil end)
    if not ok then
      log(string.format("[Deserializer Error] clearing cb.%s for %s: %s", tostring(name), entity.name, tostring(err)))
    end
  end

  if cb_data.constant_sections then
    local clear_ok, clear_err = pcall(function()
      while #cb.sections > 0 do
        cb.remove_section(1)
      end
    end)
    if not clear_ok then
      log(string.format("[Deserializer Error] clear combinator sections for %s: %s", entity.name, tostring(clear_err)))
    end
    
    for sec_idx, section_data in ipairs(cb_data.constant_sections) do
      local success, section, writable = pcall(add_section, cb, entity.force, section_data.group, groups)
      
      if not success then
        log(string.format("[Deserializer Error] add_section %d for %s: %s", sec_idx, entity.name, tostring(section)))
      elseif section then
        local state_ok, state_err = pcall(function()
          if section_data.active ~= nil then section.active = section_data.active end
          if section_data.multiplier ~= nil then section.multiplier = section_data.multiplier end
        end)
        if not state_ok then
          log(string.format("[Deserializer Error] section state %d for %s: %s", sec_idx, entity.name, tostring(state_err)))
        end
        for _, filter in ipairs(writable and section_data.filters or {}) do
          local slot_ok, slot_err = pcall(function()
            section.set_slot(filter.index, {
              value = filter.value,
              min = filter.min,
              max = filter.max,
              import_from = filter.import_from,
              minimum_delivery_count = filter.minimum_delivery_count,
              request_from = filter.request_from,
              quality = filter.quality
            })
          end)
          if not slot_ok then
            log(string.format("[Deserializer Error] set_slot %d for %s: %s", filter.index, entity.name, tostring(slot_err)))
          end
        end
      end
    end
  end

  -- Compatibility with earlier files. Current speaker settings live in specific_data.
  safe_set("parameters", cb_data.speaker_parameters)
  
  if entity_data.specific_data then
    local turret_data = entity_data.specific_data
    safe_set("set_ignore_unlisted_targets", turret_data.set_ignore_unlisted_targets)
    safe_set("ignore_unlisted_targets_condition", turret_data.ignore_unlisted_targets_condition)
    safe_set("set_priority_list", turret_data.set_priority_list)
    safe_set("read_ammo", turret_data.read_ammo)
  end
end

function Deserializer.restore_logistic_sections(entity, entity_data, groups)
  if not entity.valid or entity_data.logistic_sections == nil then
    return
  end
  if type(entity_data.logistic_sections) ~= "table" then
    log(string.format("[Deserializer Error] logistic_sections on %s is a %s, not a table — field skipped",
      entity.name, type(entity_data.logistic_sections)))
    return
  end

  for _, point_data in ipairs(entity_data.logistic_sections) do
    if type(point_data) ~= "table" or type(point_data.sections) ~= "table" then
      log(string.format("[Deserializer Error] malformed logistic_sections point record on %s (%s) — point skipped",
        entity.name, type(point_data)))
    else
      local pt_ok, point = pcall(function() return entity.get_logistic_point(point_data.point_index) end)
      if not pt_ok or not point then
        log(string.format("[Deserializer Error] logistic point %s missing on %s: %s",
          tostring(point_data.point_index), entity.name, tostring(pt_ok and "nil point" or point)))
      else
        if point_data.trash_not_requested then point.trash_not_requested = true end
        local rm_ok, rm_err = pcall(function()
          for i = point.sections_count, 1, -1 do
            local section = point.sections[i]
            if section and section.is_manual then
              point.remove_section(i)
            end
          end
        end)
        if not rm_ok then
          log(string.format("[Deserializer Error] clearing manual sections on %s: %s", entity.name, tostring(rm_err)))
        end
        local remaining = 0
        local count_ok, count_err = pcall(function()
          for _, section in pairs(point.sections or {}) do
            if section.is_manual then remaining = remaining + 1 end
          end
        end)
        if not count_ok or remaining > 0 then
          log(string.format(
            "[Deserializer Error] %s manual section(s) still present on %s point %s after clear (%s) — payload sections NOT applied to this point (a partial replace would duplicate requests)",
            tostring(remaining), entity.name, tostring(point_data.point_index),
            count_ok and "remove refused/failed" or tostring(count_err)))
        else
          for _, sec_data in ipairs(point_data.sections) do
            if type(sec_data) ~= "table" then
              log(string.format("[Deserializer Error] malformed section record on %s (%s) — section skipped",
                entity.name, type(sec_data)))
            else
              local add_ok, section, writable = pcall(add_section, point, entity.force, sec_data.group, groups)
              if not add_ok then
                log(string.format("[Deserializer Error] add_section(%s) failed on %s: %s",
                  tostring(sec_data.group), entity.name, tostring(section)))
              else
                if writable and type(sec_data.filters) == "table" then
                  for _, f in ipairs(sec_data.filters) do
                    if type(f) ~= "table" or type(f.value) ~= "table" then
                      log(string.format("[Deserializer Error] malformed section filter on %s — filter skipped", entity.name))
                    else
                      local slot = { value = f.value, min = f.min, max = f.max, import_from = f.import_from,
                        request_from = f.request_from, minimum_delivery_count = f.minimum_delivery_count }
                      local slot_ok, slot_err = pcall(function() section.set_slot(f.index, slot) end)
                      if not slot_ok and f.import_from then
                        log(string.format("[Deserializer] set_slot with import_from='%s' failed on %s (%s) — retrying without import_from",
                          tostring(f.import_from), entity.name, tostring(slot_err)))
                        slot.import_from = nil
                        slot_ok, slot_err = pcall(function() section.set_slot(f.index, slot) end)
                      end
                      if not slot_ok then
                        log(string.format("[Deserializer Error] set_slot(%s) for %s on %s: %s",
                          tostring(f.index), tostring(f.value and f.value.name), entity.name, tostring(slot_err)))
                      end
                    end
                  end
                end
                local prop_ok, prop_err = pcall(function()
                  section.multiplier = sec_data.multiplier or 1
                  section.active = sec_data.active ~= false
                end)
                if not prop_ok then
                  log(string.format("[Deserializer Error] section multiplier/active on %s: %s", entity.name, tostring(prop_err)))
                end
              end
            end
          end
        end
      end
    end
  end
end

local function restore_slot_filters(entity, entity_data)
  if not entity_data.entity_filters then
    return
  end

  if entity.type == "inserter" then
    local has_use_filters = entity_data.specific_data and entity_data.specific_data.use_filters
    
    if (has_use_filters or #entity_data.entity_filters > 0) and entity.inserter_filter_mode ~= nil then
      local filter_mode = entity_data.specific_data and entity_data.specific_data.filter_mode or "whitelist"
      local mode_success, mode_err = pcall(function()
        entity.inserter_filter_mode = filter_mode
      end)
      if not mode_success then
        log(string.format("[Deserializer] Failed to set inserter filter_mode: %s", tostring(mode_err)))
        return
      end
    end
  end

  local collector = entity.type == "asteroid-collector"
  if collector or entity.type == "inserter" or entity.type == "loader" or entity.type == "loader-1x1" then
    for _, filter in ipairs(entity_data.entity_filters) do
      local success, err = pcall(function()
        entity.set_filter(filter.index, collector and filter.name or {
          name = filter.name,
          quality = filter.quality,
          comparator = filter.comparator
        })
      end)
      if not success then
        log(string.format("[Deserializer] Failed to set filter %d on %s: %s", filter.index, entity.name, tostring(err)))
      end
    end
  end

  if entity.type == "cargo-wagon" then
    local inventory = entity.get_inventory(defines.inventory.cargo_wagon)
    if inventory and inventory.valid then
      for _, filter in ipairs(entity_data.entity_filters) do
        local filt_ok, filt_err = pcall(function()
          inventory.set_filter(filter.index, {
            name = filter.name,
            quality = filter.quality or Util.QUALITY_NORMAL
          })
        end)
        if not filt_ok then
          log(string.format("[Deserializer Error] cargo wagon filter %d for %s: %s", filter.index, entity.name, tostring(filt_err)))
        end
      end
    end
  end

end

function Deserializer.restore_entity_filters(entity, entity_data)
  if not entity.valid then
    return
  end
  restore_slot_filters(entity, entity_data)

  if entity_data.infinity_filters then
    local inf_ok, inf_err = pcall(function()
      entity.infinity_container_filters = entity_data.infinity_filters
    end)
    if not inf_ok then
      log(string.format("[Deserializer Error] infinity_container_filters for %s: %s", entity.name, tostring(inf_err)))
    end
  end
  if entity_data.infinity_pipe_filter then
    local pf_ok, pf_err = pcall(function()
      entity.set_infinity_pipe_filter(entity_data.infinity_pipe_filter)
    end)
    if not pf_ok then
      log(string.format("[Deserializer Error] set_infinity_pipe_filter for %s: %s", entity.name, tostring(pf_err)))
    end
  end
  if entity_data.infinity_remove_unfiltered ~= nil then
    local ru_ok, ru_err = pcall(function()
      entity.remove_unfiltered_items = entity_data.infinity_remove_unfiltered
    end)
    if not ru_ok then
      log(string.format("[Deserializer Error] remove_unfiltered_items for %s: %s", entity.name, tostring(ru_err)))
    end
  end
end

Deserializer.restore_circuit_connections = ConnectionRestoration.restore_circuit_connections

function Deserializer.restore_proxy_targets(entity, entity_data, entity_map)
  if not entity.valid or entity.type ~= "proxy-container" then
    return 0
  end

  local data = entity_data.specific_data
  if not data or data.proxy_target_id == nil or data.proxy_target_inventory == nil then
    return 0
  end

  local target = entity_map[data.proxy_target_id]
  if not (target and target.valid) then
    log(string.format("[Deserializer] proxy-container at (%.1f, %.1f): target %s absent from entity_map — link dropped",
      entity.position.x, entity.position.y, tostring(data.proxy_target_id)))
    return 0
  end

  local linked = safe_call(string.format("proxy target for %s", entity.name), function()
    entity.proxy_target_entity = target
    entity.proxy_target_inventory = data.proxy_target_inventory
  end)

  return linked and 1 or 0
end

function Deserializer.restore_linked_belts(entity, entity_data, entity_map)
  if not entity.valid or entity.type ~= "linked-belt" then
    return 0, 0
  end
  local data = entity_data.specific_data
  if not data or data.linked_partner_id == nil then
    return 0, 0
  end
  local partner = entity_map[data.linked_partner_id]
  if not (partner and partner.valid and partner.type == "linked-belt") then
    log(string.format("[Deserializer] linked-belt at (%.1f, %.1f): partner %s absent from entity_map — link dropped; the mod that owns the link must re-establish it",
      entity.position.x, entity.position.y, tostring(data.linked_partner_id)))
    return 0, 1
  end
  if Util.safe_get(entity, "linked_belt_neighbour") == partner then
    return 0, 0
  end
  local linked = safe_call(string.format("linked-belt connection for %s", entity.name), function()
    entity.connect_linked_belts(partner)
  end)
  if linked then return 1, 0 end
  return 0, 1
end

Deserializer.prune_pole_copper = ConnectionRestoration.prune_pole_copper

function Deserializer.place_stack(stack, item, item_state)
  if not stack or stack.valid_for_read then return false, "the slot is occupied" end
  local placed_ok, placed_err = place_plain_stack(stack, item)
  if not placed_ok then return false, placed_err end
  if not (stack.valid_for_read and stack.name == item.name and stack.count == item.count) then
    if stack.valid_for_read then stack.clear() end
    return false, "the slot did not take the whole stack"
  end
  local restored, restore_err = restore_placed_stack(stack, item, item_state)
  if restored then return true end
  stack.clear()
  if stack.valid_for_read then
    log(string.format("[Deserializer] '%s' could not be fully restored and its stack could not be removed; keeping it: %s",
      tostring(item.name), tostring(restore_err)))
    return true
  end
  return false, "properties could not be restored: " .. tostring(restore_err), true
end

return Deserializer

