-- Words for a refusal or a log line about one machine. Nobody can look up its number in the game, so they
-- give its position on the ship.
local MachineText = {}

-- machine: its saved record or the machine itself.
function MachineText.name(machine)
  local name, kind, at = tostring(machine.name), machine.type, machine.position
  local saved = type(machine) == "table" and machine.specific_data or {}
  if kind == "entity-ghost" or kind == "tile-ghost" then
    name = "planned " .. tostring(saved.ghost_name or machine.ghost_name or name)
  elseif kind == "item-request-proxy" and saved.target_name then
    name, at = "item order for " .. saved.target_name, saved.target_position
  elseif kind == "deconstructible-tile-proxy" then
    name = "removal order for the floor"
  end
  at = at or {}
  local x, y = at.x or at[1], at.y or at[2]
  if not (x and y) then return name .. " at an unknown position" end
  return string.format("%s at (%.1f, %.1f)", name, x, y)
end

function MachineText.differs(machine, what, original, copy)
  local switch = original == true or copy == true
  local function text(value)
    if value == true then return "yes" end
    if value == false and switch then return "no" end
    if value == nil or value == false or value == "" then return "none" end
    return type(value) == "number" and string.format("%.17g", value) or tostring(value)
  end
  return string.format("%s differs in its %s: original %s, copy %s", MachineText.name(machine), what, text(original), text(copy))
end

-- The game's own words go to the log. A player cannot use them.
function MachineText.unread(machine, what, reason)
  local where = MachineText.name(machine)
  log(string.format("[Check] The %s of %s could not be read: %s", what, where, tostring(reason)))
  return string.format("The %s of %s could not be read. The server log gives the reason.", what, where)
end

-- from: what lacks it.
function MachineText.missing(machine, what, from, reason)
  local text = string.format("The %s of %s is missing from %s.", what, MachineText.name(machine), from)
  if reason ~= nil then log("[Check] " .. text .. " " .. tostring(reason)) end
  return text .. " Update both servers and send the ship again."
end

function MachineText.not_saved(machine, what)
  return string.format("The %s of %s was not saved as it is on the original. Send the ship again.", what, MachineText.name(machine))
end

return MachineText
