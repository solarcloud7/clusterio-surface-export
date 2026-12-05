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

local function status_of(force, name, servers)
	local routed, target, reason = PlanetRoute.resolve(force, {station = name})
	if not routed then
		return force.is_space_location_unlocked(name) and "here" or "here_not_researched"
	end
	if target then return "routed", tostring(target.instanceName) end
	return #servers == 0 and "nowhere" or "waiting", nil, reason
end

function PlanetDirectory.list(force)
	local policy_applied = storage.surface_export_planet_policy ~= nil
	local names = {}
	for name in pairs(game.planets) do names[#names + 1] = name end
	table.sort(names)
	local planets = {}
	for _, name in ipairs(names) do
		local servers = servers_of(name)
		local status, target, reason = status_of(force, name, servers)
		planets[#planets + 1] = {
			planet = name,
			here = not PlanetPolicy.is_disabled(name),
			unlocked = force.is_space_location_unlocked(name),
			default = policy_applied and name == PlanetPolicy.default_planet(),
			servers = servers,
			status = status,
			target = target,
			reason = reason,
		}
	end
	return {
		force = force.name,
		policy_applied = policy_applied,
		directory_received = Gateway.get_gateway_config(Gateway.HUB) ~= nil,
		planets = planets,
	}
end

return PlanetDirectory
