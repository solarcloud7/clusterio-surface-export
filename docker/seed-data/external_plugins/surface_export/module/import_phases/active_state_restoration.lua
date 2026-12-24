local GameUtils = require("modules/surface_export/utils/game-utils")
local Deserializer = require("modules/surface_export/core/deserializer")
local FurnaceProgress = require("modules/surface_export/import_phases/furnace_progress")
local MachineText = require("modules/surface_export/utils/machine-text")

local ActiveStateRestoration = {}

ActiveStateRestoration.MINING_PROGRESS_BUDGET_TICKS = 300

local ACTIVATABLE_ENTITY_TYPES = GameUtils.ACTIVATABLE_ENTITY_TYPES

local function restore_inserter_held(entity, entity_data)
    if entity.type ~= "inserter" then return 0, 0 end
    local sd = entity_data.specific_data
    if not (sd and sd.held_item and entity.held_stack) then return 0, 0 end
    local want = sd.held_item.count or 1
    local have = entity.held_stack.valid_for_read and entity.held_stack.count or 0
    -- Never overwrite an occupied hand on the activation pass. The transfer
    -- verdict must see any incomplete placement, including a short stack.
    if have > 0 then return have, math.max(0, want - have) end
    -- A limit that was lowered by hand or by a circuit stops a new fill, but not what the hand already holds.
    local control = entity.get_control_behavior()
    local by_circuit = control and control.circuit_set_stack_size
    if by_circuit then control.circuit_set_stack_size = false end
    local limit = entity.inserter_stack_size_override
    entity.inserter_stack_size_override = 0
    local ok, placed, err = pcall(Deserializer.place_stack, entity.held_stack, sd.held_item)
    entity.inserter_stack_size_override = limit
    if by_circuit then control.circuit_set_stack_size = true end
    if not ok or not placed then
        log(string.format("[Import] Failed to restore held item '%s' x%d of %s: %s",
            sd.held_item.name or "?", want, MachineText.name(entity), tostring(ok and err or placed)))
    end
    local got = entity.held_stack.valid_for_read and entity.held_stack.count or 0
    return got, math.max(0, want - got)
end

-- The highest value Factorio accepts for either inserter bonus.
local MOST_ROOM = 254

-- Inserter research limits how much a hand and a machine's ingredient slots take, but they keep and use
-- what they already hold, which can be more than their own server allows. So they are filled with the most
-- room there is. The bonuses return to their own values before this tick ends, so nothing else ever runs
-- with the raised ones.
function ActiveStateRestoration.with_full_room(job, fill)
    local force = game.forces[job.force_name or "player"]
    local own = {}
    for _, bonus in ipairs(force and GameUtils.INSERTER_BONUSES or {}) do own[bonus] = force[bonus] end
    local ok, result = pcall(function()
        for bonus in pairs(own) do force[bonus] = MOST_ROOM end
        return fill()
    end)
    for bonus, value in pairs(own) do force[bonus] = value end
    if not ok then error(result, 0) end
    return result
end

function ActiveStateRestoration.restore_held_items_only(entities_to_create, entity_map)
    local restored = 0
    local failed = 0
    for _, entity_data in ipairs(entities_to_create) do
        local entity = entity_map[entity_data.entity_id]
        if entity and entity.valid and entity.type == "inserter"
           and entity_data.specific_data
           and entity_data.specific_data.held_item
           and entity.held_stack then
            local want = entity_data.specific_data.held_item.count or 1
            local have = entity.held_stack.valid_for_read and entity.held_stack.count or 0
            if have < want then
                local got, short = restore_inserter_held(entity, entity_data)
                restored = restored + math.max(0, got - have)
                failed = failed + short
            end
        end
    end
    if restored > 0 or failed > 0 then
        log(string.format("[Import] Pre-validation held-item restore: %d restored, %d failed (machines stay inactive)",
            restored, failed))
    end
    return restored, failed
end

function ActiveStateRestoration.queue_mining_progress(entity, sd)
    storage.pending_mining_progress = storage.pending_mining_progress or {}
    storage.pending_mining_progress[#storage.pending_mining_progress + 1] = {
        entity = entity,
        mining_progress = sd.mining_progress,
        bonus_mining_progress = sd.bonus_mining_progress,
        expires_tick = game.tick + ActiveStateRestoration.MINING_PROGRESS_BUDGET_TICKS,
    }
end

function ActiveStateRestoration.has_resource_in_mining_area(entity)
    local ok, found = pcall(function()
        local radius = entity.prototype.mining_drill_radius or 0
        local pos = entity.position
        return entity.surface.count_entities_filtered{
            type = "resource",
            area = { { pos.x - radius, pos.y - radius }, { pos.x + radius, pos.y + radius } },
        } > 0
    end)
    if not ok then
        log(string.format("[Import] resource scan under '%s' failed (record kept): %s",
            tostring(entity.name), tostring(found)))
        return true
    end
    return found
end

-- A drill can wait for many ticks, so a failed read is logged once.
local function read_drill(rec, member)
    local ok, value = pcall(function() return rec.entity[member] end)
    if ok then return value end
    rec.unread = rec.unread or {}
    if not rec.unread[member] then
        log(string.format("[Import] %s of %s could not be read, so its mining progress waits: %s",
            member, MachineText.name(rec.entity), tostring(value)))
        rec.unread[member] = true
    end
end

function ActiveStateRestoration.service_pending_mining_progress()
    local pending = storage.pending_mining_progress
    if not pending or #pending == 0 then return end
    local budget = ActiveStateRestoration.MINING_PROGRESS_BUDGET_TICKS
    local keep = {}
    for _, rec in ipairs(pending) do
        local done = true
        if not (rec.entity and rec.entity.valid) then
            log(string.format("[Import] deferred mining_progress DROPPED: entity invalid (captured %s)",
                tostring(rec.mining_progress)))
        else
            if read_drill(rec, "mining_target") ~= nil then
                for _, field in ipairs({ "mining_progress", "bonus_mining_progress" }) do
                    if rec[field] then
                        local w_ok, w_err = pcall(function() rec.entity[field] = rec[field] end)
                        if not w_ok then
                            log(string.format("[Import] deferred %s write failed for '%s': %s",
                                field, tostring(rec.entity.name), tostring(w_err)))
                        end
                    end
                end
            else
                if read_drill(rec, "active") == false then
                    if ActiveStateRestoration.has_resource_in_mining_area(rec.entity) then
                        rec.expires_tick = game.tick + budget
                        done = false
                    else
                        log(string.format(
                            "[Import] deactivated '%s' on '%s' has no resource in its mining area — captured mining_progress %s DROPPED",
                            tostring(rec.entity.name), tostring(rec.entity.surface.name), tostring(rec.mining_progress)))
                    end
                elseif game.tick < rec.expires_tick then
                    done = false
                else
                    log(string.format(
                        "[Import] mining_target never bound for '%s' on '%s' within %d ticks — captured mining_progress %s DROPPED",
                        tostring(rec.entity.name), tostring(rec.entity.surface.name), budget, tostring(rec.mining_progress)))
                end
            end
        end
        if not done then keep[#keep + 1] = rec end
    end
    storage.pending_mining_progress = (#keep > 0) and keep or nil
end

function ActiveStateRestoration.service_pending_progress()
    ActiveStateRestoration.service_pending_mining_progress()
    FurnaceProgress.process_tick()
end

-- An uploaded ship keeps the machine switched off. A transfer still has its original.
local function not_switched_on(entity, transfer_id, reason)
    log(string.format("[Import] %s stays switched off: %s", MachineText.name(entity), tostring(reason)))
    if transfer_id then
        error(MachineText.name(entity) .. " ran on the original and could not be switched on again on the copy. The server log gives the reason.", 0)
    end
end

function ActiveStateRestoration.restore(entities_to_create, entity_map, frozen_states, transfer_id)
    log("[Import] Restoring original active states (final step)...")
    frozen_states = frozen_states or {}
    
    local activated_count = 0
    local kept_inactive_count = 0
    local skipped_count = 0
    local held_items_restored = 0
    local held_items_failed = 0
    
    for _, entity_data in ipairs(entities_to_create) do
        local entity = entity_map[entity_data.entity_id]
        
        if not entity or not entity.valid then
            goto continue
        end

        local was_active = frozen_states[entity_data.entity_id]
        if was_active == nil and entity_data.entity_id ~= nil then
            was_active = frozen_states[tostring(entity_data.entity_id)]
        end

        if was_active == nil then
            was_active = true
        end
        
        local read_ok, is_active = pcall(function() return entity.active end)
        if not read_ok or is_active == nil then
            not_switched_on(entity, was_active and transfer_id, "the game did not say whether it runs: " .. tostring(is_active))
            skipped_count = skipped_count + 1
            goto continue
        end

        if was_active then
            if not is_active then
                -- Whether it runs now also depends on power and circuits, so ask for the switch itself.
                local wake_ok, still_off = pcall(function()
                    entity.disabled_by_script = false
                    return entity.disabled_by_script
                end)
                if wake_ok and still_off == false then
                    activated_count = activated_count + 1
                else
                    not_switched_on(entity, transfer_id, still_off)
                end
            end

            local restored, failed = restore_inserter_held(entity, entity_data)
            held_items_restored = held_items_restored + restored
            held_items_failed = held_items_failed + failed
        else
            if entity.type == "inserter"
               and entity_data.specific_data
               and entity_data.specific_data.held_item
               and entity.held_stack
               and not entity.held_stack.valid_for_read then
                local restored, failed = restore_inserter_held(entity, entity_data)
                held_items_restored = held_items_restored + restored
                held_items_failed = held_items_failed + failed
            end

            if is_active then
                local off_ok, off_err = pcall(function() entity.disabled_by_script = true end)
                if not off_ok then
                    log(string.format("[Import] keep-inactive failed for '%s': %s",
                        tostring(entity.name), tostring(off_err)))
                end
            end
            kept_inactive_count = kept_inactive_count + 1
        end

        local sd = entity_data.specific_data
        if sd and sd.mining_progress and entity.type == "mining-drill" then
            ActiveStateRestoration.queue_mining_progress(entity, sd)
        end
        if entity.type == "furnace" and sd and ((sd.recipe and sd.crafting_progress or 0) > 0 or (sd.bonus_progress or 0) > 0) then
            FurnaceProgress.restore(entity, sd, was_active, transfer_id)
        end
        
        ::continue::
    end
    
    log(string.format("[Import] Active state restoration complete: %d activated, %d kept inactive, %d skipped, held items: %d restored / %d failed",
        activated_count, kept_inactive_count, skipped_count, held_items_restored, held_items_failed))

    if activated_count > 0 then
        log(string.format("[Import] Activated %d entities (restored to original state)", activated_count))
    end

    local segmented_units = 0
    for _, entity_data in ipairs(entities_to_create) do
        local wanted = entity_data.specific_data and entity_data.specific_data.segmented_unit
        local entity = wanted and entity_map[entity_data.entity_id]
        if wanted and entity and entity.valid
           and Deserializer.restore_segmented_unit_state(entity, wanted) then
            segmented_units = segmented_units + 1
        end
    end
    if segmented_units > 0 then
        log(string.format("[Import] Segmented-unit activity mode re-asserted after activation for %d unit(s)",
            segmented_units))
    end
end

return ActiveStateRestoration
