local DestinationHold = require("modules/surface_export/core/destination-hold")
local PassengerArrival = require("modules/surface_export/core/passenger-arrival")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")

local function find_platform(platform_index, force_name)
	local selected_force_name = force_name or "player"
	local force = game.forces[selected_force_name]
	if not (force and force.valid) then
		return nil, nil, "Force not found: " .. tostring(selected_force_name)
	end
	local idx = tonumber(platform_index)
	if not idx then
		return nil, nil, "platform_index must be numeric"
	end
	local platform = force.platforms[idx]
	if platform and platform.valid and platform.index == idx then
		return platform, force, nil
	end
	return nil, force, "Platform index not found: " .. tostring(platform_index)
end

local function destination_hold(action, transfer_id, platform_index, force_name)
	if type(action) ~= "string" then
		return { success = false, error = "action is required" }
	end
	if type(transfer_id) ~= "string" or transfer_id == "" then
		return { success = false, error = "transfer_id is required" }
	end

	if action == "stage" then
		local platform, force, err = find_platform(platform_index, force_name)
		if err then return { success = false, error = err } end
		local ok, result = DestinationHold.stage(transfer_id, platform, force)
		if not ok then return { success = false, error = result } end
		return { success = true, hold = result }
	elseif action == "verify" then
		local ok, result, code = DestinationHold.verify(transfer_id)
		if not ok then return {success = false, error = result, code = code} end
		return {success = true, lineage = result.lineage, generation = result.generation,
			localCopy = result.lineage and PlatformLineage.local_copy(result.lineage, result.platform_index, transfer_id) or nil}
	elseif action == "go_live" then
		local passengers, staged_err = PassengerArrival.take_staged(transfer_id)
		if staged_err then return { success = false, error = staged_err } end
		local ok, result = DestinationHold.go_live(transfer_id, nil, passengers)
		if not ok then return { success = false, error = result } end
		local processed, process_err = pcall(PassengerArrival.process_connected)
		if not processed then log("[Passenger] arrival after go-live failed: " .. tostring(process_err)) end
		return { success = true, result = result }
	elseif action == "discard" then
		local ok, result = DestinationHold.discard(transfer_id)
		if not ok then return { success = false, error = result } end
		return { success = true, result = result }
	elseif action == "get" then
		return { success = true, hold = DestinationHold.get(transfer_id) }
	end

	return { success = false, error = "unknown action: " .. tostring(action) }
end

return destination_hold
