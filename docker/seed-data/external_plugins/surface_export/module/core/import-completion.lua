local Timing = require("modules/surface_export/utils/operation-timing")
local Deserializer = require("modules/surface_export/core/deserializer")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local FluidRestoration = require("modules/surface_export/import_phases/fluid_restoration")
local EntityStateRestoration = require("modules/surface_export/import_phases/entity_state_restoration")
local BeltRestoration = require("modules/surface_export/import_phases/belt_restoration")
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
local Util = require("modules/surface_export/utils/util")
local PhaseProfiler = require("modules/surface_export/utils/phase-profiler")
local PhaseRecorder = require("modules/surface_export/utils/phase-recorder")
local JobResults = require("modules/surface_export/core/job-results")
local PlatformIdentity = require("modules/surface_export/utils/platform-identity")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")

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

local function restore_belt_batch(job)
	local entity_map = job.entity_map or {}
	local entities_to_create = job.entities_to_create or {}

	PhaseRecorder.start(job, "belts")
	local belts_result
	local more_belts = false
	local side_groups = job.platform_data and job.platform_data.belt_side_groups
	if side_groups and #side_groups > 0 then
		local total_side_groups = #side_groups
		local placed, unplaced, anomalies
		local shape_ok, shape_err = true, nil
		if not job.belt_batches then shape_ok, shape_err = BeltRestoration.validate_side_groups(side_groups) end
		if not shape_ok then
			log(string.format("[Import] belt_side_groups REFUSED (malformed payload): %s", tostring(shape_err)))
			job.metrics.belt_shape_error = tostring(shape_err)
			placed, unplaced, anomalies = 0, 0, 1
		else
			if not job.belt_batches then
				local cfg = storage.surface_export_config or {}
				local ok_plan, plan = pcall(BeltBatches.plan, side_groups, entity_map, cfg.belt_batch_size or 500)
				if not ok_plan then
					log("[Import] Belt batch planning failed; using one atomic batch: " .. tostring(plan))
					local indices = {}; for i in ipairs(side_groups) do indices[#indices + 1] = i end
					plan = { batches = {{ indices = indices, cost = 0 }}, cursor = 1, networks = 1 }
				end
				plan.placed, plan.unplaced, plan.anomalies, plan.state = 0, 0, 0, {}
				job.belt_batches = plan
				job.metrics.belt_networks = plan.networks
				log(string.format("[Import] Belt restoration: %d network(s), %d batch(es)%s", plan.networks,
					#plan.batches, plan.atomic_reason and ("; atomic: " .. plan.atomic_reason) or ""))
			end
			local progress = job.belt_batches
			local batch = progress.batches[progress.cursor]
			local slice = {}; for _, i in ipairs(batch.indices) do slice[#slice + 1] = side_groups[i] end
			side_groups = slice
			job.metrics.belt_restore_batches = (job.metrics.belt_restore_batches or 0) + 1
			job.metrics.belt_max_batch_work = math.max(job.metrics.belt_max_batch_work or 0, batch.cost)
			local restore_fn = BeltRestoration.restore_side_groups
			local ok_restore, r_placed, r_unplaced, r_anomalies, _, r_state = pcall(restore_fn, side_groups,
				entity_map, job.target_platform and job.target_platform.name or job.platform_name)
			if not ok_restore then
				log(string.format("[Import] belt side-restore THREW (routed to verdict, never error()): %s",
					tostring(r_placed)))
				job.metrics.belt_restore_error = tostring(r_placed)
				placed, unplaced, anomalies = progress.placed, progress.unplaced, progress.anomalies + 1
			else
				progress.placed = progress.placed + r_placed
				progress.unplaced = progress.unplaced + r_unplaced
				progress.anomalies = progress.anomalies + r_anomalies
				placed, unplaced, anomalies = progress.placed, progress.unplaced, progress.anomalies
				if r_state then
					for key, value in pairs(r_state) do progress.state[key] = (progress.state[key] or 0) + value end
					r_state = progress.state
					job.metrics.belt_state_applied = r_state.applied
					job.metrics.belt_state_unmatched = r_state.unmatched
					job.metrics.belt_state_failed = r_state.failed
					job.metrics.belt_state_merge_discarded = r_state.merge_discarded
					job.metrics.belt_state_declined = r_state.declined
				end
				if not r_state or r_state.failed ~= 0 or r_state.declined ~= 0
					or r_state.unmatched ~= 0 or r_state.merge_discarded ~= 0 then
					job.metrics.belt_restore_error = "Belt stack state restoration incomplete"
					anomalies = anomalies + 1
				end
				progress.cursor = progress.cursor + 1
				more_belts = unplaced == 0 and anomalies == 0 and progress.cursor <= #progress.batches
					and (progress.state.failed or 0) == 0 and (progress.state.unmatched or 0) == 0
					and (progress.state.declined or 0) == 0
			end
		end
		belts_result = { items_restored = placed, attribution = nil }
		job.metrics.belt_side_groups = total_side_groups
		job.metrics.belt_unplaced = unplaced
		job.metrics.belt_anomalies = anomalies
		if unplaced > 0 then
			log(string.format("[Import] Side restore UNPLACED: placed=%d unplaced=%d", placed, unplaced))
		end
		if anomalies > 0 then
			log(string.format("[Import] BELT ANOMALIES: %d (placed=%d unplaced=%d) — verdict will refuse",
				anomalies, placed, unplaced))
		end
	else
		local has_belt_items = false
		for _, entity_data in ipairs(entities_to_create or {}) do
			local line_list = entity_data.specific_data and entity_data.specific_data.items
			if type(line_list) == "table" then
				for _, line_data in ipairs(line_list) do
					if type(line_data) == "table" and line_data.line ~= nil
						and type(line_data.items) == "table" and #line_data.items > 0 then
						has_belt_items = true
						break
					end
				end
			end
			if has_belt_items then break end
		end
		if has_belt_items then
			log("[Import] REFUSED: payload carries belt items but no belt_side_groups (export predates captured source positions)"
				.. " — re-export from the source with the current version")
			job.metrics.belt_shape_error = "payload predates captured source positions (no belt_side_groups); the legacy restore is deleted"
			job.metrics.belt_anomalies = 1
		end
		belts_result = { items_restored = 0 }
	end
	PhaseRecorder.stop(job, "belts")
	job.metrics.belt_items_restored = belts_result and belts_result.items_restored or 0
	if more_belts then return false end
	job.belt_batches = nil
	return true
end

function ImportCompletion.run_phase1(job)
	local entity_map = job.entity_map or {}
	local entities_to_create = job.entities_to_create or {}

	if not job.phase1_started then
		PlatformHubMapping.restore_hub(job)
		job.phase1_started = true
		return
	end

	if not job.belts_complete then
		job.belts_complete = restore_belt_batch(job)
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
					Deserializer.restore_inventories(entity, entity_data, job.inventory_overflow_losses, inv_item_state)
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
			if not ok then log(string.format("[Import] Stored energy write failed for %s: %s", record.name, tostring(err))) end
			stored[#stored + 1] = { entity = entity, energy = energy }
		end
	end
	return stored
end

local function restore_hub_cargo(job)
	PhaseRecorder.start(job, "hub")
	local item_state = Deserializer.new_item_state_session()
	local ok, err = pcall(PlatformHubMapping.restore_hub, job, item_state)
	Deserializer.release_item_state_session(item_state)
	record_item_state(job, item_state)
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
			restore("An order on " .. entity.name, GameUtils.write_orders, entity, record.orders, platform.force)
		end
		for _, tile in ipairs(record.type == "space-platform-hub" and record.specific_data.damaged_tiles or {}) do
			restore("Floor damage", platform.damage_tile, {position = tile.position, damage = tile.damage})
		end
	end
	for _, item in ipairs(job.marked_items or {}) do
		if not (item.valid and item.order_deconstruction(platform.force)) then
			job.lost_order = "An item on the floor lost its removal order"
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
				job.lost_order = record.type .. " was not restored: " .. tostring(ok and "nothing to attach it to" or order)
				log("[Import] " .. job.lost_order)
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
	local burner_heat = restore_burner_heat(entities_to_create, entity_map, job.running_beacons or {})
	restore_hub_cargo(job)
	restore_orders(job, entities_to_create, entity_map)
	restore_ghost_settings(job, entities_to_create, entity_map)
	restore_item_orders(job, entities_to_create, entity_map)
	GameUtils.pcall_warn("[Import] renewing the hub's own requests", function() ConstructionRequests.relist(job) end)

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

	if is_transfer and has_verification then
		Timing.start(job.job_id, "verification_preparation")

		local cargo_expectations = {
			item_counts = copy_counts(job.platform_data.verification.item_counts),
			fluid_counts = copy_counts(job.platform_data.verification.fluid_counts),
			tiles = job.tiles_to_place,
		}
		local injected_item_loss
		do
			local _cfg2 = storage.surface_export_config
			if _cfg2 and _cfg2.debug_mode and _cfg2.test_force_item_loss and _cfg2.test_force_item_loss > 0 then
				local n_want = _cfg2.test_force_item_loss
				_cfg2.test_force_item_loss = nil
				local ents = job.target_surface.find_entities_filtered({})
				local totals = {}
				for _, ent in ipairs(ents) do
					if ent.valid then
						local ok, maxi = pcall(function() return ent.get_max_inventory_index() end) -- intentional probe; failure expected per-entity, no log
						if ok and maxi then
							for ii = 1, maxi do
								local inv = ent.get_inventory(ii)
								if inv and inv.valid and not inv.is_empty() then
									for si = 1, #inv do
										local stack = inv[si]
										if stack.valid_for_read then
											local q = (stack.quality and stack.quality.name) or "normal"
											local key = stack.name .. "|" .. q
											local e = totals[key]
											if not e then e = { name = stack.name, quality = q, count = 0 }; totals[key] = e end
											e.count = e.count + stack.count
										end
									end
								end
							end
						end
					end
				end
				local best
				for _, e in pairs(totals) do
					if not best or e.count > best.count then best = e end
				end
				local removed = 0
				if best then
					for _, ent in ipairs(ents) do
						if removed >= n_want then break end
						if ent.valid then
							local r = ent.remove_item({ name = best.name, count = n_want - removed, quality = best.quality })
							removed = removed + (r or 0)
						end
					end
				end
				injected_item_loss = { name = best and best.name, removed = removed }
				log(string.format("[TEST HOOK] Forced item loss: removed %d %s (quality=%s) from destination (requested %d)",
					removed, best and best.name or "?", best and best.quality or "?", n_want))
			end
		end

		do
			local _fluid_cfg = storage.surface_export_config
			if _fluid_cfg and _fluid_cfg.debug_mode and _fluid_cfg.test_force_fluid_loss
				and _fluid_cfg.test_force_fluid_loss > 0 then
				local n_want = _fluid_cfg.test_force_fluid_loss
				_fluid_cfg.test_force_fluid_loss = nil
				local best_key, best_amount = nil, -1
				for key, amount in pairs(cargo_expectations.fluid_counts or {}) do
					if type(amount) == "number" and amount > best_amount then
						best_key, best_amount = key, amount
					end
				end
				if best_key then
					local fluid_name = Util.parse_fluid_temp_key(best_key)
					local missing_key = Util.make_fluid_temp_key(fluid_name, -99999)
					local expected_loss = math.max(n_want, 1500)
					cargo_expectations.fluid_counts[missing_key] =
						(cargo_expectations.fluid_counts[missing_key] or 0) + expected_loss
					log(string.format("[TEST HOOK] Forced fluid loss: inflated missing expected %s by %.1f (largest real key %s=%.1f)",
						missing_key, expected_loss, best_key, best_amount))
				else
					log(string.format("[TEST HOOK] Forced fluid loss requested %.1f but no expected fluid key existed", n_want))
				end
			end
		end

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
		PhaseProfiler.start(job.job_id, "validation")
		local success, result = TransferValidation.validate_import(
			job.target_surface,
			cargo_expectations,
			{ segment_temps = fluids_result and fluids_result.segment_temps, timing_job_id = job.job_id }
		)

		if injected_item_loss then result.injectedItemLoss = injected_item_loss end
		local _cfg = storage.surface_export_config
		if _cfg and _cfg.debug_mode and _cfg.test_force_validation_failure then
			_cfg.test_force_validation_failure = nil
			success = false
			result = result or {}
			result.itemCountMatch = false
			result.fluidCountMatch = false
			result.failedStage = "items"
			result.success = false
			result.mismatchDetails = "TEST: forced validation failure (rollback safety test)"
			result.message = "TEST: validation failure forced (test_force_validation_failure)"
			result.testForcedFailure = true
			log("[TEST HOOK] Forcing validation failure to exercise rollback")
		end
		if job.failed_entity_losses and job.failed_entity_losses.entity_count > 0 then
			success = false
			result.success = false
			result.failedStage = result.failedStage or "entities"
			result.mismatchDetails = (result.mismatchDetails and (result.mismatchDetails .. "; ") or "")
				.. string.format("%d entities failed to restore", job.failed_entity_losses.entity_count)
			result.testForcedEntityFailure = job.test_forced_entity_failure or nil
		end
		success = EntityCreation.apply_belt_orientation_verdict(job, success, result)
		if job.platform_data._standaloneImport ~= true and job.metrics then
			local writes = { failed = job.metrics.inventory_state_failed, declined = job.metrics.inventory_state_declined }
			result.exportStringWrites = writes
			if success and ((writes.failed or 0) > 0 or (writes.declined or 0) > 0) then
				success, result.success, result.failedStage = false, false, "items"
				result.mismatchDetails = "An item could not be restored completely"
			end
		end
		if success and job.platform_data._standaloneImport ~= true then
			local detail, unknown = EntityFlags.check_destination(entities_to_create, entity_map,
				job.platform_data.verification.entity_flags, job.logistic_groups)
			if not detail then detail, unknown = ConstructionRequests.check(job) end
			detail = detail or job.lost_order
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

		PhaseProfiler.stop(job.job_id, "validation")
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
				hold_or_error.stored_energy, hold_or_error.burner_heat = stored_energy, burner_heat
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

			local config = storage.surface_export_config or {}
			local surface_index = job.target_surface and job.target_surface.valid and job.target_surface.index
			local preserve_failed = config.debug_mode == true and config.preserve_failed_destination == true
			if not job.target_platform or not job.target_platform.valid then
				log("[Validation] Failed destination already invalid — nothing to discard"
					.. (preserve_failed and "; preserve_failed_destination stays ARMED (nothing to preserve)" or ""))
				sweep_created_logistic_groups(job, surface_index)
			elseif preserve_failed then
				config.preserve_failed_destination = nil
				result.destinationPreserved = true
				log("[Validation] Failed destination preserved paused by one-shot debug configuration; flag consumed")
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

	if not (is_transfer and has_verification) and (job.metrics and job.metrics.belt_anomalies or 0) > 0 then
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
	Timing.finish(job.job_id, validation_result and validation_result.success == false and "failed" or "completed")
	ImportReporting.record_performance(job, validation_result)

	-- Preparation can fail after some entities have already been reactivated.
	-- A retained debug copy must never run or authorize source deletion.
	if validation_result and (validation_result.cleanup_failed
		or (validation_result.destinationPreserved and validation_result.failedStage == "destination_hold"))
		and not quarantine(job, validation_result.cleanup_error or validation_result.mismatchDetails) then return end
	JobResults.prune(25)

	storage.async_jobs[job.job_id] = nil
end

return ImportCompletion
