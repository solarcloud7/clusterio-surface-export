local GameUtils = require("modules/surface_export/utils/game-utils")

local SurfaceLockFreeze = {}

local ACTIVATABLE_ENTITY_TYPES = GameUtils.ACTIVATABLE_ENTITY_TYPES

function SurfaceLockFreeze.has_location(record)
    return type(record.force_name) == "string" and record.force_name ~= ""
        and type(record.platform_index) == "number" and record.platform_index > 0
        and record.platform_index % 1 == 0
end

local function transfer_lock_on(platform)
    local lock = platform and (storage.locked_platforms or {})[platform.index]
    return lock and lock.kind == "transfer" and lock.surface_index == platform.surface.index and lock or nil
end
SurfaceLockFreeze.transfer_lock_on = transfer_lock_on

-- Notes in the lock what each machine was before it changes it.
local function freeze_entities(surface, lock, remove_asteroids)
    local original_states, burner_heat = lock.frozen_states, lock.burner_heat
    local frozen_count = 0
    -- Beacons stop last, after every machine's heat was read with its beacons running.
    local burners, beacons = {}, {}

    local captured_count = 0
    local removed_count = 0
    local entities = surface.find_entities_filtered({})
    for _, entity in pairs(entities) do
        if entity.valid and remove_asteroids and entity.type == "asteroid" then
            local name = entity.name
            local ok, destroyed = pcall(function() return entity.destroy() end)
            if ok and destroyed then
                removed_count = removed_count + 1
            else
                log(string.format("[SurfaceLock] freeze: removing asteroid '%s' failed: %s",
                    tostring(name), tostring(destroyed)))
            end
        elseif entity.valid then
            local burner = entity.burner
            if burner and entity.unit_number and burner.heat > 0 then
                burner_heat[entity.unit_number] = {before = burner.heat}
                burners[#burners + 1] = entity
            end
            local activatable = ACTIVATABLE_ENTITY_TYPES[entity.type]
            local ok, was_enabled = pcall(GameUtils.script_enabled, entity)
            if not ok then
                if activatable then
                    log(string.format("[SurfaceLock] freeze: reading the script state failed for '%s': %s",
                        tostring(entity.name), tostring(was_enabled)))
                end
            elseif activatable then
                original_states[entity.unit_number or GameUtils.make_stable_id(entity)] = was_enabled
                captured_count = captured_count + 1
                if was_enabled then
                    if entity.type == "beacon" then beacons[#beacons + 1] = entity
                    else entity.disabled_by_script = true end
                    frozen_count = frozen_count + 1
                end
            elseif not was_enabled then
                original_states[entity.unit_number or GameUtils.make_stable_id(entity)] = false
                captured_count = captured_count + 1
            end
        end
    end

    GameUtils.run_beacons(beacons, false)
    -- They stop one at a time, so beacons with opposite effects can cut the heat below the machine's own limit.
    for _, entity in ipairs(burners) do burner_heat[entity.unit_number].locked = entity.burner.heat end

    log(string.format("[SurfaceLock] Froze %d entities, captured %d original states, removed %d asteroids",
        frozen_count, captured_count, removed_count))
    lock.frozen_count = frozen_count
end
SurfaceLockFreeze.freeze_entities = freeze_entities

-- Only once the beacons run again and before anything has burned.
local function restore_heat(entities, burner_heat)
    local stored = {}
    for _, entity in pairs(entities) do
        local heat = entity.valid and entity.unit_number and (burner_heat or {})[entity.unit_number]
        if heat then stored[#stored + 1] = {entity = entity, heat = heat.before} end
    end
    local kept, first, refused = GameUtils.write_burner_heat(stored)
    if not kept then
        log(string.format("[SurfaceLock] %d machines did not get the heat back that the lock cut, first %s", #refused, first))
    end
end

function SurfaceLockFreeze.unfreeze_entities(surface, original_states, burner_heat)
    if not original_states or not next(original_states) then
        return 0
    end

    local restored_count = 0
    local entities = surface.find_entities_filtered({})

    for _, entity in pairs(entities) do
        if entity.valid and ACTIVATABLE_ENTITY_TYPES[entity.type] then
            local unit_id = entity.unit_number or GameUtils.make_stable_id(entity)
            local was_active = original_states[unit_id]

            if was_active ~= nil then
                local ok, err = pcall(function() entity.disabled_by_script = not was_active end)
                if not ok then
                    log(string.format("[SurfaceLock] unfreeze: restoring entity.active failed for '%s': %s",
                        tostring(entity.name), tostring(err)))
                elseif was_active then
                    restored_count = restored_count + 1
                end
            end
        end
    end

    restore_heat(entities, burner_heat)

    log(string.format("[SurfaceLock] Restored %d entities to active state", restored_count))
    return restored_count
end

function SurfaceLockFreeze.activate_all(surface)
    local activated_count = 0

    local entities = surface.find_entities_filtered({})
    for _, entity in pairs(entities) do
        if entity.valid then
            GameUtils.pcall_warn("[SurfaceLock] activate_all: activating entity '" .. tostring(entity.name) .. "'", function()
                if entity.is_updatable and entity.disabled_by_script then
                    entity.disabled_by_script = false
                    activated_count = activated_count + 1
                end
            end)
        end
    end

    log(string.format("[SurfaceLock] Activated %d entities", activated_count))
    return activated_count
end

-- Reserve empty hub slots for the whole batch before moving anything. Moving a
-- live stack preserves its identity and metadata. Overflow stays aboard the pod.
function SurfaceLockFreeze.complete_cargo_pods(surface, hub)
    local incoming, outgoing, moves = {}, {}, {}
    local target, limit
    local reserved = {}
    for _, pod in ipairs(surface.find_entities_filtered({type = "cargo-pod"})) do
        local state = pod.cargo_pod_state
        if state == "ascending" or state == "surface_transition" then
            -- A pod for a ship that is being sent turns back, and would land here after this ship was read.
            local station = pod.cargo_pod_destination.station
            local target_surface = station and station.valid and station.surface
            assert(not target_surface or target_surface.index ~= surface.index and not transfer_lock_on(target_surface.platform),
                "A cargo pod is about to come back to this platform. Try again in a moment.")
            outgoing[#outgoing + 1] = pod
        elseif state == "descending" or state == "parking" or state == "awaiting_launch" then
            local inventory = pod.get_inventory(defines.inventory.cargo_unit)
            assert(inventory and inventory.valid, "Unreadable cargo pod inventory")
            incoming[#incoming + 1] = { pod = pod, inventory = inventory }
            for i = 1, #inventory do
                local stack = inventory[i]
                if stack.valid_for_read then
                    if not target then
                        target = hub and hub.valid and hub.get_inventory(defines.inventory.hub_main)
                        assert(target and target.valid, "Unreadable hub inventory")
                        limit = target.supports_bar() and target.get_bar() - 1 or #target
                    end
                    local cursor = 1
                    while cursor <= limit and (reserved[cursor] or target[cursor].valid_for_read or not target[cursor].can_set_stack(stack)) do
                        cursor = cursor + 1
                    end
                    assert(cursor <= limit, "No empty hub slot for cargo pod. Wait for delivery or free hub space.")
                    moves[#moves + 1] = { source = stack, slot = target[cursor], count = stack.count }
                    reserved[cursor] = true
                end
            end
        else
            error("Unknown cargo pod state: " .. tostring(state))
        end
    end
    local items = 0
    local moved, reason = pcall(function()
        for _, move in ipairs(moves) do
            assert(not move.slot.valid_for_read and move.slot.swap_stack(move.source)
                and not move.source.valid_for_read and move.slot.valid_for_read and move.slot.count == move.count,
                "Cargo pod stack move incomplete")
            items = items + move.count
        end
    end)
    if not moved then
        for i = #moves, 1, -1 do
            local move = moves[i]
            if not move.source.valid_for_read and move.slot.valid_for_read then
                assert(move.source.swap_stack(move.slot), "Cargo retained in hub. Inspect pod and hub before retrying.")
            end
        end
        error(reason, 0)
    end
    for _, part in ipairs(incoming) do
        assert(part.inventory.is_empty() and part.pod.destroy(), "Cargo pod delivery incomplete")
    end
    for _, pod in ipairs(outgoing) do pod.force_finish_ascending() end
    return #incoming, #outgoing, items
end

-- Cargo that lands on the original once its hub was read would be deleted with it. This pod is just
-- leaving for orbit, so it can still turn back.
function SurfaceLockFreeze.turn_back(pod)
    local station = pod.valid and pod.cargo_pod_destination.station
    if not (station and station.valid and transfer_lock_on(station.surface.platform)) then return end
    local origin = pod.surface
    pod.cargo_pod_destination = origin.platform and {type = defines.cargo_destination.station, station = origin.platform.hub}
        or {type = defines.cargo_destination.surface, surface = origin}
    log(string.format("[SurfaceLock] A cargo pod for the locked platform '%s' turned back to %s", station.surface.platform.name, origin.name))
end

-- Pods on their way here that left their surface moments ago, so the event above already passed.
function SurfaceLockFreeze.leaving_pods(platform)
    local here = platform.space_location and platform.space_location.name
    local pods = {}
    if not here then return pods end
    local origins = {game.planets[here] and game.planets[here].surface}
    for _, other in pairs(platform.force.platforms) do
        if other.index ~= platform.index and other.surface and other.space_location and other.space_location.name == here then
            origins[#origins + 1] = other.surface
        end
    end
    for _, surface in ipairs(origins) do
        for _, pod in ipairs(surface.find_entities_filtered({type = "cargo-pod"})) do
            local station = pod.cargo_pod_state == "surface_transition" and pod.cargo_pod_destination.station
            if station and station.valid and station.surface.index == platform.surface.index then pods[#pods + 1] = pod end
        end
    end
    return pods
end

-- The lock is saved before this starts, so what stops halfway can be undone, now or by a later unlock.
function SurfaceLockFreeze.stop_ship(platform, force, lock)
    local surface, hub, startup = platform.surface, platform.hub, lock.kind == "startup"
    if hub then
        local ok, err = pcall(GameUtils.stop_hub_deliveries, hub)
        if not ok then
            if not startup then error("Hub deliveries could not be stopped: " .. tostring(err), 0) end
            log("[SurfaceLock] Hub deliveries could not be stopped: " .. tostring(err))
        end
        lock.hub_closed = GameUtils.close_hub(hub)
    end
    force.set_surface_hidden(surface, true)
    platform.hidden = true
    freeze_entities(surface, lock, lock.kind == "transfer")
    -- Without its thrusters a ship still leaves its stop when the wait is over, and falls back, every other tick.
    -- The game reports the pause at once, so this comes when open windows can already see the lock.
    platform.paused = true
end

return SurfaceLockFreeze
