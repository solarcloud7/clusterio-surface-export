local Util = require("modules/surface_export/utils/util")

local DeserializerBehaviors = {}

local function safe_call(context, func)
  local ok, err = pcall(func)
  if not ok then
    log(string.format("[Deserializer Error] %s: %s", context, tostring(err)))
  end
  return ok
end

function DeserializerBehaviors.place_tiles(surface, tiles)
  local ok, err = pcall(function() surface.set_tiles(tiles, true, false, true, false) end)
  if ok then return #tiles, 0 end
  log("[FactorioSurfaceExport] Tile placement failed: " .. tostring(err))
  return 0, #tiles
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

function DeserializerBehaviors.restore_deferred_control_behavior(entity, entity_data)
  local cb_data = entity_data.control_behavior
  if not entity.valid or not cb_data then
    return 0
  end
  local written = 0
  for name in pairs(CONTROL_BEHAVIOR_DEFERRED) do
    local value = cb_data[name]
    if value ~= nil then
      local ok = safe_call(string.format("cb.%s for %s", name, entity.name),
        function() entity.get_or_create_control_behavior()[name] = value end)
      if ok then written = written + 1 end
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

local function restore_slot(section, saved, owner)
  if type(saved) ~= "table" or type(saved.value) ~= "table" then
    log(string.format("[Deserializer Error] malformed section filter on %s — filter skipped", owner))
    return
  end
  local slot = { value = saved.value, min = saved.min, max = saved.max, import_from = saved.import_from,
    request_from = saved.request_from, minimum_delivery_count = saved.minimum_delivery_count, quality = saved.quality }
  local ok, err = pcall(function() section.set_slot(saved.index, slot) end)
  if not ok and slot.import_from then
    log(string.format("[Deserializer] set_slot with import_from='%s' failed on %s (%s) — retrying without import_from",
      tostring(slot.import_from), owner, tostring(err)))
    slot.import_from = nil
    ok, err = pcall(function() section.set_slot(saved.index, slot) end)
  end
  if not ok then
    log(string.format("[Deserializer Error] set_slot(%s) for %s on %s: %s",
      tostring(saved.index), tostring(saved.value.name), owner, tostring(err)))
  end
end

-- target is a request point or the circuit control of a constant combinator.
local function restore_sections(target, saved, entity, groups)
  local cleared, clear_err = pcall(function()
    for i = #target.sections, 1, -1 do
      if target.sections[i].is_manual then target.remove_section(i) end
    end
    for _, section in pairs(target.sections) do assert(not section.is_manual, "the game kept a section") end
  end)
  if not cleared then
    log(string.format("[Deserializer Error] sections of %s could not be cleared (%s) — saved sections NOT applied (a partial replace would duplicate requests)",
      entity.name, tostring(clear_err)))
    return
  end

  for _, record in ipairs(saved) do
    local added, section, writable = pcall(function()
      assert(type(record) == "table", "malformed section record")
      return add_section(target, entity.force, record.group, groups)
    end)
    if not added then
      log(string.format("[Deserializer Error] a section was not restored on %s: %s", entity.name, tostring(section)))
    else
      for _, filter in ipairs(writable and type(record.filters) == "table" and record.filters or {}) do
        restore_slot(section, filter, entity.name)
      end
      safe_call("section multiplier/active on " .. entity.name, function()
        section.multiplier = record.multiplier or 1
        section.active = record.active ~= false
      end)
    end
  end
end

function DeserializerBehaviors.restore_control_behavior(entity, entity_data, groups)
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
      safe_call(string.format("cb.%s for %s", prop, entity.name), function() cb[prop] = value end)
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
    safe_call("clearing cb.empty_slots_signal for " .. entity.name, function() cb.empty_slots_signal = nil end)
  end
  for _, name in ipairs(cb_data.cleared_signals or {}) do
    safe_call(string.format("clearing cb.%s for %s", tostring(name), entity.name), function() cb[name] = nil end)
  end

  if cb_data.constant_sections then restore_sections(cb, cb_data.constant_sections, entity, groups) end

  -- Compatibility with earlier files. Current speaker settings live in specific_data.
  safe_set("parameters", cb_data.speaker_parameters)

  -- Earlier files carry these settings of a turret here too.
  if entity_data.specific_data then
    local turret_data = entity_data.specific_data
    safe_set("set_ignore_unlisted_targets", turret_data.set_ignore_unlisted_targets)
    safe_set("ignore_unlisted_targets_condition", turret_data.ignore_unlisted_targets_condition)
    safe_set("set_priority_list", turret_data.set_priority_list)
    safe_set("read_ammo", turret_data.read_ammo)
  end
end

function DeserializerBehaviors.restore_logistic_sections(entity, entity_data, groups)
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
        restore_sections(point, point_data.sections, entity, groups)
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
        safe_call(string.format("cargo wagon filter %s for %s", tostring(filter.index), entity.name), function()
          inventory.set_filter(filter.index, {
            name = filter.name,
            quality = filter.quality or Util.QUALITY_NORMAL
          })
        end)
      end
    end
  end

end

function DeserializerBehaviors.restore_entity_filters(entity, entity_data)
  if not entity.valid then
    return
  end
  restore_slot_filters(entity, entity_data)

  if entity_data.infinity_filters then
    safe_call("infinity_container_filters for " .. entity.name,
      function() entity.infinity_container_filters = entity_data.infinity_filters end)
  end
  if entity_data.infinity_pipe_filter then
    safe_call("set_infinity_pipe_filter for " .. entity.name,
      function() entity.set_infinity_pipe_filter(entity_data.infinity_pipe_filter) end)
  end
  if entity_data.infinity_remove_unfiltered ~= nil then
    safe_call("remove_unfiltered_items for " .. entity.name,
      function() entity.remove_unfiltered_items = entity_data.infinity_remove_unfiltered end)
  end
end

function DeserializerBehaviors.restore_proxy_targets(entity, entity_data, entity_map)
  if not entity.valid or entity.type ~= "proxy-container" then
    return 0
  end

  local data = entity_data.specific_data
  if not data or data.proxy_target_inventory == nil then
    return 0
  end

  local target = data.proxy_target_id ~= nil and entity_map[data.proxy_target_id] or nil
  if data.proxy_target_id ~= nil and not (target and target.valid) then
    target = nil
    log(string.format("[Deserializer] proxy-container at (%.1f, %.1f): target %s absent from entity_map — link dropped",
      entity.position.x, entity.position.y, tostring(data.proxy_target_id)))
  end

  local restored = safe_call(string.format("proxy target for %s", entity.name), function()
    if target then entity.proxy_target_entity = target end
    entity.proxy_target_inventory = data.proxy_target_inventory
  end)

  return restored and target and 1 or 0
end

function DeserializerBehaviors.restore_linked_belts(entity, entity_data, entity_map)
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

return DeserializerBehaviors
