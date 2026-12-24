local Gateway = require("modules/surface_export/core/gateway")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local RouteAlerts = require("modules/surface_export/core/route-alerts")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local Receipts = require("modules/surface_export/utils/transfer-receipts")
local GameUtils = require("modules/surface_export/utils/game-utils")
local platform_identity = require("modules/surface_export/utils/platform-identity")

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

local function missing_reason(planet)
	local hub = Gateway.get_gateway_config(Gateway.HUB)
	if type(hub) ~= "table" then return "the Gateway has not received its server list yet" end
	for _, name in ipairs(type(hub.unlinkedPlanets) == "table" and hub.unlinkedPlanets or {}) do
		if name == planet then return "no linked server has this planet" end
	end
	return "no server has this planet"
end

local function label(planet)
	local proto = prototypes.space_location[planet]
	return proto and proto.localised_name or planet
end

function PlanetRoute.pick(platform, planet, server_id)
	local uid = platform_identity(platform)
	if not uid then return false end
	storage.surface_export_route_picks = storage.surface_export_route_picks or {}
	local key = platform.force.name .. ":" .. platform.index
	local entry = storage.surface_export_route_picks[key]
	if not entry or entry.platform_uid ~= uid then entry = {platform_uid = uid, servers = {}} end
	entry.servers[planet] = tostring(server_id)
	storage.surface_export_route_picks[key] = entry
	return true
end

function PlanetRoute.picked(platform, planet)
	local entry = (storage.surface_export_route_picks or {})[platform.force.name .. ":" .. platform.index]
	if not entry or entry.platform_uid ~= platform_identity(platform) then return nil end
	return entry.servers[planet]
end

function PlanetRoute.resolve(force, record, platform)
	local planet = type(record) == "table" and not record.temporary and record.station
	if not (planet and game.planets[planet]) then return nil end
	local picked = platform and PlanetRoute.picked(platform, planet)
	if not (picked or PlanetPolicy.is_disabled(planet)) then return nil end
	local owners = PlanetRoute.owners(planet)
	if picked then
		local chosen = nil
		for _, owner in ipairs(owners) do
			if tostring(owner.instanceId) == picked then chosen = owner end
		end
		if not chosen then return planet, nil, "the server chosen for this stop is not linked" end
		owners = {chosen}
	end
	if #owners == 0 then return planet, nil, missing_reason(planet) end
	if #owners > 1 then return planet, nil, "more than one server has this planet; stop at the Gateway and choose one" end
	local researched = PlanetPolicy.available_elsewhere(force, planet)
	if not PlanetPolicy.is_disabled(planet) then researched = force.is_space_location_unlocked(planet) end
	if not researched then return planet, nil, "it is not researched" end
	if not owners[1].online then return planet, nil, tostring(owners[1].instanceName) .. " is offline" end
	return planet, owners[1]
end

function PlanetRoute.detour(force, record, platform)
	local planet, target, reason = PlanetRoute.resolve(force, record, platform)
	if not planet then
		local here = type(record) == "table" and not record.temporary and record.station
		if not (here and game.planets[here]) or force.is_space_location_unlocked(here) then return nil end
		return here, nil, "it is not researched on this server"
	end
	if target and not force.is_space_location_unlocked(Gateway.HUB) then return planet, nil, "the Gateway is not available on this server" end
	return planet, target, reason
end

local function unreachable(platform, planet, reason)
	RouteAlerts.raise(platform, "no_path", planet, {"", "cannot reach ", label(planet), ": ", reason})
end

function PlanetRoute.on_no_path(platform)
	if SurfaceLock.owned_by_transfer(platform) then return false end
	local schedule = platform.get_schedule()
	if not schedule then return false end
	local record, index = PlatformSchedule.current_record(schedule)
	local planet, target, reason = PlanetRoute.detour(platform.force, record, platform)
	if not planet then return false end
	if not target then
		unreachable(platform, planet, reason)
		return true
	end
	PlatformSchedule.add_temporary_stop(schedule, Gateway.HUB, index)
	PlatformSchedule.go_to_stop(schedule, index)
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
	local record, index = PlatformSchedule.current_record(schedule)
	if not (record and record.station == Gateway.HUB) then return nil end
	local following = schedule.get_record{schedule_index = index + 1}
	if record.temporary then return following end
	local planet = following and not following.temporary and following.station
	return planet and PlanetRoute.picked(platform, planet) and following or nil
end

function PlanetRoute.on_arrival(platform, start_transfer)
	local next_record = PlanetRoute.reached_gateway(platform)
	if not next_record then return false end
	if SurfaceLock.owned_by_transfer(platform) then return false end
	PlanetRoute.forget_transfer(platform)
	local planet, target, reason = PlanetRoute.resolve(platform.force, next_record, platform)
	if not planet then return false end
	platform.paused = true
	if not target then
		RouteAlerts.raise(platform, "held", planet, {"", "holding at the Gateway for ", label(planet), ": ", reason})
		return true
	end
	local result = start_transfer(platform, platform.force.name, Gateway.HUB, target, nil, planet)
	if result.started then
		RouteAlerts.clear(platform)
		PlanetRoute.track_transfer(platform, planet, result.job_id)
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
			if not platform.valid or SurfaceLock.owned_by_transfer(platform) then
				held = nil
			elseif platform.state == defines.space_platform_state.no_path then
				PlanetRoute.on_no_path(platform)
			elseif held and game.planets[held] then
				local _, target = PlanetRoute.resolve(force, {station = held}, platform)
				if target then platform.paused = false end
			end
		end
	end
end

local function route_transfers()
	storage.surface_export_route_transfers = storage.surface_export_route_transfers or {}
	return storage.surface_export_route_transfers
end

function PlanetRoute.track_transfer(platform, planet, job_id)
	local uid = type(job_id) == "string" and job_id ~= "" and platform_identity(platform)
	if not uid then return end
	route_transfers()[platform.force.name .. ":" .. platform.index] = {force_name = platform.force.name,
		platform_index = platform.index, platform_uid = uid, planet = planet, job_id = job_id}
end

function PlanetRoute.forget_transfer(platform)
	route_transfers()[platform.force.name .. ":" .. platform.index] = nil
end

local function stopped_reason(record)
	local result = (storage.async_job_results or {})[record.job_id]
	local failure = record.failure or (type(result) == "table" and result.error) or nil
	local reason = {"", "holding at the Gateway for ", label(record.planet), ": the transfer stopped and the platform was put back"}
	if failure then
		reason[#reason + 1] = " (" .. tostring(failure) .. ")"
	end
	reason[#reason + 1] = "; unpause it to try again"
	return reason
end

local function settle_transfer(key, record)
	local force = game.forces[record.force_name]
	local platform = force and force.platforms[record.platform_index]
	if not (platform and platform.valid) or platform_identity(platform) ~= record.platform_uid
		or (platform.scheduled_for_deletion or 0) > 0 or Receipts.get("source_deleted", record.job_id) then
		route_transfers()[key] = nil
		return
	end
	if SurfaceLock.owned_by_transfer(platform) then return end
	if not platform.paused or (record.raised and RouteAlerts.icon(platform, "stopped") ~= record.planet) then
		route_transfers()[key] = nil
		return
	end
	local present = RouteAlerts.kind(platform)
	if present and present ~= "stopped" then
		route_transfers()[key] = nil
		return
	end
	if record.raised and not record.failure then return end
	RouteAlerts.raise(platform, "stopped", record.planet, stopped_reason(record))
	log(string.format("[Gateway] Planet route transfer %s stopped: platform '%s' holds at the Gateway for '%s'",
		record.job_id, platform.name, record.planet))
	record.raised = true
	if record.failure then route_transfers()[key] = nil end
end

function PlanetRoute.watch_transfers()
	for key, record in pairs(route_transfers()) do
		GameUtils.pcall_warn_limited("[Gateway] planet route transfer " .. tostring(record.job_id),
			function() settle_transfer(key, record) end)
	end
end

function PlanetRoute.transfer_failed(job_id, failure)
	if type(job_id) ~= "string" or job_id == "" or type(failure) ~= "string" or failure == "" then
		return {success = false, error = "a job id and the failure text are required"}
	end
	for key, record in pairs(route_transfers()) do
		if record.job_id == job_id then
			record.failure = failure
			settle_transfer(key, record)
			return {success = true, tracked = true}
		end
	end
	return {success = true, tracked = false}
end

return PlanetRoute
