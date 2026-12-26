local VersionCompat = {}

-- Change this whenever a payload carries something an older server would drop without saying so.
VersionCompat.PAYLOAD_SCHEMA_VERSION = "3.3.0"
-- What earlier versions wrote: up to 0.13.0-beta.3, then 0.13.0-beta.4, 0.13.0-beta.5 and 0.13.0-beta.6. It can be
-- imported as a file, but it lacks readings of the original to compare with, so it cannot authorize deleting one.
local IMPORTABLE = {["2.0.0"] = true, ["3.0.0"] = true, ["3.1.0"] = true, ["3.2.0"] = true}

function VersionCompat.check_payload_schema(payload, transferring)
  local got = payload and payload.schema_version
  if IMPORTABLE[got] and not transferring then return true, nil end
  if got ~= VersionCompat.PAYLOAD_SCHEMA_VERSION then
    return false, string.format(
      "Cannot %s payload schema %s. This build accepts %s. Update both servers and export again.",
      transferring and "transfer" or "import", tostring(got), VersionCompat.PAYLOAD_SCHEMA_VERSION)
  end
  if transferring then
    if type(payload.verification) ~= "table" or type(payload.verification.entity_flags) ~= "table" then
      return false, "Missing source entity settings. Export again."
    end
    if type(payload.verification.settings) ~= "table" then
      return false, "Missing source machine settings. Export again."
    end
    if type(payload.platform) ~= "table" or type(payload.platform.construction_requests) ~= "table" then
      return false, "Missing source construction requests. Export again."
    end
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


local _warned = {}
local function warn_once(key, message)
  if not _warned[key] then
    _warned[key] = true
    log(message)
  end
end

function VersionCompat.belt_force_insert_at(line, position, stack, belt_stack_size)
  -- The API returns void; the caller's physical census owns success.
  line.force_insert_at(position, stack, belt_stack_size)
end

function VersionCompat.delete_platform(platform)
  return game.delete_surface(platform.surface)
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
