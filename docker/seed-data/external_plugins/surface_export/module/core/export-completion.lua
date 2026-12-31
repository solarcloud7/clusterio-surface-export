local Timing = require("modules/surface_export/utils/operation-timing")
local EntityScanner = require("modules/surface_export/export_scanners/entity-scanner")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local FluidRegistry = require("modules/surface_export/export_scanners/fluid-registry")
local Verification = require("modules/surface_export/validators/verification")
local BeltRestoration = require("modules/surface_export/import_phases/belt_restoration")
local Util = require("modules/surface_export/utils/util")
local GameUtils = require("modules/surface_export/utils/game-utils")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local PayloadEncoder = require("modules/surface_export/utils/payload-encoder")
local DebugExport = require("modules/surface_export/utils/debug-export")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local clusterio_api = require("modules/clusterio/api")
local TransactionHistory = require("modules/surface_export/utils/transaction-history")
local JobResults = require("modules/surface_export/core/job-results")
-- Saved job.census fields and census_* event keys remain compatible with retained jobs/logs.
local SourceCargoIntegrity = require("modules/surface_export/export_scanners/source-cargo-integrity")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local ShipSettings = require("modules/surface_export/validators/ship-settings")
local EntityFlags = require("modules/surface_export/validators/entity-flags")
local ExportCache = require("modules/surface_export/utils/export-cache")
local ImportPipeline = require("modules/surface_export/core/import-pipeline")
local SourceBeltCargo = require("modules/surface_export/core/source-belt-cargo")

return function(ExportPipeline, read_again)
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

	-- All in one tick. Heat flows between reactors and pipes on a locked ship too, so machines that are read one
	-- after the other would hold some of it twice and miss some.
	local function read_temperatures(job)
		for index, entity in pairs(job.heat_entities or {}) do
			local unread = EntityFlags.capture_temperature(entity, job.export_data.entities[index], job.census.entity_flags)
			job.census.flag_error = job.census.flag_error or unread
		end
	end

	-- Of the original, to compare the copy with.
	local function read_settings(job)
		if job.settings then return end
		local read, settings = pcall(function() return ShipSettings.pack(ShipSettings.read(job.surface, job.export_data.entities)) end)
		if read then
			job.settings = settings
		elseif not job.destination_instance_id then
			log("[Export] The ship's settings could not be read, so the stored copy goes without them: " .. tostring(settings))
		else
			job.census.flag_error = job.census.flag_error or "The ship's settings could not be read: " .. tostring(settings)
		end
	end

	local function prepare_completion(job, staged_belts)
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
		-- A peer must distinguish a measured empty set from a missing hub reading.
		local entity_flags = job.census.entity_flags or {}
		read_settings(job) -- an export that an older version started has not read them yet
		if job.destination_instance_id then
			job.export_data.verification.entity_flags, job.export_data.verification.settings = entity_flags, job.settings
		else
			-- A restored ship is compared with these. A transfer looks for them in the other place, so it still
			-- refuses this copy, and nobody can delete the original for it.
			job.export_data.verification.restore_readings = {entity_flags = entity_flags, settings = job.settings}
		end

		job.census_verdict = SourceCargoIntegrity.verdict(job.census)
		if job.census_verdict.flagError then
			log("[Export] Required entity state could not be confirmed: " .. job.census_verdict.flagError)
		end
		if job.purpose == "resolution" and not job.census_verdict.ok then
			-- The resolution owner will abandon the delete and restore the prior lock.
			storage.async_job_results[job.job_id] = {
				operation_id = job.operation_id, type = "export", job_id = job.job_id,
				status = "failed", complete = true, failed = true,
				error = job.census_verdict.flagError or "source_census_mismatch",
			}
			JobResults.prune(25)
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

	local function notify(channel, payload, note)
		if not (clusterio_api and clusterio_api.send_json) then return end
		GameUtils.pcall_warn("[ExportPipeline] send_json " .. channel .. (note or ""), function()
			clusterio_api.send_json(channel, payload)
		end)
	end

	local function publish_completion(job)
		local export_id = job.job_id
		local json_string = job.completion_json
		local belt_scan_count = job.completion_belt_scan_count
		local belt_item_total = job.completion_belt_item_total
		local compressed = Timing.scope(job.job_id, "compression", helpers.encode_string, json_string)
		Timing.start(job.job_id, "cache_output")

		if compressed then
			local verification = job.export_data.verification
			if verification and verification.restore_readings then
				-- The payload holds the readings. A second copy beside it would be larger than the whole payload.
				verification = {item_counts = verification.item_counts, fluid_counts = verification.fluid_counts}
			end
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
				verification = verification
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

		local duration_ticks = game.tick - job.started_tick
		local uncompressed_bytes = #json_string
		local compressed_bytes = compressed and #compressed or nil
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

		TransactionHistory.record_export(job)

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
				notify("surface_platform_state_changed", {platform_name = job.platform_name, force_name = job.force_name})
			end
		else
			log(string.format("[Export] Skipping unlock for transfer - platform %s will be deleted", job.platform_name))
		end

		ExportCache.prune()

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
			-- Before the belts, which take several ticks. The hub may pick these up or build something meanwhile.
			job.ground_items = Timing.scope(job.job_id, "ground_items", EntityScanner.scan_items_on_ground, job.surface)
			read_temperatures(job)
			read_settings(job)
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
			local stats = Timing.scope(job.job_id, "belt_capture", function()
				return SourceBeltCargo.step(job, SourceBeltCargo.budget()) and SourceBeltCargo.finish(job)
			end)
			if stats and ((SurfaceLock.get_lock_data(job.platform_index) or {}).hub_belt_tick or -1) >= job.belt_capture.started_tick then
				job.census.flag_error = "The hub built a belt while the ship's belts were being read. Send the ship again."
				refuse_unread(job)
			elseif stats then prepare_completion(job, stats) end
		elseif job.completion_stage == "serialize" then
			job.completion_json = Timing.scope(job.job_id, "serialization", PayloadEncoder.process, job, batch_size)
			if job.completion_json then job.completion_stage = "publish" end
		elseif job.completion_stage == "publish" or job.completion_stage == "compress_sections" then -- the latter only from beta.4
			publish_completion(job)
		else
			error("Unknown export completion stage: " .. tostring(job.completion_stage))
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
		if unlock_success then
			notify("surface_platform_state_changed", {platform_name = job.platform_name, force_name = job.force_name}, " (census abort)")
		end
		notify("surface_export_complete", {
			export_id = "export_failed_census_" .. safe_name,
			platform_name = job.platform_name,
			platform_index = job.platform_index,
			destination_instance_id = job.destination_instance_id,
			census_failure = true,
			census_mismatch_count = mismatch_count,
			failure_black_box = written,
		}, " (census abort)")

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

		Timing.finish(job.job_id, "failed")
		storage.async_jobs[job.job_id] = nil
	end
end
