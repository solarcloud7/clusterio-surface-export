local Timing = require("modules/surface_export/utils/operation-timing")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")

local function unlock_platform(platform_index_or_name, expected_name, expected_job_id)
  local index = tonumber(platform_index_or_name)
  if not index then return false, "Platform index is required" end
  if type(expected_job_id) ~= "string" or expected_job_id == "" then return false, "Source job identity is required" end
  -- Before the startup check is done, a ship without a lock is not free: nobody has looked at it yet.
  local free = storage.source_recovery_ready ~= false and (storage.locked_platforms or {})[index] == nil
  local unlocked, err = SurfaceLock.unlock_platform(index, nil, nil, nil, expected_job_id)
  -- The plugin looks for this code, not for the sentence behind it.
  if not unlocked and free then return false, "platform_not_locked: " .. tostring(err) end
  return unlocked, err
end

return function(platform_index_or_name, expected_name, expected_job_id)
 local lock = storage.locked_platforms and storage.locked_platforms[tonumber(platform_index_or_name)]
 storage.surface_export_timing_sequence = (storage.surface_export_timing_sequence or 0) + 1
 local id = "recovery_" .. storage.surface_export_timing_sequence
 Timing.begin(id, "recovery-lua", nil, lock and lock.transfer_job_id)
 local result = table.pack(Timing.scope(id, "source_unlock", unlock_platform, platform_index_or_name, expected_name, expected_job_id))
 local failed = result[1] == false or (type(result[1]) == "string" and result[1]:sub(1, 6) == "ERROR:")
 Timing.finish(id, failed and "failed" or "completed")
 return table.unpack(result, 1, result.n)
end
