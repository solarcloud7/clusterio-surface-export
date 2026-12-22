local VersionCompat = {}

local NEWEST_KNOWN = "2.1"


VersionCompat.PAYLOAD_SCHEMA_VERSION = "2.0.0"
VersionCompat.FURNACE_SCHEMA_VERSION = "2.1.0"
-- A 2.2 reader only checks the left lane. Never let it commit a newer transfer.
VersionCompat.ENTITY_FLAGS_SCHEMA_VERSION = "2.3.0"
-- A 2.3 destination can release ghosts without checking their requests.
VersionCompat.GHOST_REQUESTS_SCHEMA_VERSION = "2.4.0"
-- Older readers may steal a tag from an existing destination platform.
VersionCompat.NAME_TAG_SCHEMA_VERSION = "2.5.0"
-- A 2.5 destination can release a hub without its automatic zero requests.
VersionCompat.CONSTRUCTION_REQUESTS_SCHEMA_VERSION = "2.6.0"
-- A 2.6 reader can approve a speaker without checking its playback settings.
VersionCompat.SPEAKER_SCHEMA_VERSION = "2.7.0"
-- A 2.7 reader counts held cargo without verifying the individual hands.
VersionCompat.HAND_SCHEMA_VERSION = "2.8.0"
-- A 2.8 destination checks the hand but can release a changed filter.
VersionCompat.FILTER_SCHEMA_VERSION = "2.9.0"
-- A 2.9 destination drops where a request is filled from and its minimum delivery.
VersionCompat.REQUESTS_SCHEMA_VERSION = "2.10.0"
-- A 2.10 destination releases accumulators with whatever charge they gained or lost on hold.
VersionCompat.STORED_ENERGY_SCHEMA_VERSION = "2.11.0"
-- A 2.11 source leaves out the names of labs, radars, roboports and locomotives.
VersionCompat.BACKER_NAME_SCHEMA_VERSION = "2.12.0"
-- A 2.12 destination releases a platform without checking its name, burners or arithmetic combinators.
VersionCompat.BURNER_SCHEMA_VERSION = "2.13.0"
-- A 2.13 destination makes every loader and splitter filter mean normal quality and drops a collector's filters.
VersionCompat.SLOT_FILTERS_SCHEMA_VERSION = "2.14.0"
-- A 2.14 source saves only the name, quality and item requests of a ghost.
VersionCompat.GHOST_SETTINGS_SCHEMA_VERSION = "2.15.0"

-- Newest first. A payload needs the version of the newest kind of reading it carries.
local version_by_reading = {
  {"ghost_settings", VersionCompat.GHOST_SETTINGS_SCHEMA_VERSION},
  {"slot_filters", VersionCompat.SLOT_FILTERS_SCHEMA_VERSION},
  {"platform", VersionCompat.BURNER_SCHEMA_VERSION},
  {"arithmetic", VersionCompat.BURNER_SCHEMA_VERSION},
  {"burner", VersionCompat.BURNER_SCHEMA_VERSION},
  {"backer_name", VersionCompat.BACKER_NAME_SCHEMA_VERSION},
  {"energy", VersionCompat.STORED_ENERGY_SCHEMA_VERSION},
  {"requests", VersionCompat.REQUESTS_SCHEMA_VERSION},
  {"hand", VersionCompat.FILTER_SCHEMA_VERSION},
  {"filters", VersionCompat.FILTER_SCHEMA_VERSION},
  {"speaker", VersionCompat.SPEAKER_SCHEMA_VERSION},
}
local has_slot_filters = {loader = true, ["loader-1x1"] = true, splitter = true, ["lane-splitter"] = true, ["asteroid-collector"] = true}
local has_backer_name = {lab = true, locomotive = true, radar = true, roboport = true, ["train-stop"] = true}

function VersionCompat.transfer_schema(readings)
  for _, row in ipairs(version_by_reading) do
    for _, reading in pairs(readings) do
      if type(reading) == "table" and reading[row[1]] then return row[2] end
    end
  end
  return VersionCompat.CONSTRUCTION_REQUESTS_SCHEMA_VERSION
end

function VersionCompat.check_payload_schema(payload, transferring)
  local got = payload and payload.schema_version
  local ghosts = got == VersionCompat.GHOST_SETTINGS_SCHEMA_VERSION
  local slot_filters = ghosts or got == VersionCompat.SLOT_FILTERS_SCHEMA_VERSION
  local burners = slot_filters or got == VersionCompat.BURNER_SCHEMA_VERSION
  local names = burners or got == VersionCompat.BACKER_NAME_SCHEMA_VERSION
  local energy = names or got == VersionCompat.STORED_ENERGY_SCHEMA_VERSION
  local requests = energy or got == VersionCompat.REQUESTS_SCHEMA_VERSION
  local filters = requests or got == VersionCompat.FILTER_SCHEMA_VERSION
  local speakers = filters or got == VersionCompat.HAND_SCHEMA_VERSION or got == VersionCompat.SPEAKER_SCHEMA_VERSION
  if speakers or got == VersionCompat.CONSTRUCTION_REQUESTS_SCHEMA_VERSION
      or got == VersionCompat.NAME_TAG_SCHEMA_VERSION or got == VersionCompat.GHOST_REQUESTS_SCHEMA_VERSION
      or got == VersionCompat.ENTITY_FLAGS_SCHEMA_VERSION or got == "2.2.0" then
    local readings = type(payload.verification) == "table" and payload.verification.entity_flags
    if type(readings) ~= "table" or (got == "2.2.0" and not next(readings)) then
      return false, "Missing source entity settings. Export again."
    end
    if transferring and ((got ~= VersionCompat.CONSTRUCTION_REQUESTS_SCHEMA_VERSION and not speakers)
        or type(payload.platform) ~= "table" or type(payload.platform.construction_requests) ~= "table") then
      return false, "Missing source construction requests. Update both servers and export again."
    end
    if transferring then
      for _, record in ipairs(payload.entities or {}) do
        -- An export resumed across an upgrade can carry names for only some of its entities.
        if has_backer_name[record.type] and not (names and type(record.backer_name) == "string") then
          return false, "Missing source entity name readings. Update both servers and export again."
        end
        if not energy and record.type == "accumulator" then
          return false, "Missing source accumulator charge readings. Update both servers and export again."
        end
        if not requests and record.logistic_sections ~= nil then
          return false, "Missing source logistic request readings. Update both servers and export again."
        end
        if not filters and record.type == "inserter" then
          return false, "Missing source inserter filter readings. Update both servers and export again."
        end
        if not speakers and record.type == "programmable-speaker" then
          return false, "Missing source speaker settings. Update both servers and export again."
        end
        if not burners and (record.type == "space-platform-hub" or record.type == "arithmetic-combinator"
            or (type(record.specific_data) == "table" and record.specific_data.burner)) then
          return false, "Missing source platform name, burner or combinator readings. Update both servers and export again."
        end
        if not slot_filters and has_slot_filters[record.type] then
          return false, "Missing source loader, splitter or asteroid collector filter readings. Update both servers and export again."
        end
        if not ghosts and record.type == "entity-ghost" then
          return false, "Missing source ghost setting readings. Update both servers and export again."
        end
      end
    end
    if got == VersionCompat.NAME_TAG_SCHEMA_VERSION then
      for _, reading in pairs(readings) do
        if type(reading) == "table" and type(reading.name_tag) == "string" and reading.name_tag ~= "" then return true end
      end
      return false, "Missing source name tags. Export again."
    elseif got == VersionCompat.GHOST_REQUESTS_SCHEMA_VERSION then
      for _, reading in pairs(readings) do
        if type(reading) == "table" and type(reading.ghost) == "table" then return true end
      end
      return false, "Missing source ghost requests. Export again."
    end
  elseif transferring or (got ~= VersionCompat.PAYLOAD_SCHEMA_VERSION and got ~= VersionCompat.FURNACE_SCHEMA_VERSION) then
    return false, string.format(
      "Cannot import payload schema %s. This build accepts %s, %s, 2.2.0, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s and %s. Update both servers and export again.",
      tostring(got), VersionCompat.PAYLOAD_SCHEMA_VERSION, VersionCompat.FURNACE_SCHEMA_VERSION,
      VersionCompat.ENTITY_FLAGS_SCHEMA_VERSION, VersionCompat.GHOST_REQUESTS_SCHEMA_VERSION, VersionCompat.NAME_TAG_SCHEMA_VERSION,
      VersionCompat.CONSTRUCTION_REQUESTS_SCHEMA_VERSION, VersionCompat.SPEAKER_SCHEMA_VERSION,
      VersionCompat.HAND_SCHEMA_VERSION, VersionCompat.FILTER_SCHEMA_VERSION, VersionCompat.REQUESTS_SCHEMA_VERSION, VersionCompat.STORED_ENERGY_SCHEMA_VERSION, VersionCompat.BACKER_NAME_SCHEMA_VERSION,
      VersionCompat.BURNER_SCHEMA_VERSION, VersionCompat.SLOT_FILTERS_SCHEMA_VERSION, VersionCompat.GHOST_SETTINGS_SCHEMA_VERSION)
  end
  return true, nil
end


function VersionCompat.parse(version_string)
  local s = tostring(version_string or "")
  local major, minor, patch = s:match("^(%d+)%.(%d+)%.?(%d*)")
  major = tonumber(major)
  minor = tonumber(minor)
  if not major or not minor then
    return nil
  end
  return {
    major = major,
    minor = minor,
    patch = tonumber(patch),
    bucket = string.format("%d.%d", major, minor),
  }
end

local _runtime_bucket_cache = nil

function VersionCompat.runtime_bucket()
  if _runtime_bucket_cache ~= nil then
    return _runtime_bucket_cache or nil
  end
  local active_mods = (script and script.active_mods) or (game and game.active_mods) or {}
  local parsed = VersionCompat.parse(active_mods.base)
  _runtime_bucket_cache = (parsed and parsed.bucket) or false
  return _runtime_bucket_cache or nil
end


local PROFILES = {}

PROFILES["2.0"] = {
  belt_force_insert_at = function(line, position, stack, belt_stack_size)
    -- Added in 2.0.35. The API returns void; the caller's physical census owns success.
    line.force_insert_at(position, stack, belt_stack_size)
  end,
  belt_insert_at = function(line, position, stack, belt_stack_size)
    return line.insert_at(position, stack, belt_stack_size) == true
  end,
  belt_insert_at_back = function(line, stack, belt_stack_size)
    return line.insert_at_back(stack, belt_stack_size)
  end,
  delete_platform = function(platform)
    return game.delete_surface(platform.surface)
  end,
}

PROFILES["2.1"] = {
  belt_force_insert_at = PROFILES["2.0"].belt_force_insert_at,
  belt_insert_at = PROFILES["2.0"].belt_insert_at,
  belt_insert_at_back = PROFILES["2.0"].belt_insert_at_back,
  delete_platform = PROFILES["2.0"].delete_platform,
}


local _warned = {}
local function warn_once(key, message)
  if not _warned[key] then
    _warned[key] = true
    log(message)
  end
end

local function profile_for(bucket)
  if bucket and PROFILES[bucket] then
    return PROFILES[bucket], bucket, false
  end
  if bucket then
    warn_once(bucket, string.format(
      "[VersionCompat] No dispatch profile for Factorio %s — falling back to newest known profile " ..
      "'%s'. API behavior may be wrong for this engine; add PROFILES['%s'] in version-compat.lua.",
      tostring(bucket), NEWEST_KNOWN, tostring(bucket)))
  else
    warn_once("__no_version__",
      "[VersionCompat] Could not detect the runtime Factorio version (script.active_mods.base " ..
      "missing) — falling back to newest known profile '" .. NEWEST_KNOWN .. "'.")
  end
  return PROFILES[NEWEST_KNOWN], NEWEST_KNOWN, true
end

local function resolve_profile()
  return profile_for(VersionCompat.runtime_bucket())
end

function VersionCompat.resolve_for(bucket)
  local _, used, fell_back = profile_for(bucket)
  return used, fell_back
end

function VersionCompat.has_profile(bucket)
  return PROFILES[bucket] ~= nil
end


function VersionCompat.belt_insert_at(line, position, stack, belt_stack_size)
  return resolve_profile().belt_insert_at(line, position, stack, belt_stack_size)
end

function VersionCompat.belt_force_insert_at(line, position, stack, belt_stack_size)
  resolve_profile().belt_force_insert_at(line, position, stack, belt_stack_size)
end

function VersionCompat.belt_insert_at_back(line, stack, belt_stack_size)
  return resolve_profile().belt_insert_at_back(line, stack, belt_stack_size)
end

function VersionCompat.delete_platform(platform)
  return resolve_profile().delete_platform(platform)
end


function VersionCompat.migrate(payload, from_bucket, to_bucket)
  if from_bucket == to_bucket then
    return payload
  end
  warn_once("migrate:" .. tostring(from_bucket) .. "->" .. tostring(to_bucket), string.format(
    "[VersionCompat] No payload migration registered for %s -> %s; importing unmigrated " ..
    "(best-effort). Add a migration in version-compat.lua (phase 2).",
    tostring(from_bucket), tostring(to_bucket)))
  return payload
end

return VersionCompat
