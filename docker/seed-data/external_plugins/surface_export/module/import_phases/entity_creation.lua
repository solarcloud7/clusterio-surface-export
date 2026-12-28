local Deserializer = require("modules/surface_export/core/deserializer")
local Verification = require("modules/surface_export/validators/verification")
local MachineText = require("modules/surface_export/utils/machine-text")
local EntityScanner = require("modules/surface_export/export_scanners/entity-scanner")
local EntityCreation = {}

local ORIENTED_BELT_TYPES = { ["transport-belt"] = true, ["underground-belt"] = true, ["splitter"] = true, ["lane-splitter"] = true }
local MAX_ORIENTATION_SAMPLES = 5
local ROLLING_STOCK = { ["locomotive"] = true, ["cargo-wagon"] = true, ["fluid-wagon"] = true, ["infinity-cargo-wagon"] = true, ["artillery-wagon"] = true }

-- Creatures do not travel, but files of 0.13.0-beta.8 and older can hold some, and readings of them.
function EntityCreation.placement_order(records, readings)
  -- A machine placed on a ghost deletes the ghost.
  local ordered, ghosts, creatures = {}, {}, {}
  for _, record in ipairs(records or {}) do
    local list = EntityScanner.is_creature(record) and creatures or record.type == "entity-ghost" and ghosts or ordered
    list[#list + 1] = record
    if list == creatures and type(readings) == "table" then readings["entity_" .. tostring(record.entity_id)] = nil end
  end
  for _, record in ipairs(ghosts) do ordered[#ordered + 1] = record end
  if #creatures > 0 then log(string.format("[Import] %d creatures in the file are left out, such as %s", #creatures, MachineText.name(creatures[1]))) end
  return ordered
end

function EntityCreation.check_belt_orientation(job, entity, entity_data)
  if not ORIENTED_BELT_TYPES[entity.type] then return end
  local check = job.belt_orientation
  if not check then
    check = { checked = 0, mismatched = 0, samples = {} }
    job.belt_orientation = check
  end
  check.checked = check.checked + 1
  local recorded_direction = entity_data.direction or defines.direction.north
  local recorded_type = entity.type == "underground-belt" and entity_data.specific_data
    and entity_data.specific_data.belt_to_ground_type or nil
  local arrived_type = recorded_type and entity.belt_to_ground_type or nil
  if entity.direction == recorded_direction and arrived_type == recorded_type then return end
  check.mismatched = check.mismatched + 1
  if #check.samples < MAX_ORIENTATION_SAMPLES then
    check.samples[#check.samples + 1] = {
      name = entity.name,
      position = { x = entity.position.x, y = entity.position.y },
      recorded_direction = recorded_direction,
      arrived_direction = entity.direction,
      recorded_type = recorded_type,
      arrived_type = arrived_type,
    }
  end
  log(string.format("[Entity Creation] BELT ORIENTATION: %s at (%.1f,%.1f) recorded direction %s %s, arrived direction %s %s",
    entity.name, entity.position.x, entity.position.y, tostring(recorded_direction), tostring(recorded_type or ""),
    tostring(entity.direction), tostring(arrived_type or "")))
end

-- Asked when it has just been placed, because robots and vehicles move on. In 41,184 trials with 858 kinds the game
-- never put a machine or an item anywhere else than where the original stood. Only a train is set on the nearest place
-- the rail offers, up to 14/256 of a tile off in 600 trials. The game's own clone moves one as well.
function EntityCreation.check_place(job, entity, record)
  local at, wanted = entity.position, record.position
  local function off(axis)
    -- Files of 0.13.0-beta.8 and older hold two decimals. Exact places are steps of 1/256.
    local allowed = ROLLING_STOCK[entity.type] and 0.25 or wanted[axis] * 256 % 1 == 0 and 0 or 0.01
    return math.abs(at[axis] - wanted[axis]) > allowed
  end
  if not (off("x") or off("y")) then return end
  job.misplaced = job.misplaced or {}
  table.insert(job.misplaced, string.format("%s stands at %.8g, %.8g on the copy instead of %.8g, %.8g", MachineText.name(record), at.x, at.y, wanted.x, wanted.y))
  log("[Entity Creation] " .. job.misplaced[#job.misplaced])
end

function EntityCreation.apply_place_verdict(job, success, result)
  local misplaced = job.misplaced
  if not misplaced then return success end
  result.success = false
  result.failedStage = result.failedStage or "entities"
  result.mismatchDetails = (result.mismatchDetails and (result.mismatchDetails .. "; ") or "") .. misplaced[1]
    .. (#misplaced > 1 and string.format(", and %d more", #misplaced - 1) or "")
  return false
end

function EntityCreation.apply_belt_orientation_verdict(job, success, result)
  local check = job.belt_orientation
  result.beltOrientationChecked = check and check.checked or 0
  result.beltOrientationMismatched = check and check.mismatched or 0
  if not check or check.mismatched == 0 then return success end
  local parts = {}
  for _, s in ipairs(check.samples) do
    parts[#parts + 1] = string.format("%s at (%.1f, %.1f): recorded direction %d%s, arrived direction %d%s",
      s.name, s.position.x, s.position.y, s.recorded_direction, s.recorded_type and (" " .. s.recorded_type) or "",
      s.arrived_direction, s.arrived_type and (" " .. s.arrived_type) or "")
  end
  if check.mismatched > #parts then parts[#parts + 1] = string.format("%d more", check.mismatched - #parts) end
  result.success = false
  result.failedStage = result.failedStage or "belts"
  result.mismatchDetails = (result.mismatchDetails and (result.mismatchDetails .. "; ") or "")
    .. string.format("Belt orientation mismatches: %d belt(s) arrived facing another way than recorded: %s",
      check.mismatched, table.concat(parts, "; "))
  log("[Import] Verdict REFUSED on belt orientation: " .. tostring(check.mismatched))
  return false
end

-- These wait until every inventory is filled. The game drops an order to swap out a module that is not in
-- the machine yet, and a hub with room takes up marked floor at once.
EntityCreation.CREATED_LAST = { ["item-request-proxy"] = true, ["deconstructible-tile-proxy"] = true }

local function fluid_name(job, segment_id)
  for _, segment in ipairs(job.platform_data.fluid_segments or {}) do
    if segment.id == segment_id then return segment.fluid end
  end
end

local function add_losses(job, entity_data)
  local losses = job.failed_entity_losses
    or { entity_count = 0, total_items = 0, total_fluids = 0.0, items = {}, fluids = {}, entities = {} }
  job.failed_entity_losses = losses
  local items, fluids = 0, 0.0
  for key, count in pairs(Verification.count_all_items({ entity_data })) do
    losses.items[key] = (losses.items[key] or 0) + count
    items = items + count
  end
  for _, box in ipairs(entity_data.specific_data and entity_data.specific_data.fluidboxes or {}) do
    local amount = box.local_amount or 0
    if amount > 0 then
      local name = fluid_name(job, box.segment_ref) or "unknown"
      losses.fluids[name] = (losses.fluids[name] or 0.0) + amount
      fluids = fluids + amount
    end
  end
  losses.entity_count = losses.entity_count + 1
  job.first_loss = job.first_loss or MachineText.name(entity_data)
  losses.total_items = losses.total_items + items
  losses.total_fluids = losses.total_fluids + fluids
  return losses, items, fluids
end

function EntityCreation.process_batch(job, get_batch_size, should_show_progress)
    local batch_size = get_batch_size()
    local start_index = job.current_index + 1
    local end_index = math.min(start_index + batch_size - 1, job.total_entities)
    
    local batch_created = 0
    local batch_failed = 0
    local batch_skipped = 0
    
    for i = start_index, end_index do
      local entity_data = job.entities_to_create[i]
      if entity_data then
        if entity_data._beacon_placed then
          batch_created = batch_created + 1
        elseif EntityCreation.CREATED_LAST[entity_data.type] then
          -- ImportCompletion creates these.
        elseif entity_data.type == "item-on-ground" then
          local created = Deserializer.create_ground_item(job.target_surface, entity_data)
          if created and created.valid then
            batch_created = batch_created + 1
            EntityCreation.check_place(job, created, entity_data)
            if entity_data.removal then
              job.marked_items = job.marked_items or {}
              table.insert(job.marked_items, created)
            end
          else
            batch_failed = batch_failed + 1
            add_losses(job, entity_data)
            log(string.format("[Entity Creation] FAILED to place ground item '%s' x%d at (%.1f,%.1f) -- tallied as loss",
              entity_data.name, entity_data.count, entity_data.position.x, entity_data.position.y))
          end
        else
          local entity = Deserializer.create_entity(job.target_surface, entity_data)
          if entity and entity.valid then
            batch_created = batch_created + 1
            EntityCreation.check_belt_orientation(job, entity, entity_data)
            EntityCreation.check_place(job, entity, entity_data)
            if entity_data.entity_id then
              job.entity_map[entity_data.entity_id] = entity
            end
            
            if entity.type ~= "radar" then
              local ok, err = pcall(function()
                if entity.active then
                  entity.disabled_by_script = true
                end
              end)
              if not ok then
                log(string.format("[Import] Failed to deactivate entity %s: %s", entity.name, tostring(err)))
              end
            end
            
            Deserializer.restore_entity_state(entity, entity_data)
          else
            if entity_data.name == "space-platform-hub" then
              batch_skipped = batch_skipped + 1
            else
              batch_failed = batch_failed + 1
              local losses, entity_items, entity_fluids = add_losses(job, entity_data)
              if #losses.entities < 50 then
                table.insert(losses.entities, {
                  name = entity_data.name or "?",
                  type = entity_data.type or "?",
                  position = entity_data.position,
                  items = entity_items,
                  fluids = entity_fluids,
                })
              end

              log(string.format("[Entity Creation] FAILED to create '%s' (type=%s) at (%.1f,%.1f) — lost %d items, %.1f fluids — index %d/%d",
                entity_data.name or "?", entity_data.type or "?",
                entity_data.position and (entity_data.position.x or entity_data.position[1]) or 0,
                entity_data.position and (entity_data.position.y or entity_data.position[2]) or 0,
                entity_items, entity_fluids, i, job.total_entities))
            end
          end
        end
      else
        batch_skipped = batch_skipped + 1
        log(string.format("[Entity Creation] HOLE in entities_to_create at index %d/%d (job=%s) — "
          .. "a payload element is missing, not skipped by design", i, job.total_entities, job.job_id))
      end
    end
    
    job.current_index = end_index

    job.metrics = job.metrics or {}
    job.metrics.entities_created = (job.metrics.entities_created or 0) + batch_created
    job.metrics.entities_failed = (job.metrics.entities_failed or 0) + batch_failed
    job.metrics.entities_skipped = (job.metrics.entities_skipped or 0) + batch_skipped


    local batch_num = math.floor(end_index / batch_size)
    if batch_num <= 5 or batch_num % 10 == 0 or end_index >= job.total_entities then
      log(string.format("[Entity Creation] Batch %d: entities %d-%d/%d, created=%d, failed=%d, skipped=%d (job=%s)",
        batch_num, start_index, end_index, job.total_entities,
        batch_created, batch_failed, batch_skipped, job.job_id))
    end
    
    if should_show_progress() and end_index % (batch_size * 10) == 0 then
      local progress = math.floor((end_index / job.total_entities) * 100)
      log(string.format("[Import %s] Progress: %d%% (%d/%d entities)",
        job.platform_name, progress, end_index, job.total_entities))
    end
    
    return job.current_index >= job.total_entities
end

return EntityCreation
