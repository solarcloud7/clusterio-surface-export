local Gateway = require("modules/surface_export/core/gateway")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local PlanetRoute = require("modules/surface_export/core/planet-route")

local PlanetDirectory = {}

local function servers_of(name)
	local servers = {}
	for _, target in ipairs(PlanetRoute.owners(name)) do
		servers[#servers + 1] = {id = target.instanceId, name = tostring(target.instanceName), online = target.online == true}
	end
	return servers
end

local function status_of(force, name, here, servers, directory_present)
	local planet, target, reason = PlanetRoute.detour(force, {station = name})
	if here then return planet and "here_not_researched" or "here", nil, reason end
	if target then return "routed", tostring(target.instanceName) end
	if not directory_present then return "unknown", nil, reason end
	return #servers == 0 and "nowhere" or "waiting", nil, reason
end

local function targets_of(hub)
	local targets = {}
	for _, received in ipairs(type(hub) == "table" and type(hub.targets) == "table" and hub.targets or {}) do
		local planets = nil
		if type(received.planets) == "table" then
			planets = {}
			for _, name in ipairs(received.planets) do planets[#planets + 1] = tostring(name) end
		end
		targets[#targets + 1] = {id = received.instanceId, name = tostring(received.instanceName), online = received.online == true, planets = planets}
	end
	return targets
end

local function copy_names(names)
	if type(names) ~= "table" then return nil end
	local copy = {}
	for index, name in ipairs(names) do copy[index] = name end
	return copy
end

function PlanetDirectory.list(force)
	if not (force and force.valid) then return {error = "no valid force"} end
	local policy_applied = storage.surface_export_planet_policy ~= nil
	local hub = Gateway.get_gateway_config(Gateway.HUB)
	local directory_present = hub ~= nil
	local names = {}
	for name in pairs(game.planets) do names[#names + 1] = name end
	table.sort(names)
	local planets = {}
	for _, name in ipairs(names) do
		local here = not PlanetPolicy.is_disabled(name)
		local servers = servers_of(name)
		local status, target, reason = status_of(force, name, here, servers, directory_present)
		planets[#planets + 1] = {
			planet = name,
			hidden = game.planets[name].prototype.hidden == true,
			here = here,
			unlocked = force.is_space_location_unlocked(name),
			default = policy_applied and name == PlanetPolicy.default_planet(),
			other_servers = servers,
			status = status,
			target = target,
			reason = reason,
		}
	end
	return {
		force = force.name,
		policy_applied = policy_applied,
		instance_name = policy_applied and storage.surface_export_planet_policy.instance_name or nil,
		applied_planets = PlanetPolicy.applied_planets(),
		requested_planets = policy_applied and copy_names(storage.surface_export_planet_policy.requested) or nil,
		directory_present = directory_present,
		gateway_targets = targets_of(hub),
		planets = planets,
	}
end

return PlanetDirectory
