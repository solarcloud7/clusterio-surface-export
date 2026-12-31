local EntityScanner = require("modules/surface_export/export_scanners/entity-scanner")
local Deserializer = require("modules/surface_export/core/deserializer")
local BeltRestoration = require("modules/surface_export/import_phases/belt_restoration")
local EntityStateRestoration = require("modules/surface_export/import_phases/entity_state_restoration")
local ActiveStateRestoration = require("modules/surface_export/import_phases/active_state_restoration")
local FluidRestoration = require("modules/surface_export/import_phases/fluid_restoration")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local FluidRegistry = require("modules/surface_export/export_scanners/fluid-registry")
local Util = require("modules/surface_export/utils/util")
local GameUtils = require("modules/surface_export/utils/game-utils")

local SelectionLabExec = {}

local BELT_LINE_TYPES = Util.BELT_ENTITY_TYPES
local UNBLOCKABLE_RECORD_TYPES = { ["item-request-proxy"] = true, ["item-on-ground"] = true }

local function footprint_area(rec)
	local proto = prototypes.entity[rec.name]
	if proto and proto.collision_box then
		local cb = proto.collision_box
		return {
			{ math.floor(rec.position.x + cb.left_top.x), math.floor(rec.position.y + cb.left_top.y) },
			{ math.ceil(rec.position.x + cb.right_bottom.x), math.ceil(rec.position.y + cb.right_bottom.y) },
		}
	end
	log(string.format("[SelectionLab] no collision_box for %s — 1x1 blocker fallback", tostring(rec.name)))
	return {
		{ rec.position.x - 0.5, rec.position.y - 0.5 },
		{ rec.position.x + 0.5, rec.position.y + 0.5 },
	}
end

local function paste_touches_live_fluid_network(entity_map)
	local pasted = {}
	for _, e in pairs(entity_map) do
		if e and e.valid and e.unit_number then pasted[e.unit_number] = true end
	end
	for _, e in pairs(entity_map) do
		if e and e.valid then
			local ok, per_box = pcall(function() return e.fluidbox_neighbours end)
			if not ok then
				log("[SelectionLab] fluid neighbour probe failed: " .. tostring(per_box))
				return true
			end
			for _, neighbours in ipairs(per_box or {}) do
				for _, owner in ipairs(neighbours or {}) do
					if owner and owner.valid and owner.unit_number and not pasted[owner.unit_number] then
						return true
					end
				end
			end
		end
	end
	return false
end

function SelectionLabExec.translate(rec, offset)
	local copy = {}
	for k, v in pairs(rec) do copy[k] = v end
	copy.position = { x = rec.position.x + offset.x, y = rec.position.y + offset.y }
	local sd = rec.specific_data
	if sd and sd.target_position then
		copy.specific_data = {}
		for k, v in pairs(sd) do copy.specific_data[k] = v end
		copy.specific_data.target_position = {
			x = sd.target_position.x + offset.x,
			y = sd.target_position.y + offset.y,
		}
	end
	return copy
end

local function blocking_entities(surface, rec)
	if UNBLOCKABLE_RECORD_TYPES[rec.type] then return {} end
	local blockers = {}
	for _, e in ipairs(surface.find_entities_filtered({ area = footprint_area(rec) })) do
		if e.valid and e.unit_number and e.type ~= "item-entity" then blockers[#blockers + 1] = e end
	end
	return blockers
end

function SelectionLabExec.plan_targets(surface, targets)
	local plan = { clear = {}, conflict = {} }
	for _, t in ipairs(targets) do
		local blockers = blocking_entities(surface, t)
		if #blockers == 0 then
			plan.clear[#plan.clear + 1] = { rec = t }
		else
			plan.conflict[#plan.conflict + 1] = { rec = t, blockers = blockers }
		end
	end
	return plan
end

function SelectionLabExec.plan_paste(surface, cap, offset)
	local targets = {}
	for _, rec in ipairs(cap.records) do targets[#targets + 1] = SelectionLabExec.translate(rec, offset) end
	return SelectionLabExec.plan_targets(surface, targets)
end

local function apply_paste_activation(records, entity_map)
	for _, rec in ipairs(records) do
		local entity = entity_map[rec.entity_id]
		if entity and entity.valid then
			GameUtils.pcall_warn(string.format("[SelectionLab] activation write failed for %s at (%.1f,%.1f)",
				rec.name, rec.position.x, rec.position.y), function()
				entity.disabled_by_script = (rec.lab_active == false)
			end)
			Deserializer.restore_deferred_control_behavior(entity, rec)
			if entity.type == "mining-drill" and rec.specific_data
				and rec.specific_data.mining_progress then
				ActiveStateRestoration.queue_mining_progress(entity, rec.specific_data)
			end
		end
	end
end

local function proxy_last(recs)
	local ordered = {}
	for _, rec in ipairs(recs) do
		if rec.type ~= "item-request-proxy" then ordered[#ordered + 1] = rec end
	end
	for _, rec in ipairs(recs) do
		if rec.type == "item-request-proxy" then ordered[#ordered + 1] = rec end
	end
	return ordered
end

function SelectionLabExec.execute_create_and_restore(surface, recs, player, side_groups, fluid_segments, transactional, ui)
	local records, entity_map = {}, {}
	local created, create_failed = 0, 0
	for _, rec in ipairs(proxy_last(recs)) do
		local ok, entity
		if rec.type == "item-on-ground" then
			ok, entity = pcall(function() return Deserializer.create_ground_item(surface, rec) end)
		else
			ok, entity = pcall(function() return Deserializer.create_entity(surface, rec) end)
		end
		if ok and entity then
			created = created + 1
			records[#records + 1] = rec
			entity_map[rec.entity_id] = entity
			if entity.type ~= "beacon" and entity.type ~= "radar"
				and entity.type ~= "item-request-proxy" then
				GameUtils.pcall_warn(string.format("[SelectionLab] failed to freeze %s at (%.1f,%.1f)",
					rec.name, rec.position.x, rec.position.y), function()
					if GameUtils.script_enabled(entity) then entity.disabled_by_script = true end
				end)
			end
		else
			create_failed = create_failed + 1
			log(string.format("[SelectionLab] create_entity failed for %s at (%.1f,%.1f): %s",
				rec.name, rec.position.x, rec.position.y, ok and "returned nil" or tostring(entity)))
		end
	end
	local function rollback(reason)
		local destroyed = 0
		for _, e in pairs(entity_map) do
			if e and e.valid then e.destroy() destroyed = destroyed + 1 end
		end
		log(string.format("[SelectionLab] TRANSACTION ROLLBACK (%s): destroyed %d created entities", reason, destroyed))
		return nil, nil, created, create_failed, false, reason, {}
	end
	if transactional and create_failed > 0 then
		return rollback(create_failed .. " creation failure(s)")
	end
	local failures = {}
	local function run_restores()
		local function rec_label(rec)
			return string.format("%s at (%.1f,%.1f)", tostring(rec.name), rec.position.x, rec.position.y)
		end
		local function step(label, fn)
			local ok, err = pcall(fn)
			if not ok then
				failures[#failures + 1] = label .. ": " .. tostring(err)
				log(string.format("[SelectionLab] restore step FAILED (%s): %s", label, tostring(err)))
			end
		end
		if side_groups then
			step("belt side-restore", function()
				local placed, unplaced, anomalies = BeltRestoration.restore_side_groups(side_groups, entity_map)
				if unplaced > 0 or anomalies > 0 then
					error(string.format("%d placed, %d UNPLACED, %d anomalies (no fallback)",
						placed, unplaced, anomalies), 0)
				end
			end)
		else
			for _, rec in ipairs(records) do
				if rec.type and BELT_LINE_TYPES[rec.type] and rec.specific_data and rec.specific_data.items then
					local message = rec_label(rec)
						.. ": belt items present but NO side partition was captured — refusing the deleted legacy consolidation restore"
					failures[#failures + 1] = message
					log("[SelectionLab] " .. message)
				end
			end
		end
		for _, rec in ipairs(records) do
			local entity = entity_map[rec.entity_id]
			if entity and entity.valid then
				step(rec_label(rec) .. " entity state", function() Deserializer.restore_entity_state(entity, rec) end)
			end
		end
		step("entity-state batch", function() EntityStateRestoration.restore_all(records, entity_map) end)
		ActiveStateRestoration.with_full_room({force_name = surface.platform and surface.platform.force.name}, function()
			for _, beacons in ipairs({true, false}) do
				for _, rec in ipairs(records) do
					local entity = entity_map[rec.entity_id]
					if entity and entity.valid and (rec.type == "beacon") == beacons then
						step(rec_label(rec) .. " inventories", function() Deserializer.restore_inventories(entity, rec) end)
					end
				end
			end
			step("held items", function() ActiveStateRestoration.restore_held_items_only(records, entity_map) end)
		end)
		if paste_touches_live_fluid_network(entity_map) then
			ui.say(player, "[color=yellow][font=default-bold][SelectionLab][/font][/color] fluids skipped: pasted fluid system connects to live network — fluid restore only runs on isolated pastes",
				{ r = 1, g = 0.7, b = 0.3 })
		else
			step("fluid restore", function() FluidRestoration.restore(records, entity_map, fluid_segments) end)
		end
		apply_paste_activation(records, entity_map)
		if #failures > 0 then
			local summary = string.format("%d restore step(s) failed across %d record(s): %s",
				#failures, #records, table.concat(failures, " | "))
			if transactional then error(summary, 0) end
			ui.say(player, "[color=yellow][font=default-bold][SelectionLab][/font][/color] PARTIAL RESTORE — " .. summary,
				{ r = 1, g = 0.6, b = 0.3 })
		end
	end
	local restore_ok, restore_err = xpcall(run_restores, debug.traceback)
	if not restore_ok then
		log("[SelectionLab] restore error: " .. tostring(restore_err))
		if transactional then
			return rollback("restore error: " .. tostring(restore_err))
		end
		failures[#failures + 1] = "restore aborted: " .. tostring(restore_err)
		apply_paste_activation(records, entity_map)
		if player then
			ui.say(player, "[color=yellow][font=default-bold][SelectionLab][/font][/color] restore error (best-effort path): " .. tostring(restore_err),
				{ r = 1, g = 0.4, b = 0.4 })
		end
	end
	return records, entity_map, created, create_failed, true, nil, failures
end

function SelectionLabExec.journal_created(records, entity_map)
	local created = {}
	for _, rec in ipairs(records) do
		local e = entity_map and entity_map[rec.entity_id]
		created[#created + 1] = {
			name = rec.name,
			unit_number = (e and e.valid and e.unit_number) or nil,
			position = { x = rec.position.x, y = rec.position.y },
		}
	end
	return created
end

local function blocker_guard_reason(entity, player)
	if entity.type == "character" then return "character" end
	if entity.name == "space-platform-hub" then return "platform hub" end
	if entity.force ~= player.force then return "force " .. entity.force.name end
	return nil
end

local function partition_force_targets(surface, recs, player)
	local placeable, refused, guarded_units = {}, {}, {}
	for _, rec in ipairs(recs) do
		local guards = {}
		for _, e in ipairs(blocking_entities(surface, rec)) do
			local reason = blocker_guard_reason(e, player)
			if reason then
				guards[#guards + 1] = string.format("%s (%s)", e.name, reason)
				guarded_units[e.unit_number] = true
			end
		end
		if #guards > 0 then
			refused[#refused + 1] = string.format("%s at (%.1f,%.1f) held by %s",
				tostring(rec.name), rec.position.x, rec.position.y, table.concat(guards, ", "))
		else
			placeable[#placeable + 1] = rec
		end
	end
	local guarded = 0
	for _ in pairs(guarded_units) do guarded = guarded + 1 end
	return placeable, refused, guarded
end

local function snapshot_blockers(surface, recs, player, ui)
	local victims, seen = {}, {}
	for _, rec in ipairs(recs) do
		for _, e in ipairs(blocking_entities(surface, rec)) do
			if not seen[e.unit_number] then
				seen[e.unit_number] = true
				victims[#victims + 1] = { entity = e, name = e.name,
					position = { x = e.position.x, y = e.position.y } }
				if player then ui.draw_box(surface, e.position, ui.CONFLICT_RED, player.index) end
			end
		end
	end
	local belt_pairs = {}
	local registry = FluidRegistry.new()
	InventoryScanner.fluid_registry = registry
	local snapshot_ok, snapshot_err = pcall(function()
		for _, v in ipairs(victims) do
			local snapshot = EntityScanner.serialize_entity(v.entity)
			if snapshot then
				snapshot.lab_active = GameUtils.script_enabled(v.entity)
				v.record = snapshot
				if BELT_LINE_TYPES[v.entity.type] then
					belt_pairs[#belt_pairs + 1] = { entity = v.entity, id = snapshot.entity_id }
				end
			else
				log(string.format(
					"[SelectionLab] blocker %s at (%.1f,%.1f) was invalid at snapshot time — skipped, not journaled",
					v.name, v.position.x, v.position.y))
			end
		end
	end)
	local side_ok, side_groups = true, nil
	if snapshot_ok then
		side_ok, side_groups = pcall(BeltRestoration.capture_side_groups, belt_pairs)
	end
	InventoryScanner.fluid_registry = nil
	if not snapshot_ok then error(snapshot_err, 0) end
	if not side_ok then error(side_groups, 0) end
	return victims, side_groups, FluidRegistry.list(registry)
end

local function destroy_blockers(victims)
	for _, v in ipairs(victims) do
		if v.record and v.entity.valid then
			GameUtils.pcall_warn(string.format("[SelectionLab] destroy raised for blocker %s at (%.1f,%.1f)",
				v.name, v.position.x, v.position.y), function() v.entity.destroy() end)
		end
	end
	local destroyed_records, survivors = {}, {}
	for _, v in ipairs(victims) do
		if v.entity.valid then
			survivors[#survivors + 1] = string.format("%s at (%.1f,%.1f)", v.name, v.position.x, v.position.y)
		elseif v.record then
			destroyed_records[#destroyed_records + 1] = v.record
		end
	end
	return destroyed_records, survivors
end

function SelectionLabExec.force_execute(surface, recs, player, side_groups, fluid_segments, ui)
	local placeable, refused, guarded = partition_force_targets(surface, recs, player)
	local result = { ok = false, created = 0, create_failed = 0, resurrected = 0,
		resurrection_failures = {}, destroyed_records = {}, refused = refused, guarded = guarded }
	if #placeable == 0 then
		result.refused_all = true
		return result
	end
	local victims, blocker_side_groups, blocker_fluid_segments = snapshot_blockers(surface, placeable, player, ui)
	local destroyed_records, survivors = destroy_blockers(victims)
	result.destroyed_records = destroyed_records
	result.destroyed_side_groups = blocker_side_groups
	result.destroyed_fluid_segments = blocker_fluid_segments
	local function resurrect()
		if #destroyed_records == 0 then return end
		local rrecords, _rmap, _rc, _rcf, _rok, _rerr, rfailures =
			SelectionLabExec.execute_create_and_restore(surface, destroyed_records, player,
				blocker_side_groups, blocker_fluid_segments, false, ui)
		result.resurrected = rrecords and #rrecords or 0
		result.resurrection_failures = rfailures or {}
	end
	if #survivors > 0 then
		result.err = string.format("%d blocker(s) survived the destroy pass: %s",
			#survivors, table.concat(survivors, ", "))
		resurrect()
		return result
	end
	local records, entity_map, created, create_failed, exec_ok, exec_err =
		SelectionLabExec.execute_create_and_restore(surface, placeable, player, side_groups, fluid_segments, true, ui)
	result.created = created
	result.create_failed = create_failed
	if not exec_ok then
		result.err = exec_err
		resurrect()
		return result
	end
	result.records = records
	result.entity_map = entity_map
	result.ok = true
	return result
end

return SelectionLabExec
