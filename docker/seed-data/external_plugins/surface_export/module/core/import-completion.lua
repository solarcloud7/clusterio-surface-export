local Timing = require("modules/surface_export/utils/operation-timing")
local Deserializer = require("modules/surface_export/core/deserializer")
local FluidRestoration = require("modules/surface_export/import_phases/fluid_restoration")
local EntityStateRestoration = require("modules/surface_export/import_phases/entity_state_restoration")
local BeltBatches = require("modules/surface_export/import_phases/belt_batches")
local ActiveStateRestoration = require("modules/surface_export/import_phases/active_state_restoration")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local EntityCreation = require("modules/surface_export/import_phases/entity_creation")
local PlatformHubMapping = require("modules/surface_export/import_phases/platform_hub_mapping")
local TransferValidation = require("modules/surface_export/validators/transfer-validation")
local EntityFlags = require("modules/surface_export/validators/entity-flags")
local ShipSettings = require("modules/surface_export/validators/ship-settings")
local ConstructionRequests = require("modules/surface_export/core/construction-requests")
local GameUtils = require("modules/surface_export/utils/game-utils")
local GhostSettings = require("modules/surface_export/utils/ghost-settings")
local Gateway = require("modules/surface_export/core/gateway")
local DestinationHold = require("modules/surface_export/core/destination-hold")
local TransactionHistory = require("modules/surface_export/utils/transaction-history")
local PhaseRecorder = require("modules/surface_export/utils/phase-recorder")
local JobResults = require("modules/surface_export/core/job-results")
local PlatformIdentity = require("modules/surface_export/utils/platform-identity")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local MachineText = require("modules/surface_export/utils/machine-text")
local RestoreReport = require("modules/surface_export/validators/restore-report")

local ImportReporting = require("modules/surface_export/core/import-reporting")

local ImportCompletion = {}

-- An exception can follow a partial write or a published verdict. Never replay that
-- callback. Retain the job for diagnosis and quarantine its destination for review.
local function quarantine(job, err)
	job.completion_interrupted = {error = tostring(err), tick = game.tick}
	local protected, protection_error = pcall(function()
		local platform = job.target_platform
		if not (platform and platform.valid) then return end
		platform.paused = true
		platform.hidden = true
		if job.target_surface and job.target_surface.valid and platform.surface == job.target_surface then
			game.forces[job.force_name or "player"].set_surface_hidden(job.target_surface, true)
		end
		local id = job.transfer_id or ("interrupted:" .. job.job_id)
		local held, hold_error = DestinationHold.stage(id, platform, game.forces[job.force_name or "player"], true, job.preparation_visibility, job.job_id, PlatformLineage.hold_carry(job))
		local hold = DestinationHold.get(id)
		if hold and hold.job_id == job.job_id and hold.platform_index == platform.index and hold.surface_index == job.target_surface.index then
			-- This is not a validated hold: recovery must not delete the source for it.
			hold.preparation_failed = true
		end
		assert(held, hold_error)
	end)
	if not protected then log("[Import] Interrupted destination protection failed: " .. tostring(protection_error)) end
	return protected
end

function ImportCompletion.interrupt(job, err)
	quarantine(job, err)
	local result = (storage.async_job_results or {})[job.job_id]
	if result then
		result.status, result.complete, result.error = "interrupted", false, tostring(err)
	end
	Timing.finish(job.job_id, "interrupted")
	ImportReporting.tell_stopped(job)
end

local function copy_counts(counts)
	local copy = {}
	for key, amount in pairs(counts or {}) do copy[key] = amount end
	return copy
end

-- Another ship or a player can have joined a list since this import brought it. Deleting it would
-- take the name from their sections, so delete only what nobody else uses.
local function sweep_created_logistic_groups(job, surface_index)
	for force_name, lists in pairs(job.logistic_groups or {}) do
		for name in pairs(lists.created) do
			local ok, outcome = pcall(function()
				local force = game.forces[force_name]
				local group = force.get_logistic_group(name)
				for _, section in pairs(group and group.members or {}) do
					if section.owner.surface.index ~= surface_index then return "kept, in use elsewhere" end
				end
				force.delete_logistic_group(name)
				return "deleted"
			end)
			log(string.format("[Validation] Logistic group '%s' of the refused import: %s", tostring(name), tostring(outcome)))
		end
	end
end

local function record_item_state(job, session)
	if not session then return end
	job.metrics = job.metrics or {}
	job.metrics.inventory_state_applied = (job.metrics.inventory_state_applied or 0) + session.applied
	job.metrics.inventory_state_declined = (job.metrics.inventory_state_declined or 0) + session.declined
	job.metrics.inventory_state_failed = (job.metrics.inventory_state_failed or 0) + session.failed
end

local function log_item_state(job)
	local applied = job.metrics.inventory_state_applied or 0
	local declined = job.metrics.inventory_state_declined or 0
	local failed = job.metrics.inventory_state_failed or 0
	if applied + declined + failed > 0 then
		log(string.format("[Import] INVENTORY ITEM STATE %s: applied %d | declined %d | failed %d",
			tostring((job.target_platform and job.target_platform.valid and job.target_platform.name)
				or job.platform_name),
			applied, declined, failed))
	end
end

-- One line for each builder. A ship can have thousands of machines from somebody who never played here.
local function log_missing_builders(records)
	local names, machines = {}, {}
	for _, record in ipairs(records) do
		local name = record.last_user
		if type(name) == "string" then
			if not machines[name] then names[#names + 1] = name end
			machines[name] = (machines[name] or 0) + 1
		end
	end
	for _, name in ipairs(names) do
		if not game.get_player(name) then
			log(string.format("[Import] Builder '%s' is not a player on this server. %d machine%s without a builder.",
				name, machines[name], machines[name] == 1 and " arrives" or "s arrive"))
		end
	end
end

function ImportCompletion.run_phase1(job)
	local entity_map = job.entity_map or {}
	local entities_to_create = job.entities_to_create or {}

	if not job.phase1_started then
		PlatformHubMapping.restore_hub(job)
		log_missing_builders(entities_to_create)
		job.phase1_started = true
		return
	end

	if not job.belts_complete then
		PhaseRecorder.start(job, "belts")
		job.belts_complete = BeltBatches.restore_next(job)
		PhaseRecorder.stop(job, "belts")
		return
	end

	PhaseRecorder.start(job, "state")
	local state_result = EntityStateRestoration.restore_all(entities_to_create, entity_map)
	PhaseRecorder.stop(job, "state")
	job.metrics.circuits_connected = state_result and state_result.circuits_connected or 0
	job.metrics.copper_pruned = state_result and state_result.copper_pruned or 0
	job.metrics.proxies_linked = state_result and state_result.proxies_linked or 0
	job.metrics.linked_belts_connected = state_result and state_result.linked_belts_connected or 0
	job.metrics.linked_belts_dropped = state_result and state_result.linked_belts_dropped or 0
	job.logistic_groups = state_result and state_result.logistic_groups or {}

	Timing.start(job.job_id, "deferred_beacon_wait", "wait")
	job.pending_beacon_tick = game.tick + 1
	log(string.format("[Import] Phase 1 complete (tick %d). Inventory restore scheduled for tick %d", game.tick, job.pending_beacon_tick))
end

-- A held platform still removes marked machines, so this runs in the tick of the final check.
local function restore_ghost_settings(job, entities_to_create, entity_map)
	local ghosts = {}
	for _, record in ipairs(entities_to_create) do
		local settings = record.type == "entity-ghost" and record.specific_data and record.specific_data.ghost_settings
		local ghost = settings and entity_map[record.entity_id]
		if ghost and ghost.valid then ghosts[#ghosts + 1] = { entity = ghost, settings = settings } end
	end
	if #ghosts == 0 then return end
	local known = {}
	for _, ghost in ipairs(ghosts) do
		local force = ghost.entity.force
		if not known[force.name] then
			local names = {}
			for _, name in pairs(force.get_logistic_groups()) do names[name] = true end
			known[force.name] = names
		end
	end
	for _, ghost in ipairs(ghosts) do
		local ok, err = pcall(GhostSettings.write, ghost.entity, ghost.settings)
		if not ok then log("[Import] Ghost settings were not restored: " .. tostring(err)) end
	end
	-- A paste joins a named list that exists and creates one that does not.
	job.logistic_groups = job.logistic_groups or {}
	for force_name, names in pairs(known) do
		local lists = job.logistic_groups[force_name] or { joined = {}, created = {} }
		job.logistic_groups[force_name] = lists
		for _, name in pairs(game.forces[force_name].get_logistic_groups()) do
			if not names[name] then
				lists.created[name] = true
			elseif not lists.created[name] then
				lists.joined[name] = true
			end
		end
	end
end

local function ran_on_original(job, id)
	local states = job.frozen_states or {}
	local ran = states[id]
	if ran == nil then ran = states[tostring(id)] end
	return ran ~= false
end

local function restore_inventories(job, budget)
	local entity_map = job.entity_map or {}
	local entities_to_create = job.entities_to_create or {}

	if not job.inventory_overflow_losses then
		job.inventory_overflow_losses = { total = 0, items = {}, entities = {} }
	end
	PhaseRecorder.start(job, "inventories")
	local cursor = job.inventory_cursor or {index = 1, beacons = true, restored = 0, skipped = 0}
	job.inventory_cursor = cursor
	job.running_beacons = job.running_beacons or {}
	local beacons_on = false
	local inv_item_state = Deserializer.new_item_state_session()
	local inv_ok, inv_err = pcall(function()
		local work = 0
		while work < budget do
			if cursor.index > #entities_to_create then
				if not cursor.beacons then break end
				cursor.beacons, cursor.index = false, 1
			end
			local entity_data = entities_to_create[cursor.index]
			if not entity_data then break end
			work = work + 1
			-- A proxy container shows what its target holds, and the target has its own record.
			if entity_data.entity_id and entity_data ~= job.hub_entity_data and entity_data.type ~= "proxy-container" and ((entity_data.type == "beacon") == cursor.beacons) then
				local entity = entity_map[entity_data.entity_id]
				if entity and entity.valid then
					-- Beacon speed decides how many ingredients fit. Run the beacons only while this
					-- callback writes, so that they cannot run out of power between callbacks.
					if not cursor.beacons and not beacons_on then
						GameUtils.run_beacons(job.running_beacons, true)
						beacons_on = true
					end
					local lost = inv_item_state.declined + inv_item_state.failed
					Deserializer.restore_inventories(entity, entity_data, job.inventory_overflow_losses, inv_item_state)
					if inv_item_state.declined + inv_item_state.failed > lost then
						job.incomplete_item = job.incomplete_item or MachineText.name(entity_data)
					end
					if cursor.beacons and ran_on_original(job, entity_data.entity_id) then
						table.insert(job.running_beacons, entity)
					end
					if GameUtils.ACTIVATABLE_ENTITY_TYPES[entity.type] then
						entity.disabled_by_script = true
					end
					for _, inventory in ipairs((entity_data.specific_data or {}).inventories or {}) do
						work = work + #(inventory.items or {})
					end
					cursor.restored = cursor.restored + 1
				else cursor.skipped = cursor.skipped + 1 end
			end
			-- An entity inventory remains atomic; progress advances only after its writes finish.
			cursor.index = cursor.index + 1
		end
	end)
	if beacons_on then GameUtils.run_beacons(job.running_beacons, false) end
	Deserializer.release_item_state_session(inv_item_state)
	record_item_state(job, inv_item_state)
	if not inv_ok then error(inv_err, 0) end
	PhaseRecorder.stop(job, "inventories")
	if cursor.beacons or cursor.index <= #entities_to_create then
		job.metrics.inventories_completed_tick = nil
		return false
	end
	log_item_state(job)
	log(string.format("[Import] Inventory restoration: %d entities restored, %d skipped", cursor.restored, cursor.skipped))
	if job.inventory_overflow_losses.total > 0 then
		log(string.format("[Import] Inventory overflow losses: %d items lost (set_stack API cap)", job.inventory_overflow_losses.total))
	end
	job.inventory_cursor = nil
	if job.transfer_id and job.target_platform and job.target_platform.valid then
		job.target_platform.paused = true
		log(string.format("[Import] Platform %s re-paused for validation (tick %d)", job.platform_name, game.tick))
	end
	return true
end

-- Undo any charging or draining since placement. The hold repeats this on release.
local function restore_stored_energy(records, entity_map)
	local stored = {}
	for _, record in ipairs(records) do
		local energy = GameUtils.ENERGY_STORAGE_TYPES[record.type] and (record.specific_data or {}).energy
		local entity = energy and entity_map[record.entity_id]
		if entity and entity.valid then
			local ok, err = pcall(function() entity.energy = energy end)
			if not ok then log(string.format("[Import] Stored energy write failed for %s: %s", MachineText.name(record), tostring(err))) end
			stored[#stored + 1] = { entity = entity, energy = energy }
		end
	end
	return stored
end

-- Heat flowed between the copy's reactors and pipes while it was built. The hold repeats this on release.
local function restore_temperatures(records, entity_map)
	local stored = {}
	for _, record in ipairs(records) do
		local degrees = tonumber((record.specific_data or {}).temperature)
		local entity = degrees and entity_map[record.entity_id]
		if entity and entity.valid then stored[#stored + 1] = {entity = entity, temperature = degrees} end
	end
	GameUtils.write_temperature(stored)
	return stored
end

local function restore_hub_cargo(job)
	PhaseRecorder.start(job, "hub")
	local item_state = Deserializer.new_item_state_session()
	local ok, err = pcall(PlatformHubMapping.restore_hub, job, item_state)
	Deserializer.release_item_state_session(item_state)
	record_item_state(job, item_state)
	if item_state.declined + item_state.failed > 0 then
		job.incomplete_item = job.incomplete_item or MachineText.name(job.hub_entity_data or {name = "space-platform-hub"})
	end
	PhaseRecorder.stop(job, "hub")
	if not ok then error(err, 0) end
end

-- Orders to upgrade or remove something, and damage to the floor. The hub acts on an order as soon as it has
-- the parts or the room, so these wait for its cargo.
local function restore_orders(job, records, entity_map)
	local platform = job.target_platform
	local function restore(what, write, ...)
		local ok, err = pcall(write, ...)
		if not ok then log("[Import] " .. what .. " was not restored: " .. tostring(err)) end
	end
	for _, record in ipairs(records) do
		local entity = record.orders and entity_map[record.entity_id]
		if entity and entity.valid then
			restore("An order on " .. MachineText.name(entity), GameUtils.write_orders, entity, record.orders, platform.force)
		end
		for _, tile in ipairs(record.type == "space-platform-hub" and record.specific_data.damaged_tiles or {}) do
			restore("Floor damage", platform.damage_tile, {position = tile.position, damage = tile.damage})
		end
	end
	for _, item in ipairs(job.marked_items or {}) do
		if not (item.valid and item.order_deconstruction(platform.force)) then
			job.lost_order = MachineText.name({name = "An item on the floor", position = item.valid and item.position})
				.. " lost its removal order"
		end
	end
end

-- Orders to put items into a machine or take them out, such as a module swap. Each names a slot, and
-- the game drops the parts that do not match what the slot holds.
local function restore_item_orders(job, records, entity_map)
	for _, record in ipairs(records) do
		if EntityCreation.CREATED_LAST[record.type] then
			local ok, order = pcall(Deserializer.create_entity, job.target_surface, record)
			local made = ok and order and order.valid
			if made then entity_map[record.entity_id] = order
			else
				job.lost_order = MachineText.name(record) .. " could not be placed on the copy"
				log("[Import] " .. job.lost_order .. ": " .. tostring(ok and "nothing to attach it to" or order))
			end
			local count = made and "entities_created" or "entities_failed"
			job.metrics[count] = (job.metrics[count] or 0) + 1
		end
	end
end

-- Modules and beacons change how much heat a machine can hold. The modules are in, and the beacons
-- that ran on the original run again until the hold stops them in this same tick.
local function restore_burner_heat(records, entity_map, beacons)
	local stored = {}
	for _, record in ipairs(records) do
		local heat = ((record.specific_data or {}).burner or {}).heat
		local entity = heat and entity_map[record.entity_id]
		if entity and entity.valid and entity.burner then stored[#stored + 1] = {entity = entity, heat = heat} end
	end
	GameUtils.run_beacons(beacons, true)
	if not GameUtils.write_burner_heat(stored) then
		-- An efficiency beacon lowers the limit. On the original it had run out of power.
		GameUtils.run_beacons(beacons, false)
		GameUtils.write_burner_heat(stored)
	end
	return stored
end

-- Whether machines may be placed where their surface conditions forbid it, as on the original. A file of an earlier
-- version does not say, so its ship gets what every new platform has.
local function restore_surface_conditions(job)
	local saved = ((job.platform_data or {}).platform or {}).ignore_surface_conditions
	if saved == nil then log("[Import] The payload does not say whether surface conditions were ignored. They apply on the copy.") end
	GameUtils.pcall_warn("[Import] restoring whether surface conditions are ignored", function()
		job.target_surface.ignore_surface_conditions = saved == true
	end)
end

function ImportCompletion.run_phase2(job, batch_size)
	job.metrics = job.metrics or {}
	local entity_map = job.entity_map or {}
	local entities_to_create = job.entities_to_create or {}

	-- Persist only the next phase; inventory scratch objects are released before yielding.
	if not job.phase2_stage then
		Timing.stop(job.job_id, "deferred_beacon_wait")
		local filled = ActiveStateRestoration.with_full_room(job, function()
			return restore_inventories(job, (batch_size or 50) * 10)
		end)
		if not filled then return end
		job.phase2_stage = "held_items"
		return
	end
	if job.phase2_stage == "held_items" then
		PhaseRecorder.start(job, "held_items")
		ActiveStateRestoration.with_full_room(job, function()
			ActiveStateRestoration.restore_held_items_only(entities_to_create, entity_map)
		end)
		PhaseRecorder.stop(job, "held_items")
		-- No yield here. Food in a hand keeps ageing, and the check below compares it with the original.
		job.phase2_stage = "finish"
	end

	local duration_ticks = game.tick - job.started_tick
	local frozen_states = job.frozen_states or {}
	-- Keep injection, the exact cargo gate and activation in one callback: fluid
	-- temperatures and amounts may change if the simulation advances between them.
	PhaseRecorder.start(job, "fluids")
	local fluids_result = FluidRestoration.restore(entities_to_create, entity_map,
		job.platform_data and job.platform_data.fluid_segments)
	PhaseRecorder.stop(job, "fluids")
	job.metrics.fluids_restored = fluids_result and fluids_result.count or 0
	log(string.format("[Import] Frozen-world fluid restoration: %d fluids restored", job.metrics.fluids_restored))
	local stored_energy = restore_stored_energy(entities_to_create, entity_map)
	local temperatures = restore_temperatures(entities_to_create, entity_map)
	local burner_heat = restore_burner_heat(entities_to_create, entity_map, job.running_beacons or {})
	restore_hub_cargo(job)
	restore_orders(job, entities_to_create, entity_map)
	restore_ghost_settings(job, entities_to_create, entity_map)
	restore_item_orders(job, entities_to_create, entity_map)
	GameUtils.pcall_warn("[Import] renewing the hub's own requests", function() ConstructionRequests.relist(job) end)
	restore_surface_conditions(job)

	if job.transfer_id then
		log("[Import] Deferring active state restoration until after the exact transfer gate")
	else
		PhaseRecorder.start(job, "activation")
		ActiveStateRestoration.restore(entities_to_create, entity_map, frozen_states)
		PhaseRecorder.stop(job, "activation")
		CircuitMemory.schedule(job)
	end

	log("[Import] Post-processing complete")

	local message = string.format(
		"[Import Complete] %s (%d entities; %d ticks elapsed)",
		job.platform_name, job.total_entities, duration_ticks
	)
	log(message)

	if job.requester == "RCON" then
		rcon.print(string.format("IMPORT_COMPLETE:%s", job.platform_name))
	end

	Timing.start(job.job_id, "verdict_handling", "inclusive")
	job.metrics.validation_started_tick = game.tick

	local validation_result = nil
	local is_transfer = job.transfer_id ~= nil
	local has_platform_data = job.platform_data ~= nil
	local has_verification = has_platform_data and job.platform_data.verification ~= nil
	local is_restore = has_platform_data and job.platform_data._standaloneImport == true

	if is_transfer and has_verification then
		Timing.start(job.job_id, "verification_preparation")

		local cargo_expectations = {
			item_counts = copy_counts(job.platform_data.verification.item_counts),
			fluid_counts = copy_counts(job.platform_data.verification.fluid_counts),
			tiles = job.tiles_to_place,
		}
		-- Dump slot leftovers that no slot of their machine took are surplus (owner decision): the restore
		-- logged and recorded each one, and they are not expected to arrive.
		local dump_items = job.inventory_overflow_losses and job.inventory_overflow_losses.dump_items
		for key, count in pairs(dump_items or {}) do
			local expected = cargo_expectations.item_counts[key]
			if expected then
				cargo_expectations.item_counts[key] = math.max(expected - count, 0)
			end
			log(string.format("[Import] %d %s left out of the expected totals: dump slot leftovers no slot would take",
				count, key))
		end

		Timing.stop(job.job_id, "verification_preparation")
		Timing.start(job.job_id, "exact_verification")
		local success, result = TransferValidation.validate_import(
			job.target_surface,
			cargo_expectations,
			{ segment_temps = fluids_result and fluids_result.segment_temps, timing_job_id = job.job_id }
		)

		if job.failed_entity_losses and job.failed_entity_losses.entity_count > 0 then
			success = false
			result.success = false
			result.failedStage = result.failedStage or "entities"
			result.mismatchDetails = (result.mismatchDetails and (result.mismatchDetails .. "; ") or "")
				.. (job.first_loss or "Something") .. " could not be placed on the copy"
				.. (job.failed_entity_losses.entity_count > 1
					and string.format(", and %d more", job.failed_entity_losses.entity_count - 1) or "")
		end
		success = EntityCreation.apply_place_verdict(job, success, result)
		success = EntityCreation.apply_belt_orientation_verdict(job, success, result)
		if job.platform_data._standaloneImport ~= true and job.metrics then
			local writes = { failed = job.metrics.inventory_state_failed, declined = job.metrics.inventory_state_declined }
			result.exportStringWrites = writes
			if success and ((writes.failed or 0) > 0 or (writes.declined or 0) > 0) then
				success, result.success, result.failedStage = false, false, "items"
				result.mismatchDetails = "An item in " .. (job.incomplete_item or "the ship")
					.. " could not be restored completely. The server log gives the reason."
			end
		end
		if success and job.platform_data._standaloneImport ~= true then
			local detail, unknown = EntityFlags.check_destination(entities_to_create, entity_map,
				job.platform_data.verification.entity_flags, job.logistic_groups)
			if not detail then detail, unknown = ConstructionRequests.check(job) end
			detail = detail or job.lost_order
			if not detail then detail, unknown = PlatformSchedule.check(job.target_platform, job.imported_schedule) end
			if not detail and job.target_surface.ignore_surface_conditions ~= (job.platform_data.platform.ignore_surface_conditions == true) then
				detail = "The copy did not get the original's setting for ignoring surface conditions"
			end
			if not detail then
				local read, found, unread = pcall(function()
					return ShipSettings.differences(job.platform_data.verification.settings,
						ShipSettings.read(job.target_surface, entities_to_create, entity_map), entities_to_create, job.logistic_groups)
				end)
				if not read then found, unread = {"The copy's settings could not be read: " .. tostring(found)}, true end
				for _, difference in ipairs(found) do log("[Import] " .. difference) end
				detail, unknown = found[1], unread
			end
			if detail then
				success = false
				result.success = false
				result.failedStage = "entities"
				result.mismatchDetails = detail
				if unknown then
					result.measurementAvailable = false
					result.measurementErrors = {detail}
				end
				log("[Import] Required entity state could not be confirmed: " .. detail)
			end
		end
		if (job.metrics and job.metrics.belt_anomalies or 0) > 0 then
			success = false
			result = result or {}
			result.success = false
			result.failedStage = result.failedStage or "belts"
			result.mismatchDetails = string.format(
				"belt side-restore reported %d structural anomalies (bracket/side witness)%s",
				job.metrics.belt_anomalies,
				job.metrics.belt_shape_error and (" — payload refused: " .. job.metrics.belt_shape_error)
					or (job.metrics.belt_restore_error and (" — restore error: " .. job.metrics.belt_restore_error) or ""))
			log("[Import] Verdict REFUSED on belt structural anomalies: " .. tostring(job.metrics.belt_anomalies))
		end
		if is_restore then
			-- The stored copy can be the last one. The ship stays, and the administrator is told what differs.
			result.restoreReport = RestoreReport.read(job, result)
			success, result.success, result.failedStage, result.mismatchDetails = true, true, nil, nil
		end

		Timing.stop(job.job_id, "exact_verification")
		if not success then Timing.fail(job.job_id, "exact_verification") end

		job.metrics.validation_done_tick = game.tick
		validation_result = result
		result.reportedEntityCount = job.total_entities

		if job.failed_entity_losses and job.failed_entity_losses.entity_count > 0 then
			result.failedEntityLosses = job.failed_entity_losses
		end

		if job.inventory_overflow_losses and job.inventory_overflow_losses.total > 0 then
			result.inventoryOverflowLosses = job.inventory_overflow_losses
		end

		if fluids_result and table_size(fluids_result.dropped_fluids or {}) > 0 then
			result.droppedFluids = fluids_result.dropped_fluids
		end
		if fluids_result and table_size(fluids_result.write_rejected or {}) > 0 then
			result.writeRejectedFluids = fluids_result.write_rejected
		end

		if success then ImportReporting.capture_destination(job) end

		-- Finalize and hold in one callback: no simulation tick runs between activation
		-- state restoration and the hold taking ownership of that state.
		if success then
			local prepared, prepare_error = pcall(function()
				if job.target_platform and job.target_platform.valid then
					job.target_platform.paused = false
					log(string.format("[Validation] Platform %s UNPAUSED after successful validation", job.platform_name))
				end
				PhaseRecorder.start(job, "activation")
				local source_transfer = job.platform_data._standaloneImport ~= true and job.transfer_id or nil
				ActiveStateRestoration.restore(job.entities_to_create or {}, job.entity_map or {}, job.frozen_states or {}, source_transfer)
				PhaseRecorder.stop(job, "activation")


				log(string.format("[Validation] Validation passed - platform %s prepared; awaiting source deletion",
					job.platform_name))

				if success and job.park_target and job.target_platform and job.target_platform.valid then
					local tp = job.target_platform
					local ok_pause, err_pause = pcall(function() tp.paused = true end)
					if not ok_pause then
						log(string.format("[Gateway] Pause write failed for %s: %s", job.platform_name, tostring(err_pause)))
					end
					local at_park = tp.space_location ~= nil and tp.space_location.name == job.park_target
					if ok_pause and not at_park then
						local ok_repark, err_repark = pcall(function() tp.space_location = job.park_target end)
						if not ok_repark then
							log(string.format("[Gateway] Re-park write failed for %s at '%s': %s",
								job.platform_name, job.park_target, tostring(err_repark)))
						end
						at_park = tp.valid and tp.space_location ~= nil and tp.space_location.name == job.park_target
						if at_park then
							log(string.format("[Gateway] Platform %s RE-PARKED at '%s' after activation — the schedule had pulled it off the park",
								job.platform_name, job.park_target))
						end
					end
					result.gatewayParked = (ok_pause and at_park) or false
					if ok_pause and at_park then
						log(string.format("[Gateway] Platform %s arrived PAUSED at '%s' (parked at creation)",
							job.platform_name, job.park_target))
					else
						log(string.format("[Gateway] Park INCOMPLETE for %s at '%s' — paused=%s (%s), at_park=%s (location=%s)",
							job.platform_name, job.park_target,
							tostring(ok_pause), tostring(err_pause), tostring(at_park),
							tostring(tp.space_location and tp.space_location.name)))
					end
				end

				if not job.park_target and job.target_platform and job.target_platform.valid then
					local tp = job.target_platform
					local captured_paused = job.platform_data.platform.paused == true
					local settled_paused = captured_paused or job.platform_data._standaloneImport == true
					local ok_captured, err_captured = pcall(function() tp.paused = settled_paused end)
					result.sourcePaused = captured_paused
					result.sourcePausedApplied = ok_captured == true
					if ok_captured then
						log(string.format("[Import] Platform %s settled at paused=%s (captured %s%s, tick %d)",
							job.platform_name, tostring(settled_paused), tostring(captured_paused),
							settled_paused ~= captured_paused and "; manual imports arrive paused" or "", game.tick))
					else
						log(string.format("[Import] Captured pause write failed for %s (captured %s): %s",
							job.platform_name, tostring(captured_paused), tostring(err_captured)))
					end
				end
				local held, hold_or_error = DestinationHold.stage(job.transfer_id, job.target_platform, game.forces[job.force_name or "player"], true, job.preparation_visibility, job.job_id, PlatformLineage.hold_carry(job))
				assert(held, hold_or_error)
				hold_or_error.stored_energy, hold_or_error.burner_heat, hold_or_error.temperatures = stored_energy, burner_heat, temperatures
				hold_or_error.waited = job.waited
				if job.park_target and job.platform_data._standaloneImport ~= true then
					if job.resume_route then hold_or_error.resume_route = true end
					if job.route_hold then hold_or_error.route_hold, hold_or_error.route_hold_planet = true, job.route_hold_planet end
				end
				result.destinationHeld = true
				CircuitMemory.schedule(job)
				if job.platform_data._standaloneImport == true then
					local released, release_error = DestinationHold.go_live(job.transfer_id, job.job_id)
					assert(released, release_error)
					result.destinationHeld = false
				end
			end)
			if not prepared then
				success = false
				result.success = false
				result.failedStage = "destination_hold"
				result.mismatchDetails = "Destination preparation failed: " .. tostring(prepare_error)
				log("[Import] " .. result.mismatchDetails)
			end
		end

		if not success then
			GameUtils.run_beacons(job.running_beacons or {}, false)
			log(string.format(
				"[Transfer Validation Failed] %s",
				result.mismatchDetails or "Unknown error"
			))

			Timing.start(job.job_id, "failure_diagnostics")
			local black_box_ok, black_box_result = pcall(ImportReporting.bank_failure_black_box, job, result)
			Timing.stop(job.job_id, "failure_diagnostics")
			if not black_box_ok or black_box_result ~= true then Timing.fail(job.job_id, "failure_diagnostics") end
			if not black_box_ok or black_box_result ~= true then
				log(string.format("[Validation] ERROR: failed to bank failure black box: %s — "
					.. "discarding the destination anyway (observability never gates the contract; "
					.. "the preserved source is the authoritative evidence)", tostring(black_box_result)))
			end

			local surface_index = job.target_surface and job.target_surface.valid and job.target_surface.index
			if is_restore then
				-- Kept, hidden and held, for the administrator. The end of this function sees to that.
				result.cleanup_failed, result.cleanup_error = true, result.mismatchDetails
			elseif not job.target_platform or not job.target_platform.valid then
				log("[Validation] Failed destination already invalid — nothing to discard")
				sweep_created_logistic_groups(job, surface_index)
			else
				Timing.start(job.job_id, "passenger_evacuation")
				local evacuated, evacuation_err = pcall(Gateway.evacuate_passengers, job.target_platform)
				Timing.stop(job.job_id, "passenger_evacuation")
				if not evacuated then log("[Validation] Destination evacuation failed: " .. tostring(evacuation_err)) end
				local evacuation_confirmed = evacuated and type(evacuation_err) == "table"
					and evacuation_err.success == true and evacuation_err.failures == 0
				if not evacuation_confirmed then Timing.fail(job.job_id, "passenger_evacuation") end
				Timing.start(job.job_id, "destination_recovery")
				local delete_ok, delete_result = pcall(function()
					if not evacuation_confirmed then
						error("Destination evacuation not confirmed: " .. tostring(type(evacuation_err) == "table" and evacuation_err.error or evacuation_err))
					end
					local hold = DestinationHold.get(job.transfer_id)
					if hold and hold.platform_index == job.target_platform.index
						and hold.surface_index == job.target_surface.index then
						return DestinationHold.discard(job.transfer_id, job.job_id)
					end
					return GameUtils.delete_platform(job.target_platform)
				end)
				Timing.stop(job.job_id, "destination_recovery")
				if not delete_ok or delete_result ~= true then Timing.fail(job.job_id, "destination_recovery") end
				if delete_ok and delete_result == true then
					log("[Validation] Failed destination discarded after black-box capture")
					sweep_created_logistic_groups(job, surface_index)
				else
					result.cleanup_failed = true
					result.cleanup_error = string.format("GameUtils.delete_platform failed: %s",
						tostring(delete_ok and (delete_result or "returned false") or delete_result))
					log(string.format("[Validation] ERROR: cleanup_failed for %s: %s",
						tostring(job.platform_name), result.cleanup_error))
				end
			end

		end

	end

	if is_restore and not (is_transfer and has_verification) then
		validation_result = {success = true, restoreReport = RestoreReport.read(job)}
	elseif not (is_transfer and has_verification) and (job.metrics and job.metrics.belt_anomalies or 0) > 0 then
		validation_result = {
			success = false,
			failedStage = "belts",
			mismatchDetails = string.format(
				"belt side-restore reported %d structural anomalies on a non-transfer import%s — platform kept, operation FAILED",
				job.metrics.belt_anomalies,
				job.metrics.belt_shape_error and (" — payload refused: " .. job.metrics.belt_shape_error)
					or (job.metrics.belt_restore_error and (" — restore error: " .. job.metrics.belt_restore_error) or "")),
		}
		log(string.format("[Import FAILED] %s", validation_result.mismatchDetails))
		log("[Import] Non-transfer import FAILED on belt structural anomalies: "
			.. tostring(job.metrics.belt_anomalies))
	end

	job.metrics.validation_completed_tick = game.tick

	local platform = job.target_platform
	local target_identity = platform and platform.valid and platform.surface and platform.surface.valid and {
		platform_index = platform.index, surface_index = platform.surface.index,
		platform_uid = PlatformIdentity(platform), force_name = job.force_name,
	} or nil
	storage.async_job_results[job.job_id] = {
		status = "complete",
		complete = true,
		type = "import",
		job_id = job.job_id,
		platform_name = job.platform_name,
		total_entities = job.total_entities,
		operation_id = job.operation_id, transfer_id = job.transfer_id,
		target_identity = target_identity,
		duration_ticks = duration_ticks,
		progress = 100,
		requester = job.requester,
		validation = validation_result,
		metrics = job.metrics
	}

	ImportReporting.publish(job, validation_result, duration_ticks)

	Timing.stop(job.job_id, "verdict_handling")
	if validation_result and validation_result.success == false then
		Timing.fail(job.job_id, "verdict_handling")
		if validation_result.failedStage == "belts" then Timing.fail(job.job_id, "belts") end
	end
	TransactionHistory.record_import(job, validation_result)
	Timing.finish(job.job_id, validation_result and validation_result.success == false and "failed" or "completed")

	-- Preparation can fail after some entities have already been reactivated.
	if validation_result and validation_result.cleanup_failed and not quarantine(job, validation_result.cleanup_error) then return end
	JobResults.prune(25)

	storage.async_jobs[job.job_id] = nil
end

return ImportCompletion
