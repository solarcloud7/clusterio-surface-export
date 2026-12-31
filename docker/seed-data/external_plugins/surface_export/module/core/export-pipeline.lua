local Timing = require("modules/surface_export/utils/operation-timing")
local EntityScanner = require("modules/surface_export/export_scanners/entity-scanner")
local EntityHandlers = require("modules/surface_export/export_scanners/entity-handlers")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local FluidRegistry = require("modules/surface_export/export_scanners/fluid-registry")
local VersionCompat = require("modules/surface_export/utils/version-compat")
local Util = require("modules/surface_export/utils/util")
local GameUtils = require("modules/surface_export/utils/game-utils")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local TileScanner = require("modules/surface_export/export_scanners/tile_scanner")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ConstructionRequests = require("modules/surface_export/core/construction-requests")
local transfer_refusal = require("modules/surface_export/core/transfer-refusal")
local SourceCargoIntegrity = require("modules/surface_export/export_scanners/source-cargo-integrity")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local SourceRecovery = require("modules/surface_export/core/source-recovery")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")
local SourceBeltCargo = require("modules/surface_export/core/source-belt-cargo")
local attach_completion = require("modules/surface_export/core/export-completion")

local ExportPipeline = {}

local function sort_entities_for_placement(entities)
	local function get_priority(entity_or_data)
		local name = entity_or_data.name or ""
		local type_name = entity_or_data.type or ""

		if type_name == "straight-rail" or type_name == "curved-rail" then
			return 1
		end

		if type_name == "underground-belt" then
			return 2
		end

		if type_name == "pipe-to-ground" then
			return 4
		end

		return 5
	end

	local sorted = {}
	for _, entity in ipairs(entities) do
		table.insert(sorted, entity)
	end

	table.sort(sorted, function(a, b)
		local priority_a = get_priority(a)
		local priority_b = get_priority(b)

		if priority_a ~= priority_b then
			return priority_a < priority_b
		end

		if a.position and b.position then
			local pos_a = a.position
			local pos_b = b.position
			if pos_a.x ~= pos_b.x then
				return pos_a.x < pos_b.x
			end
			return pos_a.y < pos_b.y
		end

		return false
	end)

	return sorted
end

ExportPipeline.sort_entities_for_placement = sort_entities_for_placement

-- Everything the export will read, as the ship is in this tick.
local function list_ship(job, platform)
	Timing.start(job.job_id, "entity_collection", "execution", "preparation")
	local entities = job.surface.find_entities_filtered({})
	Timing.stop(job.job_id, "entity_collection")

	Timing.start(job.job_id, "entity_sorting", "execution", "preparation")
	entities = sort_entities_for_placement(entities)
	Timing.stop(job.job_id, "entity_sorting")

	Timing.start(job.job_id, "tile_scan", "execution", "preparation")
	local tiles = TileScanner.scan_surface(job.surface)
	Timing.stop(job.job_id, "tile_scan")
	log(string.format("[Export] Scanned %d tiles and %d entities from platform %s (sorted for placement, locked)", #tiles, #entities, platform.name))
	local creatures, first = 0, nil
	for _, entity in ipairs(entities) do
		if EntityScanner.is_creature(entity) then creatures, first = creatures + 1, first or entity.name end
	end
	if creatures > 0 then log(string.format("[Export] %d creatures on '%s' do not travel, such as %s", creatures, platform.name, first)) end

	job.entities, job.total_entities, job.current_index = entities, #entities, 0
	job.entities_complete, job.belt_entities, job.circuit_entities, job.heat_entities = nil, {}, nil, nil
	job.fluid_registry = FluidRegistry.new()
	job.census = SourceCargoIntegrity.new(job.fluid_registry)
	job.listed_tick = game.tick
	local data = job.export_data
	data.tick, data.timestamp = game.tick, Util.format_timestamp(game.tick)
	data.tiles, data.entities = tiles, {}
	data.stats = {entity_count = #entities, tile_count = #tiles}
end

-- The hub of a locked ship still places what was planned. A machine placed while the ship was read is not in its list,
-- so read again. Each attempt reads twice as much per tick. Once the whole ship fits into one tick, it is listed and
-- read in this one and the export goes on at once, so nothing can come between, however busy the hub is.
local function read_again(job, batch_size)
	local platform = game.forces[job.force_name].platforms[job.platform_index]
	local lock = SurfaceLock.get_lock_data(job.platform_index)
	if (lock and lock.hub_built_tick or -1) < (job.listed_tick or 0) then return false end
	local requests, err = ConstructionRequests.capture(platform.hub)
	if not requests and job.destination_instance_id then
		job.census.flag_error = err
		return false
	elseif not requests then
		log("[Export] " .. tostring(err))
	end
	job.export_data.platform.construction_requests = requests
	job.read_speed = (job.read_speed or 1) * 2
	log(string.format("[Export] The hub of '%s' built something while the ship was read. Reading it again, %dx as fast", platform.name, job.read_speed))
	list_ship(job, platform)
	if batch_size * job.read_speed < job.total_entities then return true end
	job.entities_complete = Timing.scope(job.job_id, "entities", ExportPipeline.process_batch, job,
		function() return batch_size end, function() return false end)
	return false
end

function ExportPipeline.queue(platform_index, force_name, requester_name, destination_instance_id, gateway_target, clone_dest_name, operation_id, expected_uid, route_stop, purpose)
	if storage.source_recovery_ready ~= true then return nil, "Startup recovery is not ready" end
	storage.async_job_id_counter = storage.async_job_id_counter + 1
	local job_counter = storage.async_job_id_counter

	local force = game.forces[force_name]
	if not force or not force.platforms[platform_index] then
		log(string.format("[Export Queue] FAILED: Platform index %s not found for force '%s'", tostring(platform_index), force_name))
		return nil, "Platform not found"
	end

	local platform = force.platforms[platform_index]
	if not (platform.valid and platform.surface and platform.surface.valid) then return nil, "Platform surface not valid" end
	local uid = SourceRecovery.platform_uid(platform)
	if not uid or (expected_uid and expected_uid ~= uid) then return nil, "Source platform identity changed or is unavailable" end
	local refusal = destination_instance_id and transfer_refusal(platform)
	if refusal then return nil, refusal end

	local safe_name = platform.name:gsub("[^%w%-]", "-")

	local job_id = SourceRecovery.export_job_id(job_counter, safe_name)
	Timing.begin(job_id, "source-lua", nil, job_id)
	Timing.start(job_id, "preflight")

	log(string.format("[Export Queue] job_id=%s, platform_index=%s, force=%s, requester=%s, dest_instance_id=%s (type=%s)",
		job_id, tostring(platform_index), force_name, tostring(requester_name),
		tostring(destination_instance_id), type(destination_instance_id)))
	local surface = platform.surface

	if not GameUtils.platform_has_hub(platform) then
		Timing.finish(job_id, "failed")
		return nil, string.format(
			"Platform '%s' (index %d) has no hub — not a transferable platform",
			platform.name, platform_index)
	end
	if destination_instance_id then
		local crossing = GameUtils.cross_surface_linked_belts(surface)
		if crossing > 0 then
			Timing.finish(job_id, "failed")
			return nil, string.format(
				"Platform '%s' has %d linked belt(s) connected to another surface; items would keep crossing while it transfers, so disconnect them first",
				platform.name, crossing)
		end
	end
	local resolution = purpose == "resolution"
	local held_lock = SurfaceLock.get_lock_data(platform_index)
	if not resolution and type(held_lock) == "table" and held_lock.cleared_belts then
		Timing.finish(job_id, "failed")
		return nil, string.format(
			"Platform '%s' has belt cargo held by another transfer (%s); its belts are empty until that transfer finishes or /belt-cargo resolves it",
			platform.name, SourceBeltCargo.describe(held_lock.cleared_belts))
	end
	local lineage, lineage_generation, lineage_err
	if resolution then
		lineage, lineage_generation = PlatformLineage.get(platform)
	else
		lineage, lineage_generation, lineage_err = PlatformLineage.for_export(platform, destination_instance_id and true or false)
	end
	if lineage_err then
		Timing.finish(job_id, "failed")
		return nil, lineage_err
	end

	local construction_requests, read_error = ConstructionRequests.capture(platform.hub)
	if not construction_requests then
		if destination_instance_id then
			Timing.finish(job_id, "failed")
			return nil, read_error
		end
		log("[Export] " .. tostring(read_error))
	end
	local lock_opts = {
		kind = (destination_instance_id or resolution) and "transfer" or "export",
		job_id = job_id,
		expires_tick = game.tick + SurfaceLock.DEFAULT_TRANSFER_LOCK_TTL_TICKS,
	}

	Timing.stop(job_id, "preflight")
	Timing.start(job_id, "locking")
	local lock_success, lock_err = SurfaceLock.lock_platform(platform, force, lock_opts)
	Timing.stop(job_id, "locking")
	if not lock_success then
		if lock_err ~= "Platform already locked" then
			Timing.fail(job_id, "locking")
			Timing.finish(job_id, "failed")
			return nil, "Failed to lock platform: " .. (lock_err or "unknown error")
		end
		log(string.format("[Export] Platform %s was already locked, continuing with export", platform.name))
	else
		log(string.format("[Export] Locked platform %s for stable export...", platform.name))
	end
	Timing.start(job_id, "preparation")

	local lock = SurfaceLock.get_lock_data(platform_index) or {}
	local paused = lock.original_paused
	if paused == nil then paused = platform.paused == true end -- a lock of an older version did not pause the ship

	Timing.start(job_id, "schedule_capture", "execution", "preparation")
	local platform_schedule, schedule_err = PlatformSchedule.capture(platform, platform.hub)
	Timing.stop(job_id, "schedule_capture")
	if not platform_schedule then
		Timing.fail(job_id, "schedule_capture")
		Timing.scope(job_id, "source_unlock", SurfaceLock.unlock_platform, platform.index, nil, nil, nil, job_id)
		Timing.finish(job_id, "failed")
		return nil, "Failed to capture platform schedule: " .. tostring(schedule_err)
	end
	local schedule_summary = PlatformSchedule.summarize(platform_schedule)
	log(string.format("[Export] Captured platform schedule: records=%d, interrupts=%d, group=%s",
		schedule_summary.record_count,
		schedule_summary.interrupt_count,
		tostring(schedule_summary.group)))

	local job = {
		type = "export",
		job_id = job_id,
		platform_index = platform_index,
		platform_uid = uid,
		platform_name = platform.name,
		force_name = force_name,
		requester = requester_name,
		destination_instance_id = destination_instance_id,
		operation_id = operation_id,
		purpose = purpose,
		clone_dest_name = clone_dest_name,
		started_tick = game.tick,
		surface = surface,
		export_data = {
			schema_version = VersionCompat.PAYLOAD_SCHEMA_VERSION,
			factorio_version = script.active_mods.base,
			platform_name = platform.name,
			platform_uid = uid,
			lineage = lineage,
			generation = lineage_generation,
			purpose = purpose,
			platform = {
				force = force_name,
				paused = paused,
				waited_ticks = lock.waited,
				ignore_surface_conditions = surface.ignore_surface_conditions,
				schedule = platform_schedule,
				construction_requests = construction_requests,
				gateway_target = gateway_target,
				route_stop = route_stop,
			},
		}
	}
	list_ship(job, platform)
	storage.async_jobs[job_id] = job
	Timing.stop(job_id, "preparation")
	Timing.start(job_id, "scheduler_wait", "wait")
	return job_id
end

function ExportPipeline.process_batch(job, get_batch_size, should_show_progress)
	Timing.stop(job.job_id, "scheduler_wait")
	local batch_size = get_batch_size() * (job.read_speed or 1)
	local start_index = job.current_index + 1
	local end_index = math.min(start_index + batch_size - 1, job.total_entities)

	local lock = SurfaceLock.get_lock_data(job.platform_index)
	job.census.burner_heat = lock and lock.burner_heat
	EntityHandlers.burner_heat = job.census.burner_heat
	EntityHandlers.skip_belt_items = true
	InventoryScanner.fluid_registry = job.fluid_registry
	local batch_ok, batch_err = pcall(function()
		for i = start_index, end_index do
			local entity = job.entities[i]
			local closed = lock and entity.valid and entity.type == "space-platform-hub" and lock.hub_closed
			if closed then GameUtils.open_hub(entity, closed) end
			if EntityScanner.is_exportable_entity(entity) then
				local entity_data = EntityScanner.serialize_entity(entity)
				if entity_data then
					-- An earlier transfer of this ship may have turned the setting off while it holds the lock.
					local saved = lock and lock.circuits and lock.circuits[entity.unit_number or 0]
					if saved and saved.recipe then entity_data.control_behavior.circuit_set_recipe = true end
					table.insert(job.export_data.entities, entity_data)

					local category = Util.get_entity_category(entity)
					if CircuitMemory.remembers(entity.type) or CircuitMemory.takes_recipe(entity_data) then
						job.circuit_entities = job.circuit_entities or {}
						job.circuit_entities[#job.export_data.entities] = entity
					end
					if (entity_data.specific_data or {}).temperature then
						job.heat_entities = job.heat_entities or {}
						job.heat_entities[#job.export_data.entities] = entity
					end
					if GameUtils.BELT_ENTITY_TYPES[category] then
						local serialized_index = #job.export_data.entities
						job.belt_entities[serialized_index] = entity
					else
						SourceCargoIntegrity.record(job.census, entity, entity_data)
					end
				end
			end
			if closed then GameUtils.close_hub(entity) end
		end
	end)
	EntityHandlers.skip_belt_items = false
	EntityHandlers.burner_heat = nil
	InventoryScanner.fluid_registry = nil
	if not batch_ok then
		-- A pipe the hub placed can join what was read apart. Then the ship is read again anyway.
		if game.tick == job.listed_tick or (lock and lock.hub_built_tick or -1) < job.listed_tick then error(batch_err) end
		return true
	end

	job.current_index = end_index

	if should_show_progress() and end_index % (batch_size * 10) == 0 then
		local progress = math.floor((end_index / job.total_entities) * 100)
		log(string.format("[Export %s] Progress: %d%% (%d/%d entities)",
			job.platform_name, progress, end_index, job.total_entities))
	end

	return job.current_index >= job.total_entities
end

function ExportPipeline.interrupt(job, err)
	-- Do not replay capture, cache writes or publication after partial execution.
	job.completion_interrupted = {error = tostring(err), tick = game.tick}
	local result = (storage.async_job_results or {})[job.job_id]
	if result then result.status, result.complete, result.error = "interrupted", false, tostring(err) end
	Timing.finish(job.job_id, "interrupted")
end

attach_completion(ExportPipeline, read_again)

return ExportPipeline
