-- What differs between a stored copy and the ship that was restored from it, in plain words. A transfer refuses a
-- copy that differs, because its original is still there. A stored copy can be the last one, so a restored ship
-- always stays, and the administrator gets this list. It uses the checks of a transfer.
-- Two differences are expected and not listed: the ship arrives paused, so its wait starts again when it goes on, and
-- without its travel history.
local ConstructionRequests = require("modules/surface_export/core/construction-requests")
local EntityCreation = require("modules/surface_export/import_phases/entity_creation")
local EntityFlags = require("modules/surface_export/validators/entity-flags")
local MachineText = require("modules/surface_export/utils/machine-text")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ShipSettings = require("modules/surface_export/validators/ship-settings")
local Util = require("modules/surface_export/utils/util")
local Verification = require("modules/surface_export/validators/verification")
local VersionCompat = require("modules/surface_export/utils/version-compat")
local RestoreReport = {}

local MAX_LINES = 20

-- The difference that a transfer accepts, because the game splits a fluid between tanks.
local ROUNDING = 1e-6

local function number_text(value)
  return (string.format("%.6f", value):gsub("%.?0+$", ""))
end

local function list_amounts(add, expected, actual)
  local names = {}
  for _, side in ipairs({expected, actual}) do
    for key in pairs(side) do
      if math.abs((expected[key] or 0) - (actual[key] or 0)) > ROUNDING then names[key] = true end
    end
  end
  local keys = {}
  for key in pairs(names) do keys[#keys + 1] = key end
  table.sort(keys)
  for _, key in ipairs(keys) do
    local name, quality = Util.parse_quality_key(key)
    if quality ~= Util.QUALITY_NORMAL then name = name .. " (" .. quality .. ")" end
    add(string.format("%s: %s in the stored copy, %s on the ship", name, number_text(expected[key] or 0), number_text(actual[key] or 0)))
  end
end

local function compare_cargo(add, cargo, stored)
  if not cargo.measurementAvailable then error(cargo.mismatchDetails, 0) end
  -- A transfer does not expect what found no slot in a furnace. The stored copy holds it, so it is missing here.
  list_amounts(add, stored.item_counts or cargo.expectedItemCounts, cargo.actualItemCounts)
  list_amounts(add, Verification.fluids_by_name(cargo.expectedFluidCounts), Verification.fluids_by_name(cargo.actualFluidCounts))
  for name, lost in pairs(cargo.tileLossByType or {}) do
    add(string.format("Floor: %s tiles of %s are missing", number_text(lost), name))
  end
  for name, lost in pairs(cargo.hiddenTileLoss or {}) do
    add(string.format("Floor: %s tiles of %s are missing under other floor", number_text(lost), name))
  end
end

-- Returns the belts that are turned. The import kept only its first few, so ask its check again.
local function compare_belts(add, job, records)
  local turned = {}
  for _, record in ipairs(((job.belt_orientation or {}).mismatched or 0) > 0 and records or {}) do
    local seen = {}
    EntityCreation.check_belt_orientation(seen, job.entity_map[record.entity_id], record)
    if (seen.belt_orientation or {}).mismatched == 1 then
      turned["entity_" .. tostring(record.entity_id)] = true
      add(MachineText.name(record) .. " faces another way than in the stored copy")
    end
  end
  if ((job.metrics or {}).belt_anomalies or 0) > 0 then
    add("The items on the belts could not be put back in their exact places. The server log gives the reason.")
  end
  return turned
end

local function list_incomplete_items(add, job)
  local metrics = job.metrics or {}
  local incomplete = (metrics.inventory_state_failed or 0) + (metrics.inventory_state_declined or 0)
  if incomplete == 0 then return end
  add(string.format("An item in %s could not be restored completely%s. The server log gives the reason.",
    job.incomplete_item or "the ship", incomplete > 1 and string.format(", and %d more", incomplete - 1) or ""))
end

-- The administrator may have chosen another name, and a taken name gets a number.
local function without_ship_name(reading, platform)
  if type(reading) ~= "table" or type(reading.platform) ~= "table" then return reading end
  local copy, named = {}, {}
  for key, value in pairs(reading) do copy[key] = value end
  for key, value in pairs(reading.platform) do named[key] = value end
  copy.platform, named.name = named, platform.name
  return copy
end

-- The transfer stops at the first difference of a ship. Asked for one machine at a time, it gives one of each.
-- Returns how many machines have a reading that is missing or cannot be read.
local function compare_machines(add, job, records, readings)
  local unknown_count = 0
  for _, record in ipairs(records) do
    local key = "entity_" .. tostring(record.entity_id)
    local ok, detail, unknown = pcall(function()
      return EntityFlags.check_destination({record}, job.entity_map,
        {[key] = without_ship_name(readings[key], job.target_platform)}, job.logistic_groups)
    end)
    if not ok or unknown then
      if unknown_count == 0 then log("[Restore] Not compared: " .. MachineText.name(record) .. ": " .. tostring(detail)) end
      unknown_count = unknown_count + 1
    elseif detail then
      add((detail:gsub(" Send the ship again%.$", "")))
    end
  end
  return unknown_count
end

local function list_unsaved_machines(add, records, readings)
  local saved, unsaved, first = {}, 0, nil
  for _, record in ipairs(records) do saved["entity_" .. tostring(record.entity_id)] = true end
  for key in pairs(readings) do
    if not saved[key] then unsaved, first = unsaved + 1, first or key end
  end
  if unsaved == 0 then return end
  log("[Restore] No saved record for the measured " .. tostring(first))
  add(string.format("The stored copy lacks %d of the machines that were measured for it. The server log gives the first one.", unsaved))
end

-- A machine that is missing has no settings to compare, but others can have a wire to it.
local function compare_settings(add, add_uncounted, job, records, packed, missing, turned)
  local machines = {}
  for key, number in pairs(packed.machines) do machines[key] = not missing[key] and number or nil end
  packed = {combinations = packed.combinations, machines = machines}
  local live = ShipSettings.read(job.target_surface, records, job.entity_map)
  -- These are in the list already. A blueprint calls the two ends of an underground belt its type.
  for key in pairs(turned) do
    local wanted, found = packed.combinations[machines[key]] or {}, live[key] or {}
    live[key], found.direction, found.type = found, wanted.direction, wanted.type
  end
  local found, unusable = ShipSettings.differences(packed, live, records, job.logistic_groups)
  if unusable then error(found[1], 0) end
  for _, line in ipairs(found) do add(line) end
  -- It lists only the first ones of a whole ship. Asked for one machine at a time, it finds them all.
  local all = 0
  for _, record in ipairs(#found > 0 and records or {}) do
    all = all + #ShipSettings.differences(packed, live, {record}, job.logistic_groups)
  end
  add_uncounted(all - #found)
end

local function compare_hub_requests(add, job)
  if job.construction_error then
    log("[Restore] The hub's automatic requests: " .. job.construction_error)
    add("The hub's automatic requests for building material could not be restored. The server log gives the reason.")
    return
  end
  local detail, unknown = ConstructionRequests.check(job)
  if unknown then error(detail, 0) end
  if detail then
    log("[Restore] " .. detail)
    add("The hub's automatic requests for building material differ. The server log gives the reason.")
  end
end

local function compare_schedule(add, job)
  local detail, unknown = PlatformSchedule.check(job.target_platform, job.imported_schedule)
  if unknown then error(detail, 0) end
  if detail then add(detail) end
  local _, dropped = PlatformSchedule.filter_for_import(job.platform_data.platform.schedule)
  for _, station in ipairs(dropped.skipped_empty and {} or dropped.stations) do
    add("The flight schedule lost its stop at " .. station .. ", which this server does not have")
  end
end

local function compare_surface_conditions(add, job)
  local saved = job.platform_data.platform.ignore_surface_conditions
  if job.target_surface.ignore_surface_conditions == saved then return end
  add("Surface conditions are " .. (saved and "ignored in the stored copy and apply on the ship" or "ignored on the ship and apply in the stored copy"))
end

-- Asked in the tick in which everything is restored, before the machines are switched on.
-- cargo: the result of TransferValidation.validate_import, or nil when the file has no amounts to compare with.
-- Returns the number of differences, a line for each of the first ones, and notes on what could not be compared.
function RestoreReport.read(job, cargo)
  local data, all_records = job.platform_data, job.entities_to_create or {}
  local saved = data.platform or {}
  local verification = data.verification or {}
  -- An export without a transfer keeps its readings apart, so that nobody can delete an original for it.
  local readings = verification.restore_readings or verification
  local differences, lines, absent, unread = 0, {}, {}, {}
  local function add(line)
    differences = differences + 1
    if #lines < MAX_LINES then lines[#lines + 1] = line end
  end
  local function add_uncounted(number) differences = differences + number end
  -- A failure in here must not stop a restore. It only leaves something unknown.
  local function compare(what, available, check, ...)
    if not available then absent[#absent + 1] = what return end
    local ok, err = pcall(check, add, ...)
    if not ok then
      log("[Restore] Could not compare " .. what .. ": " .. tostring(err))
      unread[#unread + 1] = what
    end
  end

  compare("the amounts of items and fluids", cargo ~= nil, compare_cargo, cargo, verification)
  local records, missing, order_missing = {}, {}, false
  for _, record in ipairs(all_records) do
    -- An item on the floor has no number. It counts as cargo.
    local entity = record.entity_id and (job.entity_map or {})[record.entity_id]
    if entity and entity.valid then
      records[#records + 1] = record
    elseif record.entity_id then
      add(MachineText.name(record) .. " is missing")
      missing["entity_" .. tostring(record.entity_id)] = true
      order_missing = order_missing or record.type == "item-request-proxy" or record.type == "deconstructible-tile-proxy"
    end
  end
  list_incomplete_items(add, job)
  for _, line in ipairs(job.misplaced or {}) do add(line) end
  local turned = compare_belts(add, job, records)
  -- Its last message can be about an order that is already in the list.
  if job.lost_order and not order_missing then add(job.lost_order) end
  if type(readings.entity_flags) == "table" then
    list_unsaved_machines(add, data.entities or all_records, readings.entity_flags)
    local unknown = compare_machines(add, job, records, readings.entity_flags)
    if unknown > 0 then
      local machines = unknown == 1 and "1 machine" or unknown .. " machines"
      if data.schema_version == VersionCompat.PAYLOAD_SCHEMA_VERSION then unread[#unread + 1] = "the state of " .. machines
      else absent[#absent + 1] = "some readings of " .. machines end
    end
  else
    absent[#absent + 1] = "the state of each machine"
  end
  compare("the settings and wires of the machines", readings.settings ~= nil, compare_settings, add_uncounted, job, all_records, readings.settings, missing, turned)
  compare("the hub's automatic requests", saved.construction_requests ~= nil, compare_hub_requests, job)
  compare("the flight schedule", job.imported_schedule ~= nil, compare_schedule, job)
  compare("whether surface conditions are ignored", saved.ignore_surface_conditions ~= nil, compare_surface_conditions, job)

  if differences > #lines then lines[#lines + 1] = string.format("and %d more", differences - #lines) end
  local notes = {}
  if #absent > 0 then notes[#notes + 1] = "Not in the file, so not compared: " .. table.concat(absent, ", ") .. "." end
  if #unread > 0 then
    notes[#notes + 1] = "Could not be compared: " .. table.concat(unread, ", ") .. ". The server log gives the reason."
  end
  log(string.format("[Restore] %s: %d differences from its stored copy", tostring(job.platform_name), differences))
  for _, line in ipairs(lines) do log("[Restore] " .. line) end
  for _, note in ipairs(notes) do log("[Restore] " .. note) end
  -- An empty list would reach the page as an object.
  return {differences = differences, lines = #lines > 0 and lines or nil, notes = #notes > 0 and notes or nil}
end

return RestoreReport
