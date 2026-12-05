local Gateway = require("modules/surface_export/core/gateway")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local RouteAlerts = require("modules/surface_export/core/route-alerts")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")

local PlanetRoute = {}

function PlanetRoute.owners(planet)
	local hub = Gateway.get_gateway_config(Gateway.HUB)
	local found = {}
	for _, target in ipairs(type(hub) == "table" and hub.targets or {}) do
		for _, name in ipairs(type(target.planets) == "table" and target.planets or {}) do
			if name == planet then
				found[#found + 1] = target
				break
			end
		end
	end
	return found
end

local function label(planet)
	local proto = prototypes.space_location[planet]
	return proto and proto.localised_name or planet
end

function PlanetRoute.resolve(force, record)
	local planet = type(record) == "table" and not record.temporary and record.station
	if not (planet and game.planets[planet] and PlanetPolicy.is_disabled(planet)) then return nil end
	local owners = PlanetRoute.owners(planet)
	if #owners == 0 then return planet, nil, "no server has this planet" end
	if #owners > 1 then return planet, nil, "more than one server has this planet" end
	if not PlanetPolicy.available_elsewhere(force, planet) then return planet, nil, "it is not researched" end
	if not owners[1].online then return planet, nil, tostring(owners[1].instanceName) .. " is offline" end
	return planet, owners[1]
end

function PlanetRoute.detour(force, record)
	local planet, target, reason = PlanetRoute.resolve(force, record)
	if not planet then
		local here = type(record) == "table" and not record.temporary and record.station
		if not (here and game.planets[here]) or force.is_space_location_unlocked(here) then return nil end
		return here, nil, "it is not researched on this server"
	end
	if target and not force.is_space_location_unlocked(Gateway.HUB) then return planet, nil, "the Gateway is not available on this server" end
	return planet, target, reason
end

local function owned_by_a_transfer(platform)
	return SurfaceLock.is_locked(platform.index) or SurfaceLock.destination_hold_owns_surface(platform.surface, platform)
end

local function unreachable(platform, planet, reason)
	RouteAlerts.raise(platform, "no_path", planet, {"", "cannot reach ", label(planet), ": ", reason})
end

function PlanetRoute.on_no_path(platform)
	if owned_by_a_transfer(platform) then return false end
	local schedule = platform.get_schedule()
	if not schedule then return false end
	local index = schedule.current
	local record = schedule.get_record{schedule_index = index}
	local planet, target, reason = PlanetRoute.detour(platform.force, record)
	if not planet then return false end
	if not target then
		unreachable(platform, planet, reason)
		return true
	end
	schedule.add_record{station = Gateway.HUB, temporary = true, index = {schedule_index = index}}
	schedule.go_to_station(index)
	log(string.format("[Gateway] Planet route: platform '%s' sent to the Gateway for '%s' on instance %s",
		platform.name, planet, tostring(target.instanceId)))
	return true
end

function PlanetRoute.reached_gateway(platform)
	if not (platform and platform.valid) or platform.state ~= defines.space_platform_state.waiting_at_station then return nil end
	local location = platform.space_location
	if not (location and location.name == Gateway.HUB) then return nil end
	local schedule = platform.get_schedule()
	if not schedule then return nil end
	local index = schedule.current
	local record = schedule.get_record{schedule_index = index}
	if not (record and record.temporary and record.station == Gateway.HUB) then return nil end
	return schedule.get_record{schedule_index = index + 1}
end

function PlanetRoute.on_arrival(platform, start_transfer)
	local next_record = PlanetRoute.reached_gateway(platform)
	if not next_record then return false end
	if owned_by_a_transfer(platform) then return false end
	local planet, target, reason = PlanetRoute.resolve(platform.force, next_record)
	if not planet then return false end
	platform.paused = true
	if not target then
		RouteAlerts.raise(platform, "held", planet, {"", "holding at the Gateway for ", label(planet), ": ", reason})
		return true
	end
	local result = start_transfer(platform, platform.force.name, Gateway.HUB, target, nil, planet)
	if result.started then
		RouteAlerts.clear(platform)
		log(string.format("[Gateway] Planet route transfer started: platform '%s' for '%s' -> instance %s",
			platform.name, planet, tostring(target.instanceId)))
		return true
	end
	RouteAlerts.raise(platform, "held", planet, {"", "holding at the Gateway for ", label(planet),
		": the transfer could not start (", tostring(result.start_err or result.reason or "unknown"), ")"})
	return true
end

function PlanetRoute.recheck()
	for _, force in pairs(game.forces) do
		for _, platform in pairs(force.platforms) do
			local held = platform.valid and platform.paused and RouteAlerts.held_icon(platform)
			if not platform.valid or owned_by_a_transfer(platform) then
				held = nil
			elseif platform.state == defines.space_platform_state.no_path then
				PlanetRoute.on_no_path(platform)
			elseif held and game.planets[held] then
				local _, target = PlanetRoute.resolve(force, {station = held})
				if target then platform.paused = false end
			end
		end
	end
end

return PlanetRoute
