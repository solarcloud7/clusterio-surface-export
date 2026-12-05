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

function PlanetDirectory.list(force)
	if not (force and force.valid) then return {error = "no valid force"} end
	local policy_applied = storage.surface_export_planet_policy ~= nil
	local directory_present = Gateway.get_gateway_config(Gateway.HUB) ~= nil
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
		directory_present = directory_present,
		planets = planets,
	}
end

return PlanetDirectory
