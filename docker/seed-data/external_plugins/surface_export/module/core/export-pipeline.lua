local Timing = require("modules/surface_export/utils/operation-timing")
local EntityScanner = require("modules/surface_export/export_scanners/entity-scanner")
local EntityHandlers = require("modules/surface_export/export_scanners/entity-handlers")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local FluidRegistry = require("modules/surface_export/export_scanners/fluid-registry")
local VersionCompat = require("modules/surface_export/utils/version-compat")
local Verification = require("modules/surface_export/validators/verification")
local BeltRestoration = require("modules/surface_export/import_phases/belt_restoration")
local Util = require("modules/surface_export/utils/util")
local GameUtils = require("modules/surface_export/utils/game-utils")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local TileScanner = require("modules/surface_export/export_scanners/tile_scanner")
local PayloadEncoder = require("modules/surface_export/utils/payload-encoder")
local SectionCodec = require("modules/surface_export/utils/section-codec")
local DebugExport = require("modules/surface_export/utils/debug-export")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ConstructionRequests = require("modules/surface_export/core/construction-requests")
local clusterio_api = require("modules/clusterio/api")
local PhaseProfiler = require("modules/surface_export/utils/phase-profiler")
local TransactionHistory = require("modules/surface_export/utils/transaction-history")
local JobResults = require("modules/surface_export/core/job-results")
-- Saved job.census fields and census_* event keys remain compatible with retained jobs/logs.
local SourceCargoIntegrity = require("modules/surface_export/export_scanners/source-cargo-integrity")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local BlueprintDiff = require("modules/surface_export/export_scanners/blueprint-diff")
local ExportCache = require("modules/surface_export/utils/export-cache")
local ImportPipeline = require("modules/surface_export/core/import-pipeline")

local SourceRecovery = require("modules/surface_export/core/source-recovery")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")
local SourceBeltCargo = require("modules/surface_export/core/source-belt-cargo")
local ExportPipeline = {}

local function maybe_inject_census_omission(entity_data)
	local cfg = storage.surface_export_config
	if not (cfg and cfg.debug_mode and cfg.test_force_census_omission) then return end
	local invs = entity_data and entity_data.specific_data and entity_data.specific_data.inventories
	if not invs then return end
	for _, inv in ipairs(invs) do
		if inv.items and #inv.items > 0 then
			local removed = table.remove(inv.items, 1)
			cfg.test_force_census_omission = nil
			log(string.format(
				"[Cargo integrity][test hook] test_force_census_omission dropped serialized stack '%s' x%d from entity_id=%s",
				tostring(removed and removed.name),
				tonumber(removed and removed.count) or 0,
				tostring(entity_data.entity_id)))
			return
		end
	end
end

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

local function handle_pending_file_write(export_id)
	if not storage.pending_file_writes or not storage.pending_file_writes[export_id] then
		return
	end

	Timing.start(export_id, "file_output")
	local file_request = storage.pending_file_writes[export_id]
	local filename = file_request.filename

	if not filename then
		filename = string.format("platform_exports/%s.json", export_id)
	end

	local export_entry = storage.platform_exports[export_id]
	if export_entry then
		local json_string = export_entry.json_string
		if not json_string then
			json_string = Util.encode_json_compat(export_entry)
		end

		if json_string then
			local wrote_ok, write_err = Util.write_file_compat(filename, json_string, false)
			if wrote_ok then
				log(string.format("[Export] File written: %s (%d bytes)", filename, #json_string))
			else
				log(string.format("[Export ERROR] write_file failed for %s: %s", filename, tostring(write_err)))
			end
		else
			log(string.format("[Export ERROR] Failed to serialize export for file write: %s", export_id))
		end
	end

	Timing.stop(export_id, "file_output")
	storage.pending_file_writes[export_id] = nil
end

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

	job.entities, job.total_entities, job.current_index = entities, #entities, 0
	job.entities_complete, job.belt_entities, job.circuit_entities = nil, {}, nil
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
	if job.destination_instance_id then
		local requests, err = ConstructionRequests.capture(platform.hub)
		if not requests then
			job.census.flag_error = err
			return false
		end
		job.export_data.platform.construction_requests = requests
	end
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


	local construction_requests
	if destination_instance_id then
		local read_error
		construction_requests, read_error = ConstructionRequests.capture(platform.hub)
		if not construction_requests then
			Timing.finish(job_id, "failed")
			return nil, read_error
		end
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
				paused = platform.paused == true,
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
	PhaseProfiler.init(job_id, {"completion", "total"})
	PhaseProfiler.start(job_id, "total")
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
					maybe_inject_census_omission(entity_data)

					table.insert(job.export_data.entities, entity_data)

					local category = Util.get_entity_category(entity)
					if CircuitMemory.remembers(entity.type) or CircuitMemory.takes_recipe(entity_data) then
						job.circuit_entities = job.circuit_entities or {}
						job.circuit_entities[#job.export_data.entities] = entity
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

local function capture_belts_atomically(job)
	Timing.start(job.job_id, "belt_capture")
	local belt_scan_count = 0
	local belt_item_total = 0
	local belt_pairs = {}
	for serialized_index, live_entity in pairs(job.belt_entities or {}) do
		if live_entity and live_entity.valid then
			local belt_items = InventoryScanner.extract_belt_items(live_entity)
			local entity_data = job.export_data.entities[serialized_index]
			if entity_data then
				belt_pairs[#belt_pairs + 1] = { entity = live_entity, id = entity_data.entity_id }
				entity_data.specific_data = entity_data.specific_data or {}
				entity_data.specific_data.items = belt_items
				SourceCargoIntegrity.record(job.census, live_entity, entity_data)
				belt_scan_count = belt_scan_count + 1
				for _, line_data in ipairs(belt_items) do
					for _ in ipairs(line_data.items or {}) do
						belt_item_total = belt_item_total + 1
					end
				end
			end
		else
			log(string.format("[Belt Scan] WARNING: Belt entity at index %d became invalid before atomic scan",
				serialized_index))
		end
	end
	log(string.format("[Export] Atomic belt scan: %d belts scanned, %d item stacks captured (single tick)",
		belt_scan_count, belt_item_total))
	if #belt_pairs > 0 then
		local sg_ok, side_groups = pcall(BeltRestoration.capture_side_groups, belt_pairs)
		if sg_ok and side_groups then
			job.export_data.belt_side_groups = side_groups
			log(string.format("[Export] Belt side partition: %d side groups captured (same tick)", #side_groups))
		elseif not sg_ok then
			if job.destination_instance_id then error("Belt metadata unavailable: " .. tostring(side_groups), 0) end
			log("[Export] WARNING: capture_side_groups threw: " .. tostring(side_groups)
				.. " — payload carries NO side partition; a belt-bearing import will REFUSE it (no legacy fallback exists)")
		end
	end
	Timing.stop(job.job_id, "belt_capture")
	return belt_scan_count, belt_item_total
end

-- All in one tick, so a loop of several combinators is saved in a state it really had.
-- keep: the lock's own table when the belts are about to be emptied. Machines then stop taking their recipe
-- from the circuit. Without it the belts may be empty already, and what the lock holds is older and right.
local function capture_circuit_outputs(job, keep)
	local earlier = not keep and (SurfaceLock.get_lock_data(job.platform_index) or {}).circuits or {}
	for index, entity in pairs(job.circuit_entities or {}) do
		local control = entity.valid and entity.get_control_behavior()
		if control and not CircuitMemory.remembers(entity.type) then
			if keep then
				keep[entity.unit_number] = CircuitMemory.recipe_item(entity)
				control.circuit_set_recipe = false
			end
		elseif control then
			local outputs = (earlier[entity.unit_number] or {}).outputs or CircuitMemory.read_outputs(entity)
			local record = job.export_data.entities[index]
			record.specific_data = record.specific_data or {}
			record.specific_data.output_signals = outputs
			if keep then keep[entity.unit_number] = { entity = entity, outputs = outputs } end
		end
	end
end

local function prepare_completion(job, staged_belts)
	PhaseProfiler.start(job.job_id, "completion")
	if not staged_belts then capture_circuit_outputs(job) end

	storage.platform_exports = storage.platform_exports or {}

	local belt_scan_count, belt_item_total
	if staged_belts then
		belt_scan_count, belt_item_total = staged_belts.belts, staged_belts.stacks
	else
		belt_scan_count, belt_item_total = capture_belts_atomically(job)
	end
	Timing.start(job.job_id, "verification_census")
	-- An export that an older version started has not read these yet.
	job.ground_items = job.ground_items or EntityScanner.scan_items_on_ground(job.surface)
	for _, ground_item in ipairs(job.ground_items) do
		table.insert(job.export_data.entities, ground_item)
	end
	log(string.format("[Export] Atomic ground-item scan: %d loose item stack(s) captured", #job.ground_items))

	job.export_data.fluid_segments = FluidRegistry.list(job.fluid_registry)

	local item_counts = Verification.count_all_items(job.export_data.entities)
	local fluid_counts = Verification.count_fluid_segments(job.export_data.fluid_segments)
	log(string.format("[Export] Generated verification from serialized data (%d item types, %d fluid types, %d fluid segments)",
		table_size(item_counts), table_size(fluid_counts), #job.export_data.fluid_segments))
	job.export_data.verification = {
		item_counts = item_counts,
		fluid_counts = fluid_counts,
	}
	if job.destination_instance_id then
		-- A peer must distinguish a measured empty set from a missing hub reading.
		job.export_data.verification.entity_flags = job.census.entity_flags or {}
	end

	job.census_verdict = SourceCargoIntegrity.verdict(job.census)
	if job.census_verdict.flagError then
		log("[Export] Required entity state could not be confirmed: " .. job.census_verdict.flagError)
	end
	ExportPipeline.run_blueprint_diff(job)
	ExportPipeline.report_property_findings(job)
	if job.purpose == "resolution" and not job.census_verdict.ok then
		-- The resolution owner will abandon the delete and restore the prior lock.
		storage.async_job_results[job.job_id] = {
			operation_id = job.operation_id, type = "export", job_id = job.job_id,
			status = "failed", complete = true, failed = true,
			error = job.census_verdict.flagError or "source_census_mismatch",
		}
		JobResults.prune(25)
		PhaseProfiler.discard(job.job_id)
		Timing.fail(job.job_id, "verification_census")
		Timing.finish(job.job_id, "failed")
		storage.async_jobs[job.job_id] = nil
		return
	elseif job.destination_instance_id then
		if not job.census_verdict.ok then
			ExportPipeline.abort_transfer_on_census_mismatch(job)
			return
		end
		DebugExport.export_census_pass(job.census_verdict, job.platform_name)
	else
		job.export_data.census_verdict = job.census_verdict
		if not job.census_verdict.ok then
			log(string.format(
				"[Cargo integrity][WARN] Source census MISMATCH on non-transfer export '%s': %d mismatch row(s) — exporting anyway (no source-delete risk)",
				job.platform_name, #job.census_verdict.mismatches))
		end
	end

	Timing.stop(job.job_id, "verification_census")
	Timing.start(job.job_id, "finalize_payload")
	local lock_data = storage.locked_platforms and storage.locked_platforms[job.platform_index]
	if lock_data and lock_data.frozen_states then
		-- The hub may still build machines while the payload is written.
		local states = {}
		for id, ran in pairs(lock_data.frozen_states) do states[id] = ran end
		job.export_data.frozen_states = states
		log(string.format("[Export] Including frozen_states for %d entities",
			lock_data.frozen_count or 0))
	end

	log(string.format("[Export] Before compression: has_verification=%s", tostring(job.export_data.verification ~= nil)))
	if job.export_data.verification then
		log(string.format("[Export] Verification has item_counts=%s, fluid_counts=%s",
			tostring(job.export_data.verification.item_counts ~= nil),
			tostring(job.export_data.verification.fluid_counts ~= nil)))
	end

	Timing.stop(job.job_id, "finalize_payload")
	job.completion_belt_scan_count = belt_scan_count
	job.completion_belt_item_total = belt_item_total
	job.completion_stage = "serialize"
end

local function publish_completion(job)
	local export_id = job.job_id
	local json_string = job.completion_json
	local belt_scan_count = job.completion_belt_scan_count
	local belt_item_total = job.completion_belt_item_total
	local compressed = not job.compressed_sections and Timing.scope(job.job_id, "compression", helpers.encode_string, json_string)
	Timing.start(job.job_id, "cache_output")

	if job.compressed_sections then
		ExportCache.record(export_id, {
			section_codec = SectionCodec.VERSION, section_count = #job.compressed_sections, sections = job.compressed_sections,
			platform_name = job.export_data.platform_name,
			platform_uid = job.export_data.platform_uid, force_name = job.force_name, tick = job.export_data.tick,
			lineage = job.export_data.lineage, generation = job.export_data.generation, purpose = job.export_data.purpose,
			timestamp = job.export_data.timestamp, stats = job.export_data.stats,
			verification = job.export_data.verification,
		})
	elseif compressed then
		ExportCache.record(export_id, {
			compressed = true,
			compression = "deflate",
			payload = compressed,
			platform_name = job.export_data.platform_name,
			platform_uid = job.export_data.platform_uid, force_name = job.force_name,
			lineage = job.export_data.lineage, generation = job.export_data.generation, purpose = job.export_data.purpose,
			tick = job.export_data.tick,
			timestamp = job.export_data.timestamp,
			stats = job.export_data.stats,
			verification = job.export_data.verification
		})
		log(string.format("[Compression] Export %s: %d bytes → %d bytes (%.1f%% reduction)",
			export_id, #json_string, #compressed, (1 - #compressed / #json_string) * 100))
		log(string.format("[Export] Stored verification: item_counts=%s, fluid_counts=%s",
			tostring(job.export_data.verification and job.export_data.verification.item_counts ~= nil),
			tostring(job.export_data.verification and job.export_data.verification.fluid_counts ~= nil)))
	else
		ExportCache.record(export_id, job.export_data)
		log(string.format("[Compression Warning] Failed to compress export %s, storing uncompressed", export_id))
	end

	Timing.stop(job.job_id, "cache_output")
	PhaseProfiler.stop(job.job_id, "completion")
	PhaseProfiler.stop(job.job_id, "total")

	local duration_ticks = game.tick - job.started_tick
	local uncompressed_bytes = #json_string
	local compressed_bytes = job.section_bytes or (compressed and #compressed or nil)
	local compression_reduction_pct = nil
	if compressed_bytes and uncompressed_bytes > 0 then
		compression_reduction_pct = math.floor(((1 - (compressed_bytes / uncompressed_bytes)) * 1000) + 0.5) / 10
	end
	local exported_tile_count = #(job.export_data.tiles or {})
	local export_schedule_summary = PlatformSchedule.summarize(
		job.export_data.platform and job.export_data.platform.schedule or nil
	)

	if job.destination_instance_id then
		Timing.scope(job.job_id, "diagnostic_output", DebugExport.export_source_platform, job.export_data, job.platform_name, json_string)
	end

	local message = string.format(
		"[Export Complete] %s (%d entities; %d ticks elapsed) - ID: %s",
		job.platform_name, job.total_entities, duration_ticks, export_id
	)
	log(message)

	if job.requester == "RCON" then
		rcon.print(string.format("EXPORT_COMPLETE:%s", export_id))
	end

	local perf = PhaseProfiler.get(job.job_id)
	if perf then
		local msg = {"", "[Perf] Export '", job.platform_name, "' (", job.total_entities, " entities):\n",
			"  Scheduling: ", duration_ticks, " ticks elapsed\n",
			"  Completion (belt+verify+compress): ", perf.completion}
		log(msg)
		log({"", "[Perf] Export '", job.platform_name, "' (", job.total_entities, " entities, ",
			duration_ticks, " ticks) WALL CLOCK total: ", perf.total})
		log({"", "[Perf] Export '", job.platform_name, "' completion phase (belt+verify+compress): ",
			perf.completion})
		
		TransactionHistory.record_export(job, perf)
		
		PhaseProfiler.discard(job.job_id)
	end

	local notification_error
	if clusterio_api and clusterio_api.send_json then
		local event_payload = {
			operation_id = job.operation_id,
			export_id = export_id,
			platform_name = job.platform_name,
			platform_index = job.platform_index,
			entity_count = job.total_entities,
			duration_ticks = duration_ticks,
			destination_instance_id = job.destination_instance_id,
			export_metrics = {
				async_export_ticks = duration_ticks,
				entity_count = job.total_entities,
				tile_count = exported_tile_count,
				atomic_belt_entities = belt_scan_count,
				atomic_belt_item_stacks = belt_item_total,
				uncompressed_bytes = uncompressed_bytes,
				compressed_bytes = compressed_bytes,
				compression_reduction_pct = compression_reduction_pct,
				schedule_record_count = export_schedule_summary.record_count,
				schedule_interrupt_count = export_schedule_summary.interrupt_count,
			},
		}

		if job.destination_instance_id then
			log(string.format("[send_json] Sending export notification: %s (%d entities) → transfer to instance %d",
				export_id, job.total_entities, job.destination_instance_id))
		else
			log(string.format("[send_json] Sending export notification: %s (%d entities)", export_id, job.total_entities))
		end
		local send_success, send_err = pcall(function()
			clusterio_api.send_json("surface_export_complete", event_payload)
		end)

		if send_success then
			log("[send_json] Export notification sent successfully")
		else
			notification_error = "Export notification failed: " .. tostring(send_err)
			log(string.format("[send_json ERROR] Failed to send notification: %s", tostring(send_err)))
		end
	else
		notification_error = "Export notification failed: Clusterio API unavailable"
		log("[WARN] clusterio_api not available, export notification not sent to plugin")
	end

	storage.async_job_results[job.job_id] = {
		operation_id = job.operation_id,
		status = notification_error and "failed" or "complete",
		error = notification_error,
		complete = true,
		type = "export",
		job_id = job.job_id,
		platform_name = job.platform_name,
		total_entities = job.total_entities,
		duration_ticks = duration_ticks,
		progress = 100,
		requester = job.requester
	}
	JobResults.prune(25)

	handle_pending_file_write(export_id)

	if not job.destination_instance_id and job.purpose ~= "resolution" then
		local unlock_success = Timing.scope(job.job_id, "source_unlock", SurfaceLock.unlock_platform, job.platform_index, nil, nil, nil, job.job_id)
		if unlock_success then
			log(string.format("[Export] Platform %s unlocked - machines reactivated", job.platform_name))
			if clusterio_api and clusterio_api.send_json then
				GameUtils.pcall_warn("[ExportPipeline] send_json surface_platform_state_changed", function()
					clusterio_api.send_json("surface_platform_state_changed", {
						platform_name = job.platform_name,
						force_name = job.force_name,
					})
				end)
			end
		end
	else
		log(string.format("[Export] Skipping unlock for transfer - platform %s will be deleted", job.platform_name))
	end

	ExportCache.prune_to_configured_cap()

	if job.clone_dest_name then
		job.export_data.platform_name = job.clone_dest_name
		local import_job_id, import_err = ImportPipeline.queue(job.export_data, job.clone_dest_name, job.force_name, "clone")
		storage.async_job_results[job.job_id].clone_import_job_id = import_job_id
		storage.async_job_results[job.job_id].clone_import_error = import_err
		if import_job_id then
			log(string.format("[Clone Platform] Import queued from completed export %s: job=%s, platform='%s'",
				export_id, import_job_id, job.clone_dest_name))
		else
			log(string.format("[Clone Platform] FAILED to queue import for '%s': %s",
				job.clone_dest_name, tostring(import_err)))
		end
	end

	Timing.finish(job.job_id, "completed")
	storage.async_jobs[job.job_id] = nil
end

function ExportPipeline.interrupt(job, err)
	-- Do not replay capture, cache writes or publication after partial execution.
	job.completion_interrupted = {error = tostring(err), tick = game.tick}
	local result = (storage.async_job_results or {})[job.job_id]
	if result then result.status, result.complete, result.error = "interrupted", false, tostring(err) end
	Timing.finish(job.job_id, "interrupted")
end

local function belts_staggered(job)
	if job.destination_instance_id == nil or next(job.belt_entities or {}) == nil then return false end
	if not SourceBeltCargo.owning_lock(job) then return false end
	return true
end

local function refuse_unread(job)
	job.census_verdict = SourceCargoIntegrity.verdict(job.census)
	log("[Export] Required entity state could not be confirmed: " .. job.census.flag_error)
	ExportPipeline.abort_transfer_on_census_mismatch(job)
end

function ExportPipeline.complete(job, batch_size)
	if job.completion_stage == nil then
		if read_again(job, batch_size) then return end
		-- Before the belts, which take several ticks. The hub may pick these up meanwhile.
		job.ground_items = Timing.scope(job.job_id, "ground_items", EntityScanner.scan_items_on_ground, job.surface)
		if job.destination_instance_id and job.census.flag_error then
			-- Refuse before staggered capture clears any live transport lines.
			refuse_unread(job)
		elseif belts_staggered(job) then
			Timing.start(job.job_id, "belt_capture")
			-- Circuits that read a belt react once it is emptied. A refusal gives the original these outputs back.
			local lock = SourceBeltCargo.owning_lock(job)
			lock.circuits = {}
			capture_circuit_outputs(job, lock.circuits)
			local ok, err = pcall(SourceBeltCargo.begin, job)
			Timing.stop(job.job_id, "belt_capture")
			if not ok then
				Timing.fail(job.job_id, "belt_capture")
				error(err, 0)
			end
			job.completion_stage = "belt_capture"
		else
			prepare_completion(job)
		end
	elseif job.completion_stage == "belt_capture" then
		Timing.start(job.job_id, "belt_capture")
		local ok, done = pcall(SourceBeltCargo.step, job, SourceBeltCargo.budget())
		if not ok then
			Timing.stop(job.job_id, "belt_capture")
			Timing.fail(job.job_id, "belt_capture")
			error(done, 0)
		end
		local stats = nil
		if done then
			local finished, result = pcall(SourceBeltCargo.finish, job)
			if not finished then
				Timing.stop(job.job_id, "belt_capture")
				Timing.fail(job.job_id, "belt_capture")
				error(result, 0)
			end
			stats = result
		end
		Timing.stop(job.job_id, "belt_capture")
		if stats and ((SurfaceLock.get_lock_data(job.platform_index) or {}).hub_belt_tick or -1) >= job.belt_capture.started_tick then
			job.census.flag_error = "The hub built a belt while the ship's belts were being read. Send the ship again."
			refuse_unread(job)
		elseif stats then prepare_completion(job, stats) end
	elseif job.completion_stage == "serialize" then
		-- Opt-in transfer transport; file exports and clones retain the stored format.
		if job.section_cursor or (job.section_transport == nil and job.destination_instance_id
			and storage.surface_export_config and storage.surface_export_config.sectioned_codec) then
			job.section_transport = true
			local result = Timing.scope(job.job_id, "serialization", SectionCodec.encode_step, job, batch_size)
			if result then
				job.completion_json, job.sections = result.json, result.frames
				job.completion_stage = result.frames and "compress_sections" or "publish"
				if result.fallback then log("[Section codec] Legacy fallback: " .. result.fallback) end
			end
		else
			job.completion_json = Timing.scope(job.job_id, "serialization", PayloadEncoder.process, job, batch_size)
			if job.completion_json then job.completion_stage = "publish" end
		end
	elseif job.completion_stage == "compress_sections" then
		job.compressed_sections = job.compressed_sections or {}
		local index = #job.compressed_sections + 1
		local compressed = Timing.scope(job.job_id, "compression", helpers.encode_string, job.sections[index])
		assert(compressed, "Section compression failed")
		job.compressed_sections[index] = compressed
		job.section_bytes = (job.section_bytes or 0) + #compressed
		if index == #job.sections then
			job.sections = nil
			job.completion_stage = "publish"
		end
	elseif job.completion_stage == "publish" then
		publish_completion(job)
	else
		error("Unknown export completion stage: " .. tostring(job.completion_stage))
	end
end

function ExportPipeline.run_blueprint_diff(job)
	local force = game.forces[job.force_name]
	local platform = force and force.platforms[job.platform_index]
	local surface = platform and platform.surface
	if not (surface and surface.valid) then
		log(string.format("[BlueprintDiff] no surface for '%s' — property diff skipped", tostring(job.platform_name)))
		return
	end

	local by_id = {}
	for _, entity_data in ipairs(job.export_data.entities or {}) do
		if entity_data.entity_id ~= nil then
			by_id[entity_data.entity_id] = entity_data
		end
	end

	local result, err = BlueprintDiff.scan(surface, force, by_id)
	if not result then
		log(string.format("[BlueprintDiff] status=UNAVAILABLE for '%s': %s — no property comparison was made; "
			.. "this is NOT a clean bill of health. Transfer unaffected.",
			tostring(job.platform_name), tostring(err)))
		job.export_data.blueprint_diff = { status = "UNAVAILABLE", error = tostring(err) }
		return
	end

	job.export_data.blueprint_diff = {
		status = result.status,
		blueprint_entity_count = result.blueprint_entity_count,
		unpaired_entity_count = result.unpaired_entity_count,
	}
	log({ "", string.format("[BlueprintDiff] status=%s '%s': compared %d blueprint entities, %d unpaired, elapsed ",
		result.status, tostring(job.platform_name), result.blueprint_entity_count, result.unpaired_entity_count),
		result.profiler })
	if result.status == "UNKNOWN" then
		log(string.format("[BlueprintDiff][WARN] status=UNKNOWN for '%s': %d blueprint entities could not be paired "
			.. "to serialized data, so their properties were compared against NOTHING. Zero findings here does not "
			.. "mean zero loss.", tostring(job.platform_name), result.unpaired_entity_count))
	end
	local verdict = job.census_verdict or {}
	verdict.property_findings = verdict.property_findings or {}
	for _, finding in ipairs(result.findings) do
		verdict.property_findings[#verdict.property_findings + 1] = finding
	end
	job.census_verdict = verdict
end

function ExportPipeline.report_property_findings(job)
	local findings = (job.census_verdict or {}).property_findings or {}
	job.export_data.property_findings = findings
	if #findings == 0 then
		return
	end
	local by_property = {}
	for _, finding in ipairs(findings) do
		local key = finding.property .. ":" .. finding.kind
		by_property[key] = (by_property[key] or 0) + 1
	end
	local parts = {}
	for key, count in pairs(by_property) do
		parts[#parts + 1] = key .. "=" .. count
	end
	table.sort(parts)
	log(string.format(
		"[PropertyCensus][WARN] '%s': %d property finding(s) — %s. The transfer is NOT blocked: "
		.. "items and fluids are exact, but this entity state did not reach the payload intact.",
		job.platform_name, #findings, table.concat(parts, " ")))
	for _, finding in ipairs(findings) do
		log(string.format("[PropertyCensus][WARN]   %s %s on %s @%s,%s live=%s serialized=%s",
			finding.kind, finding.property, finding.entity_name,
			finding.position.x, finding.position.y,
			tostring(finding.live), tostring(finding.serialized)))
	end
end

function ExportPipeline.abort_transfer_on_census_mismatch(job)
	Timing.fail(job.job_id, "verification_census")
	local verdict = job.census_verdict or { mismatches = {}, totals = {} }
	local mismatch_count = #(verdict.mismatches or {})
	local safe_name = string.gsub(job.platform_name or "unknown", "[^%w_-]", "_")
	local filename = string.format("census_%s_%d.json", safe_name, game.tick)

	local bundle = {
		reason = "source_census_mismatch",
		platform_name = job.platform_name,
		platform_index = job.platform_index,
		destination_instance_id = job.destination_instance_id,
		gate_tick = game.tick,
		started_tick = job.started_tick,
		verdict_ok = verdict.ok,
		mismatch_count = mismatch_count,
		mismatches = verdict.mismatches,
		measurementAvailable = verdict.measurementAvailable,
		measurementErrors = verdict.measurementErrors,
		flagError = verdict.flagError,
		totals = verdict.totals,
	}
	Timing.start(job.job_id, "failure_diagnostics")
	local written = DebugExport.write_failure_black_box(filename, bundle)
	Timing.stop(job.job_id, "failure_diagnostics")

	GameUtils.pcall_warn("[Transfer] Abort notice failed", function()
		game.print(string.format("Platform '%s' aborted transfer: %s", job.platform_name,
			verdict.flagError or "source cargo mismatched or could not be measured."), {1, 0.3, 0})
	end)

	Timing.start(job.job_id, "source_unlock")
	local unlock_success, unlock_err = SurfaceLock.unlock_platform(job.platform_index, nil, nil, nil, job.job_id)
	Timing.stop(job.job_id, "source_unlock")
	log(string.format(
		"[Cargo integrity][ABORT] Transfer export '%s' ABORTED — source cargo integrity failure: %d row(s); destination NOT contacted; %s. Bundle=%s",
		job.platform_name, mismatch_count,
		unlock_success and "source unlocked and preserved" or ("source remains protected: " .. tostring(unlock_err)),
		tostring(written)))
	if unlock_success and clusterio_api and clusterio_api.send_json then
		GameUtils.pcall_warn("[ExportPipeline] send_json surface_platform_state_changed (census abort)", function()
			clusterio_api.send_json("surface_platform_state_changed", {
				platform_name = job.platform_name,
				force_name = job.force_name,
			})
		end)
	end

	if clusterio_api and clusterio_api.send_json then
		GameUtils.pcall_warn("[ExportPipeline] send_json surface_export_complete (census abort)", function()
			clusterio_api.send_json("surface_export_complete", {
				export_id = "export_failed_census_" .. safe_name,
				platform_name = job.platform_name,
				platform_index = job.platform_index,
				destination_instance_id = job.destination_instance_id,
				census_failure = true,
				census_mismatch_count = mismatch_count,
				failure_black_box = written,
			})
		end)
	end

	if job.requester == "RCON" then
		rcon.print(string.format("EXPORT_FAILED:census_mismatch:%s", job.platform_name))
	end

	storage.async_job_results[job.job_id] = {
		operation_id = job.operation_id,
		status = "failed",
		complete = true,
		failed = true,
		type = "export",
		job_id = job.job_id,
		platform_name = job.platform_name,
		error = verdict.flagError or "source_census_mismatch",
		census_mismatch_count = mismatch_count,
		requester = job.requester,
	}
	JobResults.prune(25)

	PhaseProfiler.discard(job.job_id)
	Timing.finish(job.job_id, "failed")
	storage.async_jobs[job.job_id] = nil
end

return ExportPipeline
