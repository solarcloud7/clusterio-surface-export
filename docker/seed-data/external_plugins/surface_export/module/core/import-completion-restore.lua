local Deserializer = require("modules/surface_export/core/deserializer")
local EntityCreation = require("modules/surface_export/import_phases/entity_creation")
local PlatformHubMapping = require("modules/surface_export/import_phases/platform_hub_mapping")
local GameUtils = require("modules/surface_export/utils/game-utils")
local GhostSettings = require("modules/surface_export/utils/ghost-settings")
local DestinationHold = require("modules/surface_export/core/destination-hold")
local PhaseRecorder = require("modules/surface_export/utils/phase-recorder")
local PlatformLineage = require("modules/surface_export/utils/platform-lineage")
local MachineText = require("modules/surface_export/utils/machine-text")

local ImportCompletionRestore = {}

-- An exception can follow a partial write or a published verdict. Never replay that
-- callback. Retain the job for diagnosis and quarantine its destination for review.
function ImportCompletionRestore.quarantine(job, err)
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

function ImportCompletionRestore.copy_counts(counts)
	local copy = {}
	for key, amount in pairs(counts or {}) do copy[key] = amount end
	return copy
end

-- Another ship or a player can have joined a list since this import brought it. Deleting it would
-- take the name from their sections, so delete only what nobody else uses.
function ImportCompletionRestore.sweep_created_logistic_groups(job, surface_index)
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
function ImportCompletionRestore.log_missing_builders(records)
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

-- A held platform still removes marked machines, so this runs in the tick of the final check.
function ImportCompletionRestore.restore_ghost_settings(job, entities_to_create, entity_map)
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
		GameUtils.pcall_warn("[Import] Ghost settings were not restored", function()
			GhostSettings.write(ghost.entity, ghost.settings)
		end)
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

function ImportCompletionRestore.restore_inventories(job, budget)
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
function ImportCompletionRestore.restore_stored_energy(records, entity_map)
	local stored = {}
	for _, record in ipairs(records) do
		local energy = GameUtils.ENERGY_STORAGE_TYPES[record.type] and (record.specific_data or {}).energy
		local entity = energy and entity_map[record.entity_id]
		if entity and entity.valid then
			GameUtils.pcall_warn("[Import] Stored energy write failed for " .. MachineText.name(record), function()
				entity.energy = energy
			end)
			stored[#stored + 1] = { entity = entity, energy = energy }
		end
	end
	return stored
end

-- Heat flowed between the copy's reactors and pipes while it was built. The hold repeats this on release.
function ImportCompletionRestore.restore_temperatures(records, entity_map)
	local stored = {}
	for _, record in ipairs(records) do
		local degrees = tonumber((record.specific_data or {}).temperature)
		local entity = degrees and entity_map[record.entity_id]
		if entity and entity.valid then stored[#stored + 1] = {entity = entity, temperature = degrees} end
	end
	GameUtils.write_temperature(stored)
	return stored
end

function ImportCompletionRestore.restore_hub_cargo(job)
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
function ImportCompletionRestore.restore_orders(job, records, entity_map)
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
function ImportCompletionRestore.restore_item_orders(job, records, entity_map)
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
function ImportCompletionRestore.restore_burner_heat(records, entity_map, beacons)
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
function ImportCompletionRestore.restore_surface_conditions(job)
	local saved = ((job.platform_data or {}).platform or {}).ignore_surface_conditions
	if saved == nil then log("[Import] The payload does not say whether surface conditions were ignored. They apply on the copy.") end
	GameUtils.pcall_warn("[Import] restoring whether surface conditions are ignored", function()
		job.target_surface.ignore_surface_conditions = saved == true
	end)
end

return ImportCompletionRestore
