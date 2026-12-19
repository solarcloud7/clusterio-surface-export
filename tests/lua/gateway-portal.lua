local root = "docker/seed-data/external_plugins/surface_export/module/"
local GATEWAY = "surfexp_gateway_portal"
local TELEPORT = "surfexp_teleport_portal"

local function top()
	local element = {}
	element.add = function(spec)
		local child = {valid = true, name = spec.name, sprite = spec.sprite, style = spec.style, tooltip = spec.tooltip}
		child.destroy = function() child.valid = false; element[spec.name] = nil end
		element[spec.name] = child
		return child
	end
	return element
end

local parked, targets, allowed = nil, {{instanceId = 2, online = true}}, false
local platform = {valid = true, index = 7}
local surface = {platform = platform}
local player = {index = 1, valid = true, physical_surface_index = 70, gui = {top = top()}}
local calls = {}
local dialog_open, teleport_open = false, false
local passenger

local env = setmetatable({
	game = {get_player = function() return player end, get_surface = function(index) return index == 70 and surface or nil end},
	helpers = {is_valid_sprite_path = function() return true end},
}, {__index = _G})
env.require = function(name)
	if name:find("teleport-gui", 1, true) then
		return {ICON = "surfexp-teleport", is_allowed = function() return allowed end,
			is_open = function() return teleport_open end,
			close = function() teleport_open = false; calls[#calls + 1] = "teleport-close" end,
			request_roster = function() calls[#calls + 1] = "roster" end,
			open = function() teleport_open = true; calls[#calls + 1] = "teleport" end}
	end
	if name:find("passenger-transit", 1, true) then
		return {owns = function() return passenger ~= nil end,
			toggle_window = function() calls[#calls + 1] = "passenger" end}
	end
	if name:find("gateway-transfer", 1, true) then
		return {is_open = function() return dialog_open end,
			close = function() dialog_open = false; calls[#calls + 1] = "close" end,
			open = function(_, p, gateway) dialog_open = true; calls[#calls + 1] = "gateway:" .. p.index .. ":" .. gateway; return true end}
	end
	return {
		parked_at_gateway = function() return parked end,
		get_gateway_config = function() return {targets = targets} end,
	}
end
local portal = assert(loadfile(root .. "interfaces/gui/gateway-portal.lua", "t", env))()

parked = "surfexp_gateway_hub"
portal.refresh(player)
portal.on_gui_click{player_index = 1, element = player.gui.top[GATEWAY]}
assert(calls[#calls] == "gateway:7:surfexp_gateway_hub" and dialog_open, "the gateway button aboard a platform parked at a gateway opens the gateway dialog for that platform")
print("PASS the gateway button opens the gateway dialog for the parked platform the player is aboard")

allowed = true
portal.refresh(player)
local teleport = player.gui.top[TELEPORT]
allowed = false
local before = #calls
portal.on_gui_click{player_index = 1, element = teleport}
assert(#calls == before and not teleport_open and not player.gui.top[TELEPORT], "a player who lost permission should not get the window and loses the button")
allowed = true
portal.refresh(player)
portal.on_gui_click{player_index = 1, element = player.gui.top[TELEPORT]}
assert(calls[#calls] == "teleport" and teleport_open, "a player allowed to teleport opens the teleport window from its button")
print("PASS the teleport window opens only for players allowed to teleport")

parked = nil
passenger = {state = "in_transit"}
player.physical_surface_index = 99
portal.refresh(player)
portal.on_gui_click{player_index = 1, element = player.gui.top[GATEWAY]}
assert(calls[#calls] == "passenger", "a passenger in transit opens the passenger window from the gateway button away from any gateway")
print("PASS the gateway button opens the passenger window while a passenger record exists")
