local GameUtils = require("modules/surface_export/utils/game-utils")
local ArrivalWarnings = require("modules/surface_export/core/arrival-warnings")
local RouteAlerts = require("modules/surface_export/core/route-alerts")
local Gateway = require("modules/surface_export/core/gateway")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local Receipts = require("modules/surface_export/utils/transfer-receipts")
local platform_identity = require("modules/surface_export/utils/platform-identity")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")
local ShipWait = require("modules/surface_export/utils/ship-wait")

local DestinationHold = {}

local function ensure_storage()
	storage.destination_holds = storage.destination_holds or {}
	return storage.destination_holds
end

local function entity_key(entity)
	if entity.unit_number then return tostring(entity.unit_number) end
	return GameUtils.make_stable_id(entity)
end

local function has_location(record)
	return type(record.force_name) == "string" and record.force_name ~= ""
		and type(record.platform_index) == "number" and record.platform_index > 0
		and record.platform_index % 1 == 0
end

local function find_platform(force, platform_index)
	if not (force and force.valid and platform_index) then return nil end
	platform_index = tonumber(platform_index)
	if not platform_index then return nil end
	local platform = force.platforms[platform_index]
	if platform and platform.valid and platform.index == platform_index then
		return platform
	end
	return nil
end

local function capture_and_deactivate(surface, active_states)
	active_states = active_states or {}
	local deactivated = 0
	for _, entity in pairs(surface.find_entities_filtered({})) do
		if entity.valid and GameUtils.ACTIVATABLE_ENTITY_TYPES[entity.type] then
			local enabled = GameUtils.script_enabled(entity)
			active_states[entity_key(entity)] = enabled
			if enabled then
				entity.disabled_by_script = true
				deactivated = deactivated + 1
			end
		end
	end
	return deactivated
end

local function restore_active_states(surface, active_states)
	local restored = 0
	local kept_inactive = 0
	active_states = active_states or {}
	for _, entity in pairs(surface.find_entities_filtered({})) do
		if entity.valid and GameUtils.ACTIVATABLE_ENTITY_TYPES[entity.type] then
			local was_active = active_states[entity_key(entity)]
			if was_active then
				if not entity.active then
					entity.disabled_by_script = false
					restored = restored + 1
				end
			-- A machine with no record was built from a ghost during the hold.
			elseif was_active == false then
				if entity.active then
					entity.disabled_by_script = true
				end
				kept_inactive = kept_inactive + 1
			end
		end
	end
	return restored, kept_inactive
end

local function matches(record, platform, job_id)
	return platform and platform.valid and platform.surface and platform.surface.valid
		and record.platform_index == platform.index and record.surface_index == platform.surface.index
		and type(record.platform_uid) == "string" and record.platform_uid ~= ""
		and record.platform_uid == platform_identity(platform)
		and type(record.job_id) == "string" and record.job_id ~= ""
		and (not job_id or record.job_id == job_id)
end

local function resolve_hold(transfer_id, job_id)
	local holds = ensure_storage()
	local hold = holds[transfer_id]
	if not hold then
		return nil, nil, nil, "No destination hold for transfer_id " .. tostring(transfer_id), "no_hold"
	end
	if not has_location(hold) then
		return hold, nil, nil, "Held platform location is unavailable", "hold_invalid"
	end
	local force = game.forces[hold.force_name]
	local platform = find_platform(force, hold.platform_index)
	if not (platform and platform.valid) then
		return hold, force, nil, "Held platform is missing", "hold_invalid"
	end
	if not matches(hold, platform, job_id) then
		return hold, force, platform, "Held platform or job identity changed or is unavailable", "hold_invalid"
	end
	return hold, force, platform, nil, nil
end

function DestinationHold.reconcile_legacy()
	local function reconcile(record, transfer_id)
		if record.platform_uid and record.job_id then return end
		local platform = has_location(record) and find_platform(game.forces[record.force_name], record.platform_index)
		local uid = platform and platform.valid and platform.surface and platform.surface.valid
			and platform_identity(platform)
		local owner
		for _, job in pairs(storage.async_jobs or {}) do
			if uid and type(job.job_id) == "string" and job.type == "import" and (job.transfer_id or ("interrupted:" .. job.job_id)) == transfer_id
				and job.target_platform == platform and job.target_surface == platform.surface
				and job.force_name == record.force_name then
				if owner then owner = nil; break end
				owner = job
			end
		end
		if uid and owner and record.surface_index == platform.surface.index
			and (not record.platform_uid or record.platform_uid == uid)
			and (not record.job_id or record.job_id == owner.job_id) then
			record.platform_uid, record.job_id = uid, owner.job_id
			record.identity_unverified = nil
		else
			if not record.identity_unverified then
				log("[DestinationHold] Legacy identity unavailable for " .. transfer_id .. "; manual reconciliation required")
			end
			record.identity_unverified = true
		end
	end
	for transfer_id, hold in pairs(ensure_storage()) do reconcile(hold, transfer_id) end
	local bucket = (storage.surface_export_transfer_receipts or {}).destination_live
	for transfer_id, receipt in pairs(bucket and bucket.records or {}) do reconcile(receipt, transfer_id) end
end

local function find_hub(surface)
	for _, entity in pairs(surface.find_entities_filtered({ name = "space-platform-hub" })) do
		if entity.valid then return entity end
	end
	return nil
end

local function restart_hub_deliveries(surface, hold)
	local hub = hold.hub_deliveries and find_hub(surface)
	if hub then GameUtils.restart_hub_deliveries(hub) end
end

local function find_hold_for_platform(holds, surface_index, platform_index, except_transfer_id)
	for other_transfer_id, hold in pairs(holds) do
		if other_transfer_id ~= except_transfer_id
			and hold.surface_index == surface_index
			and hold.platform_index == platform_index then
			return other_transfer_id, hold
		end
	end
	return nil, nil
end

function DestinationHold.stage(transfer_id, platform, force, fail_closed, preparation_visibility, job_id, carried)
	if type(transfer_id) ~= "string" or transfer_id == "" then
		return false, "transfer_id is required"
	end
	if not (platform and platform.valid) then
		return false, "platform is invalid"
	end
	force = force or platform.force
	if not (force and force.valid) then
		return false, "force is invalid"
	end
	local surface = platform.surface
	if not (surface and surface.valid) then
		return false, "platform surface is invalid"
	end

	local holds = ensure_storage()
	local uid = platform_identity(platform)
	if not uid then return false, "Destination platform identity is unavailable" end
	if carried ~= nil and not (type(carried) == "table" and PlatformLineage.valid(carried.lineage)
		and PlatformLineage.valid_generation(carried.generation) and carried.generation > 0) then
		return false, "Destination lineage is invalid"
	end
	job_id = job_id or transfer_id
	local existing = holds[transfer_id]
	if Receipts.get("destination_live", transfer_id) then
		return false, "Destination transfer already released"
	end
	if existing then
		if existing.preparation_failed then return false, "Previous destination preparation failed" end
		if existing.force_name == force.name and matches(existing, platform, job_id)
			and existing.lineage == (carried and carried.lineage) and existing.generation == (carried and carried.generation) then
			return true, existing
		end
		return false, "transfer_id already holds a different destination platform"
	end
	local other_transfer_id = find_hold_for_platform(holds, surface.index, platform.index, transfer_id)
	if other_transfer_id then
		return false, "platform is already held by transfer_id " .. tostring(other_transfer_id)
	end

	local original_hidden = force.get_surface_hidden(surface)
	local original_platform_hidden = platform.hidden
	if preparation_visibility then
		original_hidden = preparation_visibility.surface_hidden
		original_platform_hidden = preparation_visibility.platform_hidden
	end
	local original_paused = platform.paused == true
	local active_states = {}
	local deactivated = 0
	local pod_completion = { descending = 0, ascending = 0, items_recovered = 0 }
	local hold = {
		transfer_id = transfer_id, force_name = force.name, platform_index = platform.index,
		platform_name = platform.name, surface_index = surface.index,
		platform_uid = uid, job_id = job_id,
		lineage = carried and carried.lineage or nil, generation = carried and carried.generation or nil,
		original_hidden = original_hidden, original_platform_hidden = original_platform_hidden,
		original_paused = original_paused, active_states = active_states, held_tick = game.tick,
		preparation_failed = true,
	}
	if fail_closed then holds[transfer_id] = hold end
	local staged_ok, staged_err = pcall(function()
		platform.paused = true
		force.set_surface_hidden(surface, true)
		platform.hidden = true
		local hub = find_hub(surface)
		if hub then hold.hub_deliveries = GameUtils.stop_hub_deliveries(hub) end
		deactivated = capture_and_deactivate(surface, active_states)
		local descending, ascending, items_recovered = SurfaceLock.complete_cargo_pods(surface, hub)
		pod_completion = { descending = descending, ascending = ascending, items_recovered = items_recovered }
	end)
	if not staged_ok then
		log(string.format("[DestinationHold] stage failed for transfer %s on platform '%s': %s",
			transfer_id, platform.name, tostring(staged_err)))
		-- Production transfers retain the quarantine on a partial staging failure.
		-- Only a successful destination discard may release this failed hold.
		if fail_closed then return false, "Failed to stage destination hold: " .. tostring(staged_err) end
		local restore_ok, restore_err = pcall(function()
			restore_active_states(surface, active_states)
			restart_hub_deliveries(surface, hold)
			force.set_surface_hidden(surface, original_hidden == true)
			platform.hidden = original_platform_hidden
			platform.paused = original_paused == true
		end)
		if not restore_ok then
			log(string.format("[DestinationHold] stage rollback failed for transfer %s on platform '%s': %s",
				transfer_id, platform.name, tostring(restore_err)))
		end
		return false, "Failed to stage destination hold: " .. tostring(staged_err)
	end

	hold.preparation_failed = nil
	hold.deactivated_count = deactivated
	hold.pod_completion = pod_completion
	holds[transfer_id] = hold
	log(string.format("[DestinationHold] staged transfer %s on platform '%s' (idx=%s, surface=%s, deactivated=%d, pods=%d/%d, recovered=%d)",
		transfer_id, platform.name, tostring(platform.index), tostring(surface.index), deactivated,
		pod_completion.descending or 0, pod_completion.ascending or 0, pod_completion.items_recovered or 0))
	return true, hold
end

function DestinationHold.verify(transfer_id, job_id)
	local holds = ensure_storage()
	local receipt = Receipts.get("destination_live", transfer_id)
	if receipt then
		if holds[transfer_id] then return false, "Released transfer also has a hold", "released_invalid" end
		local released = has_location(receipt) and find_platform(game.forces[receipt.force_name], receipt.platform_index)
		if not matches(receipt, released, job_id) then
			return false, "Released destination is missing or has changed identity", "released_invalid"
		end
		return true, receipt
	end
	local hold, _, platform, err, code = resolve_hold(transfer_id, job_id)
	if err then return false, err, code end
	if hold.preparation_failed then return false, "Destination preparation did not finish", "hold_invalid" end
	if not platform.hidden then return false, "Destination hold visibility changed", "hold_invalid" end
	return true, hold
end

DestinationHold.BOARDING_OFFER_TICKS = 10 * 60 * 60

local function record_arrivals(transfer_id, hold, passengers)
	if type(passengers) ~= "table" then return 0 end
	storage.surface_export_arrivals = storage.surface_export_arrivals or {}
	local recorded = 0
	for _, entry in ipairs(passengers) do
		if type(entry) == "table" and type(entry.name) == "string" and entry.name ~= "" then
			local by_player = storage.surface_export_arrivals[entry.name] or {}
			storage.surface_export_arrivals[entry.name] = by_player
			if not by_player[transfer_id] then
				local items = {}
				for _, item in ipairs(type(entry.items) == "table" and entry.items or {}) do
					if type(item) == "table" and type(item.name) == "string" and type(item.count) == "number" then
						items[#items + 1] = item
					else
						log(string.format("[DestinationHold] dropped a malformed passenger item for '%s' in transfer %s: name=%s count=%s",
							entry.name, transfer_id, tostring(type(item) == "table" and item.name), tostring(type(item) == "table" and item.count)))
					end
				end
				by_player[transfer_id] = {
					transfer_id = transfer_id, force_name = hold.force_name,
					platform_index = hold.platform_index, surface_index = hold.surface_index,
					platform_uid = hold.platform_uid, items = items, created_tick = game.tick,
					boarding_expires_tick = game.tick + DestinationHold.BOARDING_OFFER_TICKS,
				}
				recorded = recorded + 1
			end
		end
	end
	return recorded
end

function DestinationHold.go_live(transfer_id, job_id, passengers)
	local verified, result = DestinationHold.verify(transfer_id, job_id)
	if not verified then return false, result end
	if Receipts.get("destination_live", transfer_id) then return true, result end
	local holds = ensure_storage()
	local hold, force, platform, err = resolve_hold(transfer_id, job_id)
	if err then return false, err end
	if hold.lineage then
		local recorded, record_err = PlatformLineage.record(platform, hold.lineage, hold.generation)
		if not recorded then return false, "Destination lineage could not be recorded: " .. tostring(record_err) end
	end
	local arrivals = record_arrivals(transfer_id, hold, passengers)
	local surface = platform.surface
	-- The original is gone, so what cannot be put back is reported and stops nothing.
	local warnings
	local function warn(code, machines)
		warnings = warnings or {}
		warnings[#warnings + 1] = ArrivalWarnings.new(code, machines)
		log(string.format("[DestinationHold] transfer %s: %s", transfer_id, warnings[#warnings].text))
	end
	-- The held platform kept charging or draining.
	local charged, _, uncharged = GameUtils.write_energy(hold.stored_energy or {})
	if not charged then warn("stored_charge", uncharged) end
	local restored, kept_inactive = restore_active_states(surface, hold.active_states)
	local delivering, delivery_error = pcall(restart_hub_deliveries, surface, hold)
	if not delivering then
		log("[DestinationHold] restarting hub deliveries: " .. tostring(delivery_error))
		warn("hub_deliveries")
	end
	-- The hold stopped the beacons, which cut the heat again. They run now and nothing has burned.
	local burning, _, cut = GameUtils.write_burner_heat(hold.burner_heat or {})
	if not burning then warn("burner_heat", cut) end
	local heated, _, cooled = GameUtils.write_temperature(hold.temperatures or {})
	if not heated then warn("heat", cooled) end
	force.set_surface_hidden(surface, hold.original_hidden == true)
	if hold.original_platform_hidden ~= nil then
		platform.hidden = hold.original_platform_hidden
	end
	platform.paused = hold.original_paused == true
	if hold.resume_route then
		local resumed, resume_error = pcall(function()
			platform.paused = false
			log(string.format("[Gateway] Route continues for '%s' toward record %s", platform.name, tostring(platform.get_schedule().current)))
		end)
		if not resumed then log("[Gateway] Route resume failed for '" .. platform.name .. "': " .. tostring(resume_error)) end
	elseif hold.route_hold then
		local alerted, alert_error = pcall(function()
			RouteAlerts.raise(platform, "held", "surfexp_gateway_hub", hold.route_hold_planet
				and {"", "holding at the Gateway: ", {"space-location-name." .. hold.route_hold_planet}, " is not on this server; edit the schedule and unpause it"}
				or {"", "holding at the Gateway: edit the schedule and unpause it"})
		end)
		if not alerted then log("[Gateway] Route hold alert failed: " .. tostring(alert_error)) end
	end
	local waiting, wait_error = pcall(ShipWait.restore, platform, hold.waited)
	if not waiting then
		log("[DestinationHold] restoring how long the ship has waited: " .. tostring(wait_error))
		warn("waited")
	end
	Receipts.put("destination_live", transfer_id, {
		platform_name = platform.name,
		transfer_id = transfer_id, platform_index = hold.platform_index,
		surface_index = hold.surface_index, force_name = hold.force_name, tick = game.tick,
		platform_uid = hold.platform_uid, job_id = hold.job_id,
		lineage = hold.lineage, generation = hold.generation, warnings = warnings,
	})
	holds[transfer_id] = nil
	log(string.format("[DestinationHold] go-live transfer %s on platform '%s' (restored=%d, kept_inactive=%d, passengers=%d)",
		transfer_id, platform.name, restored, kept_inactive, arrivals))
	local announced, announce_error = pcall(function()
		game.print(string.format("Platform '%s' arrived.", platform.name), {0, 1, 0})
	end)
	if not announced then log("[Transfer] Arrival notice failed: " .. tostring(announce_error)) end
	return true, {
		transfer_id = transfer_id,
		platform_name = platform.name,
		platform_index = platform.index,
		surface_index = surface.index,
		restored_count = restored,
		kept_inactive_count = kept_inactive,
		warnings = warnings,
	}
end

local function failed_cleanup_job(hold, platform)
	local job = hold and (storage.async_jobs or {})[hold.job_id]
	local result = hold and (storage.async_job_results or {})[hold.job_id]
	if not (job and job.type == "import" and job.completion_interrupted and not job.setup_cleanup
		and result and result.validation and result.validation.cleanup_failed
		and (job.transfer_id or ("interrupted:" .. job.job_id)) == hold.transfer_id) then return nil end
	if platform then
		if job.target_platform ~= platform or job.target_surface ~= platform.surface then return nil end
	elseif not (job.target_platform and not job.target_platform.valid
		and job.target_surface and not job.target_surface.valid) then return nil end
	return job.job_id
end

function DestinationHold.discard(transfer_id, job_id)
	local holds = ensure_storage()
	local held = holds[transfer_id]
	if held and job_id and held.job_id ~= job_id then return false, "Destination cleanup job identity changed" end
	local hold, _, platform, err = resolve_hold(transfer_id, job_id)
	if err then
		if err == "Held platform is missing" then
			local completed_job = failed_cleanup_job(hold)
			if completed_job then storage.async_jobs[completed_job] = nil end
			holds[transfer_id] = nil
			log(string.format("[DestinationHold] discard transfer %s: %s for platform '%s'; cleared hold",
				transfer_id, err, hold and hold.platform_name or "?"))
			return true, {
				transfer_id = transfer_id,
				platform_name = hold and hold.platform_name or nil,
				platform_index = hold and hold.platform_index or nil,
				surface_index = hold and hold.surface_index or nil,
				deleted = false,
				already_missing = (err == "Held platform is missing"),
			}
		end
		return false, err
	end
	local evacuated, evacuation = pcall(Gateway.evacuate_passengers, platform)
	if not evacuated then return false, "Destination evacuation failed: " .. tostring(evacuation) end
	if type(evacuation) ~= "table" or evacuation.success ~= true or evacuation.failures ~= 0 then
		return false, "Destination evacuation not confirmed: " .. tostring(type(evacuation) == "table" and evacuation.error or "passengers may remain aboard")
	end
	local completed_job = failed_cleanup_job(hold, platform)
	local deleted = GameUtils.delete_platform(platform)
	if not deleted then return false, "Held destination deletion was refused" end
	if completed_job then storage.async_jobs[completed_job] = nil end
	holds[transfer_id] = nil
	log(string.format("[DestinationHold] discarded transfer %s platform '%s' (deleted=%s)",
		transfer_id, hold.platform_name, tostring(deleted)))
	return true, {
		transfer_id = transfer_id,
		platform_name = hold.platform_name,
		platform_index = hold.platform_index,
		surface_index = hold.surface_index,
		deleted = deleted,
	}
end

function DestinationHold.get(transfer_id)
	return ensure_storage()[transfer_id]
end

return DestinationHold
