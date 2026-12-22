local Timing = require("modules/surface_export/utils/operation-timing")
local clusterio_api = require("modules/clusterio/api")
local Deserializer = require("modules/surface_export/core/deserializer")
local Util = require("modules/surface_export/utils/util")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ConstructionRequests = require("modules/surface_export/core/construction-requests")
local TileRestoration = require("modules/surface_export/import_phases/tile_restoration")
local PlatformHubMapping = require("modules/surface_export/import_phases/platform_hub_mapping")
local EntityCreation = require("modules/surface_export/import_phases/entity_creation")
local PhaseProfiler = require("modules/surface_export/utils/phase-profiler")
local PhaseRecorder = require("modules/surface_export/utils/phase-recorder")
local GameUtils = require("modules/surface_export/utils/game-utils")
local VersionCompat = require("modules/surface_export/utils/version-compat")
local Gateway = require("modules/surface_export/core/gateway")
local ImportTarget = require("modules/surface_export/core/import-target")
local ImportCompletion = require("modules/surface_export/core/import-completion")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local DestinationHold = require("modules/surface_export/core/destination-hold")
local JobResults = require("modules/surface_export/core/job-results")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")

local SectionCodec = require("modules/surface_export/utils/section-codec")
local ImportPipeline = {}

-- Only publish a refusal when no destination was created or cleanup was confirmed.
local function finish_setup_failure(job, reason)
	storage.async_jobs[job.job_id] = nil
	storage.async_job_results = storage.async_job_results or {}
	local validation = {success = false, failedStage = "setup", mismatchDetails = reason}
	local completion = {job_id = job.job_id, platform_name = job.platform_name, success = false,
		failed_stage = "setup", error = reason, validation = validation,
		operation_id = job.operation_id, transfer_id = job.transfer_id, source_instance_id = job.source_instance_id}
	storage.async_job_results[job.job_id] = {status = "failed", complete = true, type = "import",
		job_id = job.job_id, platform_name = job.platform_name, error = reason,
		operation_id = job.operation_id, transfer_id = job.transfer_id, validation = validation, completion = completion}
	JobResults.prune(25)
	PhaseProfiler.discard(job.job_id)
	Timing.finish(job.job_id, "failed")
	log("[Import] Setup failed before import for " .. job.job_id)
	if clusterio_api and clusterio_api.send_json then
		clusterio_api.send_json("surface_export_import_complete", completion)
	end
end

function ImportPipeline.process_setup_cleanup(job)
	local cleanup = job.setup_cleanup
	local startup_lock = SurfaceLock.get_lock_data(cleanup.platform_index)
	local cleanup_hold = DestinationHold.get(cleanup.hold_id)
	local legacy_hold = cleanup_hold and cleanup_hold.preparation_failed
		and cleanup_hold.job_id == nil and cleanup_hold.platform_uid == nil
	cleanup.attempts = (cleanup.attempts or 0) + 1
	cleanup.next_tick = game.tick + 60 * math.min(cleanup.attempts, 300)
	local ok, removed = pcall(function()
		local platform = job.target_platform
		local hold = DestinationHold.get(cleanup.hold_id)
		if hold and ((hold.job_id ~= job.job_id and not (legacy_hold and hold == cleanup_hold)) or hold.platform_index ~= cleanup.platform_index or hold.surface_index ~= cleanup.surface_index
			or hold.force_name ~= job.force_name) then
			error("Cleanup hold belongs to a different platform")
		end
		if not (platform and platform.valid) then
			if platform and legacy_hold then return true end
			if hold then return DestinationHold.discard(cleanup.hold_id, job.job_id) end
			return true
		end
		if not (platform.force and platform.force.valid and platform.force.name == job.force_name) then
			error("Cleanup platform force changed or is unavailable")
		end
		if platform.index ~= cleanup.platform_index or platform.surface ~= job.target_surface
			or not (platform.surface and platform.surface.valid)
			or platform.surface.index ~= cleanup.surface_index then error("Cleanup platform surface changed or is unavailable") end
		if not hold and cleanup.attempts > 1 then
			ImportCompletion.interrupt(job, cleanup.error)
			hold = DestinationHold.get(cleanup.hold_id)
		end
		if hold then
			if not hold.preparation_failed then error("Cleanup cannot discard a validated destination") end
			if legacy_hold then return GameUtils.delete_platform(platform) end
			return DestinationHold.discard(cleanup.hold_id, job.job_id)
		end
		return GameUtils.delete_platform(platform)
	end)
	if ok and removed == true then
		if legacy_hold and DestinationHold.get(cleanup.hold_id) == cleanup_hold then
			storage.destination_holds[cleanup.hold_id] = nil
		end
		if startup_lock and startup_lock.kind == "startup" and startup_lock.surface_index == cleanup.surface_index
			and startup_lock.force_name == job.force_name and job.target_platform and not job.target_platform.valid
			and SurfaceLock.get_lock_data(cleanup.platform_index) == startup_lock then
			storage.locked_platforms[cleanup.platform_index] = nil
		end
		finish_setup_failure(job, cleanup.error)
		return true
	end
	cleanup.last_error = tostring(ok and "Destination deletion refused" or removed)
	if cleanup.attempts == 1 then ImportCompletion.interrupt(job, cleanup.error) end
	if cleanup.attempts == 1 or cleanup.attempts % 10 == 0 then
		log("[Import] Setup cleanup pending for " .. job.job_id .. ": " .. cleanup.last_error)
	end
	return false
end

function ImportPipeline.queue(json_data, new_platform_name, force_name, requester_name, receive_timing, pending_job)
	if storage.source_recovery_ready == false then return nil, "Startup recovery is not ready" end
	local job_id = pending_job and pending_job.job_id or (receive_timing and receive_timing.import_job_id)
	if not job_id then
		storage.async_job_id_counter = storage.async_job_id_counter + 1
		job_id = "import_" .. storage.async_job_id_counter
	end

	log(string.format("[Import Queue] job_id=%s, platform='%s', force=%s, requester=%s, data_type=%s",
		job_id, tostring(new_platform_name), tostring(force_name), tostring(requester_name), type(json_data)))
	if type(json_data) == "string" then
		log(string.format("[Import Queue] JSON string size: %d bytes", #json_data))
	end

	if not pending_job then
	Timing.begin(job_id, "destination-lua", receive_timing and receive_timing.operation_id)
	Timing.start(job_id, "queue_setup", "inclusive")
	Timing.start(job_id, "decode")
	PhaseProfiler.init(job_id, PhaseRecorder.profiler_names())
	PhaseProfiler.start(job_id, "queue_setup")
	end

	local parsed_data
	if type(json_data) == "string" then
		parsed_data = Util.json_to_table_compat(json_data)
		if not parsed_data then
			Timing.finish(job_id, "failed")
		return nil, "Failed to parse JSON data"
		end
	else
		parsed_data = json_data
	end
	if type(parsed_data) ~= "table" then
		Timing.finish(job_id, "failed")
		PhaseProfiler.discard(job_id)
		return nil, "Import payload must be a JSON object"
	end

	Timing.stop(job_id, "decode")
	if receive_timing and receive_timing.operation_id
		and receive_timing.operation_id ~= (parsed_data._operationId or parsed_data._transferId) then
		Timing.finish(job_id, "failed")
		return nil, "Upload operation identity differs from payload"
	end
	Timing.bind(job_id, parsed_data._operationId or parsed_data._transferId)
	if parsed_data.section_codec ~= nil then
		local envelope_ok, decoder = pcall(function()
			assert(not pending_job, "Nested sectional payload is invalid")
			assert(parsed_data.section_codec == SectionCodec.VERSION and type(parsed_data.sections)=="table", "invalid sectional payload")
			assert(parsed_data.section_count == #parsed_data.sections, "missing section")
			local decoder = SectionCodec.new_decoder(parsed_data.section_count)
			for index, section in pairs(parsed_data.sections) do
				assert(type(index)=="number" and index%1==0 and index>=1 and index<=decoder.count
					and type(section)=="string" and #section<=100000, "invalid compressed section")
			end
			return decoder
		end)
		if not envelope_ok then
			Timing.finish(job_id, "failed")
			PhaseProfiler.discard(job_id)
			return nil, tostring(decoder)
		end
		storage.async_jobs[job_id] = {
			type="import", job_id=job_id, platform_name=new_platform_name, force_name=force_name,
			requester=requester_name, started_tick=game.tick, setup_pending=true,
			section_decoder=decoder, section_envelope=parsed_data, receive_timing=receive_timing,
			transfer_id=parsed_data._transferId, source_instance_id=parsed_data._sourceInstanceId,
			operation_id=parsed_data._operationId,
		}
		return job_id
	end
	local platform_data
	if parsed_data.compressed and parsed_data.payload then
		log(string.format("[Decompression] Decompressing import data (%d bytes compressed)", #parsed_data.payload))
		local decompressed_json = Timing.scope(job_id, "decompression", helpers.decode_string, parsed_data.payload)
		if not decompressed_json then
			Timing.finish(job_id, "failed")
		return nil, "Failed to decompress data"
		end
		log(string.format("[Decompression] Decompressed to %d bytes", #decompressed_json))

		platform_data = Timing.scope(job_id, "decode_payload", Util.json_to_table_compat, decompressed_json)
		if not platform_data then
			Timing.finish(job_id, "failed")
		return nil, "Failed to parse decompressed JSON data"
		end
		log(string.format("[Import] After decompression: has_verification=%s", tostring(platform_data.verification ~= nil)))
		if platform_data.verification then
			log(string.format("[Import] Verification has item_counts=%s, fluid_counts=%s",
				tostring(platform_data.verification.item_counts ~= nil),
				tostring(platform_data.verification.fluid_counts ~= nil)))
		end
	else
		platform_data = parsed_data
	end

	Timing.start(job_id, "compatibility_checks")
	local source_parsed = VersionCompat.parse(platform_data.factorio_version)
	local source_bucket = source_parsed and source_parsed.bucket or nil
	local runtime_bucket = VersionCompat.runtime_bucket()
	log(string.format("[Import Queue] Version dispatch: source=%s (%s) runtime=%s",
		tostring(platform_data.factorio_version), tostring(source_bucket), tostring(runtime_bucket)))
	platform_data = VersionCompat.migrate(platform_data, source_bucket, runtime_bucket)

	local transferring = not parsed_data._standaloneImport and (platform_data._transferId or parsed_data._transferId) ~= nil
	local schema_ok, schema_err = VersionCompat.check_payload_schema(platform_data, transferring)
	if not schema_ok then
		log("[Import Queue] REFUSED payload: " .. tostring(schema_err))
		if pending_job then
			-- The sectional upload was already accepted. Its sender needs the final verdict.
			finish_setup_failure(pending_job, schema_err)
		else
			Timing.finish(job_id, "failed")
		end
		return nil, schema_err
	end

	if parsed_data._standaloneImport then
		platform_data._standaloneImport = true
		local validate_snapshot = parsed_data._restoreSnapshot or platform_data._transferId or parsed_data._transferId
		platform_data._sourceInstanceId = nil
		parsed_data._sourceInstanceId = nil
		platform_data._operationId = parsed_data._operationId
		platform_data._transferId = validate_snapshot and parsed_data._operationId or nil
		parsed_data._transferId = platform_data._transferId
		platform_data._lineage, platform_data._lineageGeneration = nil, nil
		parsed_data._lineage, parsed_data._lineageGeneration = nil, nil
	end
	local is_transfer = (platform_data._transferId or parsed_data._transferId) ~= nil
	local operation_id = platform_data._operationId or parsed_data._operationId
	local transfer_id = platform_data._transferId or parsed_data._transferId
	local carried_lineage, carried_generation, lineage_err = PlatformLineage.transfer_carry(parsed_data)
	if lineage_err then
		Timing.finish(job_id, "failed")
		PhaseProfiler.discard(job_id)
		return nil, lineage_err
	end
	for _, existing in pairs(storage.async_jobs or {}) do
		if existing ~= pending_job and existing.setup_cleanup
			and ((transfer_id and existing.transfer_id == transfer_id)
				or (operation_id and existing.operation_id == operation_id)) then
			Timing.finish(job_id, "failed")
			PhaseProfiler.discard(job_id)
			return nil, "Previous import setup cleanup is pending: " .. existing.job_id
		end
	end
	local imported_schedule = platform_data
		and platform_data.platform
		and platform_data.platform.schedule
		or nil
	if is_transfer then
		if type(platform_data.platform) ~= "table" then
			Timing.finish(job_id, "failed")
		return nil, "Transfer payload missing required platform metadata table"
		end
		local schedule_ok, schedule_err = PlatformSchedule.validate_transfer_payload(imported_schedule)
		if not schedule_ok then
			Timing.finish(job_id, "failed")
		return nil, "Transfer payload missing/invalid platform schedule: " .. tostring(schedule_err)
		end
		local verification = platform_data.verification
		if type(verification) ~= "table"
			or type(verification.item_counts) ~= "table"
			or type(verification.fluid_counts) ~= "table" then
			Timing.finish(job_id, "failed")
		return nil, "Transfer payload missing required verification counts: a payload carrying "
				.. "_transferId is gated at the destination by an exact item and fluid verdict, and this "
				.. "one carries no verification.item_counts/fluid_counts to gate against. Re-export it "
				.. "from the source instance, or upload it without _transferId to import it as an export."
		end
	end


	Timing.stop(job_id, "compatibility_checks")
	Timing.start(job_id, "platform_preparation")
	Timing.start(job_id, "platform_naming", "execution", "platform_preparation")
	local force = game.forces[force_name] or game.forces.player

	local original_name = new_platform_name
	local name_was_missing = false
	if not new_platform_name or new_platform_name == "" then
		name_was_missing = true
		new_platform_name = "Imported Platform"
		log("[Import Warning] No platform name provided, assigning default name")
	end

	local function platform_name_exists(name)
		for _, platform in pairs(force.platforms) do
			if platform.name == name then
				return true
			end
		end
		return false
	end

	local final_name = new_platform_name
	if platform_name_exists(new_platform_name) then
		local counter = 1
		while platform_name_exists(string.format("%s #%d", new_platform_name, counter)) do
			counter = counter + 1
		end
		final_name = string.format("%s #%d", new_platform_name, counter)
		log(string.format("[Import Warning] Platform '%s' already exists, renamed to '%s'",
			new_platform_name, final_name))
	elseif name_was_missing then
		local counter = 1
		while platform_name_exists(string.format("Imported Platform #%d", counter)) do
			counter = counter + 1
		end
		final_name = string.format("Imported Platform #%d", counter)
		log(string.format("[Import Warning] Assigned name: '%s'", final_name))
	end

	Timing.stop(job_id, "platform_naming")
	Timing.start(job_id, "target_resolution", "execution", "platform_preparation")
	local requested_target = platform_data._targetPlanet or parsed_data._targetPlanet
	local target_planet, requested_park, target_err = ImportTarget.resolve(requested_target)
	Timing.stop(job_id, "target_resolution")
	if target_err then
		Timing.fail(job_id, "target_resolution")
		log(string.format("[Import Queue] REFUSED: %s", target_err))
		Timing.finish(job_id, "failed")
		return nil, string.format("Failed to create platform: %s", target_err)
	end
	if requested_park then
		log(string.format("[Import Queue] Target '%s' is a space location, not a planet — creating on '%s', parking at '%s'",
			requested_park, target_planet, requested_park))
	end
	Timing.start(job_id, "platform_creation", "execution", "platform_preparation")
	local ok_create, new_platform = pcall(function()
		return force.create_space_platform({
			name = final_name,
			planet = target_planet,
			starter_pack = "space-platform-starter-pack"
		})
	end)
	Timing.stop(job_id, "platform_creation")

	if not ok_create then
		Timing.fail(job_id, "platform_creation")
		log(string.format("[Import Queue] FAILED: create_space_platform errored for planet='%s': %s",
			target_planet, tostring(new_platform)))
		Timing.finish(job_id, "failed")
		return nil, string.format("Failed to create platform on planet '%s' (invalid or unavailable on this instance)", target_planet)
	end

	if not new_platform or not new_platform.valid then
		Timing.fail(job_id, "platform_creation")
		log(string.format("[Import Queue] FAILED: Could not create platform '%s'", final_name))
		Timing.finish(job_id, "failed")
		return nil, "Failed to create platform"
	end

	log(string.format("[Import Queue] Platform created: '%s' (index=%s, planet=%s)", final_name, tostring(new_platform.index), target_planet))

	local created_platform_index = new_platform.index
	local setup_job = pending_job or {type = "import", job_id = job_id, started_tick = game.tick}
	setup_job.platform_name, setup_job.force_name = new_platform.name, force.name
	setup_job.target_platform, setup_job.target_surface = new_platform, new_platform.surface
	setup_job.transfer_id, setup_job.operation_id = transfer_id, operation_id
	storage.async_jobs[job_id] = setup_job
	local function prepare_platform()
		Timing.start(job_id, "starter_pack", "execution", "platform_preparation")
		local ok, err = pcall(function()
			new_platform.apply_starter_pack()
			local hub = new_platform.hub
			assert(hub and hub.valid, "starter pack did not create a valid hub")
			local inventory = hub.get_inventory(defines.inventory.hub_main)
			assert(inventory, "starter hub has no main inventory")
			inventory.clear()
		end)
		Timing.stop(job_id, "starter_pack")

		if not ok then
			Timing.fail(job_id, "starter_pack")
			log(string.format("[Import Queue] FAILED: apply_starter_pack errored for platform '%s': %s",
				final_name, tostring(err)))
			Timing.finish(job_id, "failed")
			return nil, "Failed to apply starter pack: " .. tostring(err)
		end

		if not new_platform.surface or not new_platform.surface.valid then
			Timing.fail(job_id, "starter_pack")
			log(string.format("[Import Queue] FAILED: Platform '%s' surface not valid after activation", final_name))
			Timing.finish(job_id, "failed")
			return nil, "Platform surface not valid after activation"
		end
		if is_transfer then
			setup_job.preparation_visibility = {
				surface_hidden = force.get_surface_hidden(new_platform.surface),
				platform_hidden = new_platform.hidden,
			}
			new_platform.paused = true
			force.set_surface_hidden(new_platform.surface, true)
			new_platform.hidden = true
		end

		Timing.start(job_id, "starter_cleanup", "execution", "platform_preparation")
		local starter_entities = new_platform.surface.find_entities_filtered({})
		log(string.format("[Import Queue] Starter pack applied: %d entities on surface (platform '%s') — destroying non-hub starters", #starter_entities, final_name))
		for _, ent in ipairs(starter_entities) do
			if ent.valid then
				if ent.name == "space-platform-hub" then
					log(string.format("[Import Queue]   Keeping starter entity: %s at (%.1f, %.1f)", ent.name, ent.position.x, ent.position.y))
				else
					log(string.format("[Import Queue]   Destroying starter entity: %s at (%.1f, %.1f)", ent.name, ent.position.x, ent.position.y))
					ent.destroy()
				end
			end
		end

		Timing.stop(job_id, "starter_cleanup")
		Timing.start(job_id, "platform_parking", "execution", "platform_preparation")
		if is_transfer then
			new_platform.paused = true
			log(string.format("[Import] Platform %s PAUSED to prevent fuel consumption during import", new_platform.name))
		end

		local platform_meta = platform_data and platform_data.platform or {}
		local park_target = Gateway.arrival_park(requested_park, platform_meta.gateway_target)

		if park_target then
			if not is_transfer then
				new_platform.paused = true
			end
			local ok_unlock, err_unlock = pcall(function() force.unlock_space_location(park_target) end)
			if not ok_unlock then
				log(string.format("[Gateway] unlock_space_location('%s') failed before creation-park for %s: %s",
					tostring(park_target), final_name, tostring(err_unlock)))
			end
			local ok_loc, err_loc = pcall(function() new_platform.space_location = park_target end)
			if ok_loc then
				log(string.format("[Gateway] Platform %s parked at '%s' at CREATION (pre-restoration)",
					final_name, park_target))
			else
				log(string.format("[Gateway] CREATION park FAILED for %s at '%s': %s — platform remains paused at its default location",
					final_name, tostring(park_target), tostring(err_loc)))
			end
		end
		Timing.stop(job_id, "platform_parking")
		Timing.start(job_id, "schedule_restoration", "execution", "platform_preparation")
		local route_arrival, resume_route, unavailable_planet = false, false, nil
		if park_target then
			imported_schedule, route_arrival, unavailable_planet = Gateway.route_schedule(park_target, imported_schedule, platform_meta.route_stop)
		end

		if imported_schedule then
			local filtered_schedule, dropped_stops = PlatformSchedule.filter_for_import(imported_schedule)
			if dropped_stops and #(dropped_stops.stations or {}) > 0 then
				if dropped_stops.skipped_empty then
					log(string.format("[Schedule] %d unroutable stop(s) on this instance (%s) but ALL records are unroutable — kept original schedule to avoid an empty (invalid) schedule",
						#dropped_stops.stations, table.concat(dropped_stops.stations, ", ")))
				else
					log(string.format("[Schedule] stripped %d unroutable stop(s) not present on this instance: %s",
						#dropped_stops.stations, table.concat(dropped_stops.stations, ", ")))
					imported_schedule = filtered_schedule
				end
			end
			if route_arrival then
				resume_route = unavailable_planet == nil and Gateway.can_resume(imported_schedule)
				log(string.format("[Gateway] Route arrival at '%s' — continuing the schedule at record %s of %d (%s)",
					park_target, tostring(imported_schedule.current), #(imported_schedule.records or {}),
					resume_route and "resumes at go-live" or unavailable_planet and "this server does not have the planet; holding" or "no next stop; holding"))
			end
			local schedule_apply_ok, schedule_apply_err = PlatformSchedule.apply(new_platform, imported_schedule)
			if not schedule_apply_ok then
				Timing.fail(job_id, "schedule_restoration")
				Timing.finish(job_id, "failed")
			return nil, "Failed to restore platform schedule: " .. tostring(schedule_apply_err)
			end
			local imported_schedule_summary = PlatformSchedule.summarize(imported_schedule)
			log(string.format("[Import] Restored platform schedule: records=%d, interrupts=%d, group=%s",
				imported_schedule_summary.record_count,
				imported_schedule_summary.interrupt_count,
				tostring(imported_schedule_summary.group)))
		elseif is_transfer then
			Timing.fail(job_id, "schedule_restoration")
			Timing.finish(job_id, "failed")
			return nil, "Transfer payload missing required platform schedule"
		end

		Timing.stop(job_id, "schedule_restoration")
		Timing.start(job_id, "import_cargo_totals", "execution", "platform_preparation")
		local total_items = 0
		local total_fluids = 0
		if platform_data.verification then
			total_items = Util.sum_items(platform_data.verification.item_counts or {})
			total_fluids = Util.sum_fluids(platform_data.verification.fluid_counts or {})
		end

		Timing.stop(job_id, "import_cargo_totals")
		PhaseProfiler.stop(job_id, "queue_setup")
		Timing.stop(job_id, "platform_preparation")
		Timing.stop(job_id, "queue_setup")
		Timing.start(job_id, "scheduler_wait", "wait")

		storage.async_jobs[job_id] = {
			type = "import",
			job_id = job_id,
			platform_name = new_platform.name,
			force_name = force_name,
			requester = requester_name,
			started_tick = pending_job and pending_job.started_tick or game.tick,
			last_step_tick = pending_job and pending_job.last_step_tick or nil,

			platform_data = platform_data,
			source_bucket = source_bucket,
			runtime_bucket = runtime_bucket,
			target_surface = new_platform.surface,
			tiles_to_place = platform_data.tiles or {},
			tiles_placed = false,
			entities_to_create = (function()
				-- A machine placed on a ghost deletes the ghost.
				local ordered, ghosts, proxies = {}, {}, {}
				for _, record in ipairs(platform_data.entities or {}) do
					if record.type == "item-request-proxy" then proxies[#proxies + 1] = record
					elseif record.type == "entity-ghost" then ghosts[#ghosts + 1] = record
					else ordered[#ordered + 1] = record end
				end
				for _, record in ipairs(ghosts) do ordered[#ordered + 1] = record end
				for _, record in ipairs(proxies) do ordered[#ordered + 1] = record end
				return ordered
			end)(),
			total_entities = #(platform_data.entities or {}),
			total_items = total_items,
			total_fluids = math.floor(total_fluids),
			current_index = 0,

			entity_map = {},

			frozen_states = platform_data.frozen_states or {},

			transfer_id = platform_data._transferId or parsed_data._transferId,
			source_instance_id = platform_data._sourceInstanceId or parsed_data._sourceInstanceId,
			operation_id = platform_data._operationId or parsed_data._operationId,
			lineage = carried_lineage,
			lineage_generation = carried_generation,

			target_platform = new_platform,
			preparation_visibility = setup_job.preparation_visibility,
			imported_schedule = imported_schedule,
			park_target = park_target,
			resume_route = resume_route,
			route_hold = route_arrival and not resume_route,
			route_hold_planet = unavailable_planet,

			metrics = {
				delivery_started_tick = receive_timing and receive_timing.delivery_started_tick or nil,
				delivery_completed_tick = receive_timing and receive_timing.delivery_completed_tick or nil,
				tiles_started_tick = nil,
				tiles_completed_tick = nil,
				entities_started_tick = nil,
				entities_completed_tick = nil,
				fluids_started_tick = nil,
				fluids_completed_tick = nil,
				belts_started_tick = nil,
				belts_completed_tick = nil,
				state_started_tick = nil,
				state_completed_tick = nil,
				validation_started_tick = nil,
				validation_completed_tick = nil,
				tiles_placed = 0,
				entities_created = 0,
				entities_failed = 0,
				entities_skipped = 0,
				entities_mapped = 0,
				fluids_restored = 0,
				belt_items_restored = 0,
				circuits_connected = 0,
			}
		}

		log(string.format("[Import Job] Created job %s for platform '%s' (transfer_id=%s, source=%s, operation_id=%s)",
			job_id, new_platform.name,
			tostring(storage.async_jobs[job_id].transfer_id),
			tostring(storage.async_jobs[job_id].source_instance_id),
			tostring(storage.async_jobs[job_id].operation_id)))

		return job_id
	end
	local prepared, result, preparation_error = pcall(prepare_platform)
	if prepared and result then return result end
	local reason = tostring(prepared and preparation_error or result)
	log("[Import] Platform preparation failed for " .. job_id .. ": " .. reason)
	if new_platform.valid then setup_job.target_surface = new_platform.surface end
	setup_job.setup_cleanup = {error = reason, attempts = 0, next_tick = game.tick,
		platform_index = created_platform_index,
		surface_index = setup_job.target_surface and setup_job.target_surface.valid and setup_job.target_surface.index,
		hold_id = transfer_id or ("interrupted:" .. job_id)}
	storage.async_jobs[job_id] = setup_job
	local removed = ImportPipeline.process_setup_cleanup(setup_job)
	return nil, reason .. (removed and "" or ("; cleanup pending: " .. job_id))
end


-- Decode a single independent frame per scheduler callback, then prepare the
-- platform on a later callback. Only persisted tables/strings cross tick boundaries.
function ImportPipeline.process_setup(job)
	if not job.decoded_data then
		local decoder = job.section_decoder
		local raw = Timing.scope(job.job_id, "decompression", helpers.decode_string, job.section_envelope.sections[decoder.next])
		assert(raw, "Failed to decompress section")
		job.decoded_data = Timing.scope(job.job_id, "decode_payload", SectionCodec.decode_step, decoder, raw)
		if job.decoded_data then
			for _, key in ipairs({"_transferId", "_sourceInstanceId", "_operationId", "_targetPlanet", "_standaloneImport", "_restoreSnapshot", "_lineage", "_lineageGeneration"}) do
				if job.section_envelope[key] ~= nil then job.decoded_data[key] = job.section_envelope[key] end
			end
			job.section_decoder, job.section_envelope = nil, nil
		end
		return
	end
	local id, err = ImportPipeline.queue(job.decoded_data, job.platform_name, job.force_name, job.requester, job.receive_timing, job)
	if storage.async_jobs[job.job_id] == job and not job.setup_cleanup then assert(id, err) end
end

function ImportPipeline.process_batch(job, get_batch_size, should_show_progress)
	Timing.stop(job.job_id, "scheduler_wait")
	if not job.target_surface or not job.target_surface.valid then
		log(string.format("[Import Batch] ABORT: Target surface became invalid for job %s (platform '%s')",
			job.job_id, job.platform_name))
		log("[Import Error] Target surface became invalid")
		return true
	end

	job.metrics = job.metrics or {}

	if not job.force_bonuses_synced then
		job.force_bonuses_synced = true
		local fd = job.platform_data and job.platform_data.force_data
		if fd then
			job.force_bonuses_mismatch = {}
			local force_names = {}
			if job.force_name then force_names[job.force_name] = true end
			for _, ed in ipairs(job.entities_to_create or {}) do
				force_names[ed.force or "player"] = true
			end
			for fname in pairs(force_names) do
				local dest = game.forces[fname]
				if dest and dest.valid then
					for _, prop in ipairs(GameUtils.FORCE_SYNC_PROPS) do
						local src = fd[prop] or 0
						local cur = dest[prop]
						if src > cur then
							dest[prop] = src
							table.insert(job.force_bonuses_mismatch,
								{ force = dest.name, property = prop, source = src, destination = cur, synced_to = src })
							log(string.format("[Import] Force '%s' %s raised %d->%d to match source platform",
								dest.name, prop, cur, src))
						end
					end
				end
			end
		else
			log("[Import] payload has no force_data (pre-fix export) — dest force bonuses NOT synced; "
				.. "held items may be capped if the dest is under-researched")
		end
	end

	if not job.tiles_placed then
		if not job.metrics.tiles_started_tick then
			PhaseRecorder.start(job, "tiles")
		end
	end
	if not job.tiles_placed then
		Timing.scope(job.job_id, "tiles", TileRestoration.process, job, get_batch_size() * 20)
		if job.tiles_placed and not job.metrics.tiles_completed_tick then
			PhaseRecorder.stop(job, "tiles")
			job.metrics.tiles_placed = #(job.tiles_to_place or {})
		end
		return false
	end

	if job.construction_proxy then
		ConstructionRequests.restore(job)
	elseif not job.hub_mapped then
		Timing.scope(job.job_id, "hub_mapping", PlatformHubMapping.process, job)
		if job.transfer_id and not job.platform_data._standaloneImport and ConstructionRequests.restore(job) then
			return false
		end
	end

	if not job.beacons_placed and job.tiles_placed then
		PhaseRecorder.start(job, "beacons")
		local beacons_created = job.beacons_created or 0
		local beacons_skipped = job.beacons_skipped or 0
		local last = math.min(#job.entities_to_create, (job.beacon_cursor or 1) + get_batch_size() - 1)
		for index = job.beacon_cursor or 1, last do
			local entity_data = job.entities_to_create[index]
			if entity_data and entity_data.name and not entity_data._beacon_placed then
				local proto = prototypes.entity[entity_data.name]
				if proto and proto.type == "beacon" then
					local entity = Deserializer.create_entity(job.target_surface, entity_data)
					if entity and entity.valid then
						-- With the generators stopped it would run out of power before the machines are filled.
						entity.disabled_by_script = true
						if entity_data.entity_id then
							job.entity_map[entity_data.entity_id] = entity
						end
						entity_data._beacon_placed = true
						beacons_created = beacons_created + 1
					else
						beacons_skipped = beacons_skipped + 1
					end
				end
			end
		end
		job.beacon_cursor = last + 1
		job.beacons_created, job.beacons_skipped = beacons_created, beacons_skipped
		PhaseRecorder.stop(job, "beacons")
		if last < #job.entities_to_create then
			job.metrics.beacons_completed_tick = nil
			return false
		end
		job.beacons_placed = true
		if beacons_created > 0 or beacons_skipped > 0 then
			log(string.format("[Import] Beacon pre-placement: %d placed, %d failed (tick %d)", beacons_created, beacons_skipped, game.tick))
		end
		return false
	end

	if not job.metrics.entities_started_tick and job.tiles_placed then
		PhaseRecorder.start(job, "entities")
	end
	local complete = Timing.scope(job.job_id, "entities", EntityCreation.process_batch, job, get_batch_size, should_show_progress)
	if complete and not job.metrics.entities_completed_tick then
		PhaseRecorder.stop(job, "entities")
		local mapped = 0
		for _ in pairs(job.entity_map or {}) do mapped = mapped + 1 end
		job.metrics.entities_mapped = mapped
	end

	return complete
end

return ImportPipeline
