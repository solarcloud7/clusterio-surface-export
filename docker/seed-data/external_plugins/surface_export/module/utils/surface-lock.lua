local GameUtils = require("modules/surface_export/utils/game-utils")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ShipWait = require("modules/surface_export/utils/ship-wait")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local PassengerTransit = require("modules/surface_export/core/passenger-transit")
local SourceBeltCargo = require("modules/surface_export/core/source-belt-cargo")

local platform_identity = require("modules/surface_export/utils/platform-identity")

local SurfaceLock = {}

local function has_location(record)
    return type(record.force_name) == "string" and record.force_name ~= ""
        and type(record.platform_index) == "number" and record.platform_index > 0
        and record.platform_index % 1 == 0
end

local ACTIVATABLE_ENTITY_TYPES = GameUtils.ACTIVATABLE_ENTITY_TYPES
local DEFAULT_TRANSFER_LOCK_TTL_TICKS = 36000
local WORST_CASE_MARGIN_TICKS = 3000
SurfaceLock.DEFAULT_TRANSFER_LOCK_TTL_TICKS = DEFAULT_TRANSFER_LOCK_TTL_TICKS
local SOURCE_TRANSFER_PHASE_PRE_COMMIT = "pre_commit"
local SOURCE_TRANSFER_PHASE_COMMITTED = "committed"
local COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS = DEFAULT_TRANSFER_LOCK_TTL_TICKS + WORST_CASE_MARGIN_TICKS
SurfaceLock.COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS = COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS
local EXPIRABLE_LOCK_KINDS = { transfer = true, export = true }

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

local function unfreeze_entities(surface, original_states, burner_heat)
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

function SurfaceLock.activate_all(surface)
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

local function transfer_lock_on(platform)
    local lock = platform and (storage.locked_platforms or {})[platform.index]
    return lock and lock.kind == "transfer" and lock.surface_index == platform.surface.index and lock or nil
end

-- Reserve empty hub slots for the whole batch before moving anything. Moving a
-- live stack preserves its identity and metadata. Overflow stays aboard the pod.
local function complete_cargo_pods(surface, hub)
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
SurfaceLock.complete_cargo_pods = complete_cargo_pods

-- Cargo that lands on the original once its hub was read would be deleted with it. This pod is just
-- leaving for orbit, so it can still turn back.
function SurfaceLock.turn_back(pod)
    local station = pod.valid and pod.cargo_pod_destination.station
    if not (station and station.valid and transfer_lock_on(station.surface.platform)) then return end
    local origin = pod.surface
    pod.cargo_pod_destination = origin.platform and {type = defines.cargo_destination.station, station = origin.platform.hub}
        or {type = defines.cargo_destination.surface, surface = origin}
    log(string.format("[SurfaceLock] A cargo pod for the locked platform '%s' turned back to %s", station.surface.platform.name, origin.name))
end

-- Pods on their way here that left their surface moments ago, so the event above already passed.
local function leaving_pods(platform)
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

-- The hub of a locked ship still places what was planned. An export reads the ship again when this happens
-- while it reads.
function SurfaceLock.hub_built(platform, built)
    local lock = (storage.locked_platforms or {})[platform.index]
    if not (lock and lock.frozen_states and lock.surface_index == platform.surface.index) then return end
    lock.hub_built_tick = game.tick
    if not (built and built.valid) then return end
    if GameUtils.BELT_ENTITY_TYPES[built.type] then lock.hub_belt_tick = game.tick end
    if ACTIVATABLE_ENTITY_TYPES[built.type] then
        built.disabled_by_script = true
        lock.frozen_states[built.unit_number] = true
    end
end

function SurfaceLock.ensure_index_keyed()
    local locks = storage.locked_platforms
    if type(locks) ~= "table" then return 0, 0 end
    local has_string_key = false
    for k, _ in pairs(locks) do
        if type(k) == "string" then has_string_key = true; break end
    end
    if not has_string_key then return 0, 0 end

    local rekeyed, moved, dropped = {}, 0, 0
    for key, lock_data in pairs(locks) do
        if type(key) == "number" then
            rekeyed[key] = lock_data
        elseif type(lock_data) == "table" and type(lock_data.platform_index) == "number" then
            rekeyed[lock_data.platform_index] = lock_data
            moved = moved + 1
        else
            dropped = dropped + 1
        end
    end
    storage.locked_platforms = rekeyed
    log(string.format("[SurfaceLock] Migrated lock registry to index keys: %d re-keyed, %d dropped (no index)", moved, dropped))
    return moved, dropped
end

function SurfaceLock.is_same_transfer_upgrade(existing_job_id, opts_job_id)
    return existing_job_id == nil or existing_job_id == opts_job_id
end

function SurfaceLock.source_lock_initial_phase(lock_opts)
    if lock_opts and lock_opts.kind == "transfer" then
        return SOURCE_TRANSFER_PHASE_PRE_COMMIT
    end
    return nil
end

function SurfaceLock.source_lock_phase(lock)
    if type(lock) ~= "table" then return nil end
    if lock.kind ~= "transfer" then return lock.phase end
    if lock.phase == nil then
        return SOURCE_TRANSFER_PHASE_PRE_COMMIT
    end
    return lock.phase
end

function SurfaceLock.source_lock_is_committed(lock)
    return SurfaceLock.source_lock_phase(lock) == SOURCE_TRANSFER_PHASE_COMMITTED
end

local function committed_source_tombstones()
    if type(storage.committed_source_transfer_tombstones) ~= "table" then
        storage.committed_source_transfer_tombstones = {}
    end
    return storage.committed_source_transfer_tombstones
end

function SurfaceLock.prune_committed_source_tombstones(now_tick)
    local tombstones = storage.committed_source_transfer_tombstones
    if type(tombstones) ~= "table" then return 0 end
    local now = now_tick or game.tick
    local pruned = 0
    for transfer_id, tombstone in pairs(tombstones) do
        local committed_tick = type(tombstone) == "table" and tonumber(tombstone.committed_tick) or nil
        if not committed_tick or now - committed_tick > COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS then
            tombstones[transfer_id] = nil
            pruned = pruned + 1
        end
    end
    return pruned
end

local function record_committed_source_tombstone(lock, transfer_id)
    local canonical_id = transfer_id or lock.committed_transfer_id or lock.transfer_job_id
    if not canonical_id then return nil end
    local tombstones = committed_source_tombstones()
    local existing = tombstones[canonical_id] or {}
    existing.transfer_id = canonical_id
    for _, field in ipairs({ "platform_index", "platform_name", "force_name", "surface_index", "platform_uid", "transfer_job_id" }) do
        existing[field] = lock[field]
    end
    existing.committed_tick = existing.committed_tick or game.tick
    tombstones[canonical_id] = existing
    return existing
end

function SurfaceLock.commit_source_transfer_lock(platform_index, transfer_id)
    if not storage.locked_platforms then return false, "No locked platforms" end
    local lock = storage.locked_platforms[platform_index]
    if not lock or lock.kind ~= "transfer" then
        return false, "source is not locked-for-transfer"
    end
    if type(transfer_id) ~= "string" or transfer_id == "" or lock.transfer_job_id ~= transfer_id then
        return false, "lock belongs to a different transfer"
    end
    lock.phase = SOURCE_TRANSFER_PHASE_COMMITTED
    lock.committed_transfer_id = transfer_id or lock.committed_transfer_id or lock.transfer_job_id
    lock.committed_tick = lock.committed_tick or game.tick
    SurfaceLock.prune_committed_source_tombstones(game.tick)
    record_committed_source_tombstone(lock, lock.committed_transfer_id)
    return true, nil
end

function SurfaceLock.clear_committed_source_lock_after_delete(platform_index, transfer_id)
    if not storage.locked_platforms then return false, "No locked platforms" end
    local lock = storage.locked_platforms[platform_index]
    if not SurfaceLock.source_lock_is_committed(lock) then
        return false, "source lock is not committed"
    end
    if transfer_id and lock.committed_transfer_id and lock.committed_transfer_id ~= transfer_id then
        return false, "committed lock belongs to a different transfer"
    end
    local canonical_id = transfer_id or lock.committed_transfer_id or lock.transfer_job_id
    local tombstones = storage.committed_source_transfer_tombstones
    local tombstone = type(tombstones) == "table" and canonical_id and tombstones[canonical_id] or nil
    if type(tombstone) ~= "table" then
        return false, "committed source tombstone missing for " .. tostring(canonical_id)
    end
    tombstone.source_deleted_tick = game.tick
    storage.locked_platforms[platform_index] = nil
    return true, nil
end

function SurfaceLock.get_source_transfer_lock_state(transfer_id, platform_index, platform_name, force_name)
    SurfaceLock.prune_committed_source_tombstones(game.tick)
    local tombstones = storage.committed_source_transfer_tombstones
    local tombstone = type(tombstones) == "table" and transfer_id and tombstones[transfer_id] or nil
    if type(tombstone) == "table" and tombstone.source_deleted_tick
        and tombstone.platform_index == platform_index and tombstone.force_name == force_name then
        return { state = "source_gone_matching_transfer", transferId = transfer_id, error = nil }
    end

    local lock = storage.locked_platforms and storage.locked_platforms[platform_index] or nil
    if type(lock) == "table" and SurfaceLock.transfer_owns_quarantine(lock, transfer_id) then
        local force = has_location(lock) and game.forces[lock.force_name] or nil
        if (force_name and lock.force_name ~= force_name) or not SurfaceLock.matches_platform(lock, force and force.platforms[platform_index]) then
            return { state = "identity_mismatch", transferId = transfer_id, error = "platform identity mismatch" }
        end
        return { state = "pre_commit", transferId = transfer_id, error = nil }
    end
    if type(lock) == "table" then
        if force_name and lock.force_name and lock.force_name ~= force_name then
            return { state = "identity_mismatch", transferId = transfer_id, error = "force mismatch" }
        end
        if type(transfer_id) ~= "string" or transfer_id == "" or lock.transfer_job_id ~= transfer_id then
            return { state = "identity_mismatch", transferId = transfer_id, error = "transfer id mismatch" }
        end
        if not has_location(lock) then
            return { state = "identity_mismatch", transferId = transfer_id, error = "platform location unavailable" }
        end
        local force = game.forces[lock.force_name]
        local platform = force and force.platforms[platform_index]
        if not SurfaceLock.matches_platform(lock, platform) then
            return { state = "identity_mismatch", transferId = transfer_id, error = "platform identity mismatch" }
        end
        if SurfaceLock.source_lock_is_committed(lock) then
            return { state = "committed", transferId = transfer_id, error = nil }
        end
        if SurfaceLock.source_lock_phase(lock) == SOURCE_TRANSFER_PHASE_PRE_COMMIT then
            return { state = "pre_commit", transferId = transfer_id, error = nil }
        end
    end

    local force = force_name and game.forces[force_name] or nil
    local platform = force and force.platforms and force.platforms[platform_index] or nil
    if platform and platform.valid then
        if lock == nil then
            return { state = "unlocked", transferId = transfer_id, error = nil }
        end
        return { state = "identity_mismatch", transferId = transfer_id, error = "source platform is live or not locked" }
    end
    return { state = "identity_mismatch", transferId = transfer_id, error = "no matching source lock or tombstone" }
end
function SurfaceLock.matches_platform(lock, platform)
    return type(lock) == "table" and platform and platform.valid and platform.surface and platform.surface.valid
        and platform.index == lock.platform_index and platform.surface.index == lock.surface_index
        and type(lock.platform_uid) == "string" and lock.platform_uid ~= ""
        and platform_identity(platform) == lock.platform_uid
end

function SurfaceLock.destination_hold_owns_surface(surface, platform)
    local holds = storage.destination_holds
    if type(holds) ~= "table" or not (surface and surface.valid and platform and platform.valid) then
        return false, nil
    end
    for transfer_id, hold in pairs(holds) do
        if type(hold) == "table"
            and hold.surface_index == surface.index
            and hold.platform_index == platform.index then
            return true, transfer_id
        end
    end
    return false, nil
end

-- The lock is saved before this starts, so what stops halfway can be undone, now or by a later unlock.
local function stop_ship(platform, force, lock)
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

function SurfaceLock.lock_platform(platform, force, lock_opts)
    if not platform or not platform.valid then
        return false, "Platform not valid"
    end

    local surface = platform.surface
    if not surface or not surface.valid then
        return false, "Platform surface not valid"
    end

    local startup = lock_opts and lock_opts.kind == "startup"
    if not startup and CircuitMemory.pending_on_surface(surface.index) then
        return false, "Circuit memory restoration is still pending on this platform"
    end

    -- Sent now, the ship would leave without what is not placed yet.
    for _, job in pairs(not startup and storage.async_jobs or {}) do
        if job.type == "import" and job.target_platform == platform and not job.completion_interrupted then
            return false, "This platform is still being imported"
        end
    end

    -- The hold stopped the machines, so an unlock after its release would stop them again for good.
    if SurfaceLock.destination_hold_owns_surface(surface, platform) then
        return false, "This platform just arrived and is held until its transfer is finished"
    end

    if not storage.locked_platforms then
        storage.locked_platforms = {}
    end
    SurfaceLock.ensure_index_keyed()

    local existing_lock = storage.locked_platforms[platform.index]
    if existing_lock then
        if lock_opts and lock_opts.kind == "transfer" and existing_lock.kind == "transfer"
            and SurfaceLock.matches_platform(existing_lock, platform) then
            if not SurfaceLock.is_same_transfer_upgrade(existing_lock.transfer_job_id, lock_opts.job_id) then
                return false, "Platform already locked by a different in-flight transfer"
            end
            existing_lock.transfer_job_id = lock_opts.job_id or existing_lock.transfer_job_id
            existing_lock.phase = existing_lock.phase or SurfaceLock.source_lock_initial_phase(lock_opts)
            existing_lock.expires_tick = lock_opts.expires_tick or existing_lock.expires_tick
            return true, nil
        end
        if lock_opts and lock_opts.kind == "transfer" and existing_lock.kind == "transfer" then
            return false, "Platform already locked by a different transfer lock"
        end
        if lock_opts and lock_opts.kind == "transfer" and existing_lock.kind ~= "transfer" then
            return false, "Platform already locked by a non-transfer lock"
        end
        return false, "Platform already locked"
    end

    local uid = platform_identity(platform)
    if not startup and not uid then return false, "Platform identity is unavailable" end

    local original_hidden = force.get_surface_hidden(surface)
    local original_platform_hidden = platform.hidden
    local original_schedule, schedule_err = PlatformSchedule.capture(platform, platform.hub)
    if not original_schedule then
        if not startup then return false, "Failed to capture original platform schedule: " .. tostring(schedule_err) end
        log(string.format("[SurfaceLock] The schedule of '%s' could not be read, so the lock does not keep a copy of it: %s", platform.name, tostring(schedule_err)))
    end

    local hub = platform.hub
    local incoming = lock_opts and lock_opts.kind == "transfer" and leaving_pods(platform) or {}
    for _, pod in ipairs(incoming) do
        if transfer_lock_on(pod.surface.platform) then
            return false, "A cargo pod from another platform that is being sent is on its way here. Try again in a moment."
        end
    end
    local descending, ascending, items = 0, 0, 0
    if not startup then
        local ok
        ok, descending, ascending, items = pcall(complete_cargo_pods, surface, hub)
        if not ok then return false, "Cargo pod preparation refused: " .. tostring(descending) end
    end
    if descending > 0 or ascending > 0 then
        log(string.format("[Lock] Completed %d incoming (%d items) and %d outgoing cargo pods",
            descending, items, ascending))
    end

    local lock = {
        platform_name = platform.name,
        platform_index = platform.index,
        surface_index = surface.index,
        platform_uid = uid,
        force_name = force.name,
        original_hidden = original_hidden,
        original_platform_hidden = original_platform_hidden,
        original_paused = platform.paused == true,
        waited = ShipWait.read(platform),
        flying = platform.space_location == nil,
        original_schedule = original_schedule,
        locked_tick = game.tick,
        kind = lock_opts and lock_opts.kind or nil,
        phase = SurfaceLock.source_lock_initial_phase(lock_opts),
        transfer_job_id = lock_opts and lock_opts.job_id or nil,
        expires_tick = lock_opts and lock_opts.expires_tick or nil,
        frozen_states = {},
        frozen_count = 0,
        burner_heat = {},
        hub_deliveries = hub and true or nil,
    }
    storage.locked_platforms[platform.index] = lock
    local stopped, stop_err = pcall(stop_ship, platform, force, lock)
    if not stopped then
        log(string.format("[SurfaceLock] Stopping '%s' failed: %s", platform.name, tostring(stop_err)))
        if startup then
            -- This ship may have a newer copy on another server, so nobody may use it until a later start.
            GameUtils.pcall_warn("[SurfaceLock] hiding a ship that could not be stopped", function()
                platform.paused, platform.hidden = true, true
                force.set_surface_hidden(surface, true)
            end)
            return false, "The platform could not be stopped"
        end
        local ran, released, release_err = pcall(SurfaceLock.unlock_current_lock, platform.index, lock)
        if ran and released then return false, "The platform could not be stopped, so it runs on as before. The server log gives the reason." end
        log(string.format("[SurfaceLock] '%s' could not be put back and stays locked: %s", platform.name, tostring(release_err or released)))
        return false, "The platform could not be stopped and stays locked. The server log gives the reason. An administrator can unlock it."
    end
    for _, pod in ipairs(incoming) do
        GameUtils.pcall_warn("[SurfaceLock] turning back a cargo pod", function() SurfaceLock.turn_back(pod) end)
    end

    log(string.format("[SurfaceLock] Locked platform '%s' (index %d), froze %d entities", 
        platform.name, platform.index, lock.frozen_count))

    return true, nil
end

function SurfaceLock.accept_restored_source(platform_index, old_job_id)
    if storage.source_recovery_ready ~= false or storage.source_recovery_mode ~= "save_game"
        or storage.source_recovery_allow_adoption ~= true then return false, "Save restoration is not authorized" end
    return SurfaceLock.unlock_platform(platform_index, nil, true, old_job_id)
end

-- The end of the pause is reported at once and looks like an arrival. No route or window may start from it, except for
-- a ship that arrived while it was locked. Nothing else would tell them. After a resolution it first gets a new identity.
local releasing
local function restore_pause(platform, lock, authority)
    if lock.original_paused == nil then return end -- a lock of an older version
    local arrived = lock.flying and platform.space_location ~= nil and authority ~= "resolution"
    if not arrived then releasing = platform.index end
    GameUtils.pcall_warn("[SurfaceLock] restoring the pause", function() platform.paused = lock.original_paused end)
    GameUtils.pcall_warn("[SurfaceLock] restoring how long the ship has waited", function() ShipWait.restore(platform, lock.waited) end)
    releasing = nil
end

function SurfaceLock.is_releasing(platform)
    return releasing == platform.index
end

local function release_passengers(job_id)
    if not job_id then return end
    local ok, err = pcall(PassengerTransit.transfer_released, job_id)
    if not ok then
        log(string.format("[SurfaceLock] passenger return for transfer %s failed: %s", tostring(job_id), tostring(err)))
    end
end

local function unlock_platform(platform_index, expected_name, recovery_bootstrap, restored_job_id, expected_job_id, observed_lock, authority)
	if storage.source_recovery_ready == false and not recovery_bootstrap then
		return false, "Startup recovery has not authorized platform use"
	end
    if not storage.locked_platforms then
        return false, "No locked platforms"
    end

    local lock_data = storage.locked_platforms[platform_index]
    if not lock_data then
        return false, "Platform not locked: index " .. tostring(platform_index)
    end
    if lock_data.kind == "quarantine" and authority ~= "quarantine" and authority ~= "resolution" then
        if SurfaceLock.transfer_owns_quarantine(lock_data, expected_job_id) then
            return SurfaceLock.release_quarantine(platform_index, lock_data.quarantine)
        end
        return false, "Unlock refused: platform is quarantined by startup recovery; only a recovery resolution may release it"
    end
    local platform_name = lock_data.platform_name
    local released_job_id = lock_data.kind == "transfer" and lock_data.transfer_job_id or nil
    if observed_lock and observed_lock ~= lock_data then
        return false, "Unlock refused: local lock identity changed"
    end
    if expected_job_id and lock_data.transfer_job_id ~= expected_job_id then
        return false, "Unlock refused: transfer identity changed"
    end

    local accepting_restoration = recovery_bootstrap and storage.source_recovery_ready == false
        and storage.source_recovery_mode == "save_game" and storage.source_recovery_allow_adoption == true
        and type(restored_job_id) == "string" and restored_job_id == lock_data.transfer_job_id
    if SurfaceLock.source_lock_is_committed(lock_data) and not accepting_restoration
        and not (authority == "resolution" and not lock_data.resolution_restore) then
        return false, string.format("Unlock refused: committed transfer lock for '%s' (index %s) is a non-live source tombstone; only delete_platform_for_transfer may clear it",
            tostring(platform_name), tostring(platform_index))
    end
    if lock_data.resolution_restore then
        SurfaceLock.restore_resolution_protection(lock_data)
        return false, "Resolution stopped before deletion; the previous protection was restored"
    end
    if not has_location(lock_data) then
        return false, "Unlock refused: platform location unavailable; protection retained"
    end
    local force = game.forces[lock_data.force_name]
    if not force then
        storage.locked_platforms[platform_index] = nil
        release_passengers(released_job_id)
        return false, "Force not found: " .. tostring(lock_data.force_name)
    end

    local platform = force.platforms[lock_data.platform_index]
    if not platform or not platform.valid then
        storage.locked_platforms[platform_index] = nil
        release_passengers(released_job_id)
        return false, "Platform no longer exists"
    end

    local surface = platform.surface
    if not (surface and surface.valid and surface.index == lock_data.surface_index) then
        return false, "Platform index reused since lock; protection retained"
    end
    if not recovery_bootstrap and not SurfaceLock.matches_platform(lock_data, platform) then
        return false, "Unlock refused: platform identity changed or is unavailable"
    end

    local restoration = (storage.source_recovery_notices or {})[platform_index]
    if not recovery_bootstrap and restoration and restoration.status == "accepted" then
        local uid = platform_identity(platform)
        if not uid or type(restoration.platformUid) ~= "string" or restoration.platformUid == "" then
            return false, "Unlock refused: restored platform identity is unavailable"
        end
        if restoration.platformUid == uid and observed_lock ~= lock_data
            and (type(expected_job_id) ~= "string" or lock_data.transfer_job_id ~= expected_job_id) then
            return false, "Unlock refused: restored platform requires its current transfer identity"
        end
    end

    local destination_hold_active, destination_hold_transfer_id = SurfaceLock.destination_hold_owns_surface(surface, platform)
    if destination_hold_active and lock_data.cleared_belts then
        return false, string.format("Unlock refused: destination hold %s owns this surface while captured belt cargo is recorded (%s); inspect the platform first",
            tostring(destination_hold_transfer_id), SourceBeltCargo.describe(lock_data.cleared_belts))
    end
    if destination_hold_active then
        storage.locked_platforms[platform_index] = nil
        log(string.format("[SurfaceLock] unlock: destination hold %s owns platform '%s' (index %s, surface %s); not restoring hold-owned not-live state",
            tostring(destination_hold_transfer_id), tostring(platform_name), tostring(platform_index), tostring(surface.index)))
        log(string.format("[Lock] Platform '%s' lock released; destination hold remains in control", tostring(platform_name)))
        release_passengers(released_job_id)
        return true, nil
    end

    if lock_data.cleared_belts then
        if SourceBeltCargo.capture_active(lock_data.cleared_belts) then
            return false, string.format("Unlock refused: transfer %s is still capturing belt cargo on this platform; let it finish or interrupt it first",
                tostring(lock_data.cleared_belts.job_id))
        end
        local cargo_ok, cargo_err = SourceBeltCargo.restore(lock_data, platform_name, surface)
        if not cargo_ok then
            return false, "Unlock refused: captured belt cargo could not be put back (" .. tostring(cargo_err) .. "); protection retained"
        end
    end
    if lock_data.original_schedule then
        local schedule_restore_ok, schedule_restore_err = PlatformSchedule.apply(platform, lock_data.original_schedule)
        if not schedule_restore_ok then
            return false, "Failed to restore original platform schedule: " .. tostring(schedule_restore_err)
        end
    end
    local restored = unfreeze_entities(surface, lock_data.frozen_states, lock_data.burner_heat)
    if lock_data.hub_deliveries and platform.hub then
        GameUtils.pcall_warn("[SurfaceLock] restarting hub deliveries", function()
            GameUtils.restart_hub_deliveries(platform.hub)
        end)
    end
    if lock_data.hub_closed and platform.hub then
        GameUtils.pcall_warn("[SurfaceLock] opening the hub's storage", function() GameUtils.open_hub(platform.hub, lock_data.hub_closed) end)
    end
    force.set_surface_hidden(surface, lock_data.original_hidden)
    if lock_data.original_platform_hidden ~= nil then
        platform.hidden = lock_data.original_platform_hidden
    end

    storage.locked_platforms[platform_index] = nil
    if lock_data.circuits then CircuitMemory.start(surface, lock_data.circuits, platform_name) end
    restore_pause(platform, lock_data, authority)

    log(string.format("[SurfaceLock] Unlocked platform '%s' (index %s), restored %d entities",
        tostring(platform_name), tostring(platform_index), restored))
    log(string.format("[Lock] Platform '%s' unlocked and restored", tostring(platform_name)))
    release_passengers(released_job_id)

    return true, nil
end

function SurfaceLock.unlock_platform(platform_index, expected_name, recovery_bootstrap, restored_job_id, expected_job_id)
    return unlock_platform(platform_index, expected_name, recovery_bootstrap, restored_job_id, expected_job_id)
end

function SurfaceLock.unlock_current_lock(platform_index, observed_lock)
    if type(observed_lock) ~= "table" then return false, "Local lock identity is required" end
    return unlock_platform(platform_index, nil, nil, nil, nil, observed_lock)
end

function SurfaceLock.transfer_owns_quarantine(lock, job_id)
    return type(lock) == "table" and lock.kind == "quarantine" and type(lock.quarantine) == "table"
        and type(job_id) == "string" and job_id ~= "" and lock.quarantine.owner_job_id == job_id
end

function SurfaceLock.claim_quarantine_for_transfer(platform_index, job_id)
    local lock = SurfaceLock.get_lock_data(platform_index)
    if not SurfaceLock.transfer_owns_quarantine(lock, job_id) then return false, "quarantine belongs to another transfer" end
    lock.kind = "transfer"
    lock.transfer_job_id = job_id
    lock.phase = SOURCE_TRANSFER_PHASE_PRE_COMMIT
    lock.released_quarantine = lock.quarantine
    lock.quarantine = nil
    return true, nil
end

function SurfaceLock.release_quarantine(platform_index, expected)
    local lock = SurfaceLock.get_lock_data(platform_index)
    if type(lock) ~= "table" or lock.kind ~= "quarantine" or type(lock.quarantine) ~= "table" then
        return false, "Platform is not quarantined"
    end
    if type(expected) ~= "table" or expected.reason ~= lock.quarantine.reason or expected.lineage ~= lock.quarantine.lineage
        or expected.epoch ~= lock.quarantine.epoch then
        return false, "Quarantine identity changed"
    end
    return unlock_platform(platform_index, nil, nil, nil, nil, lock, "quarantine")
end

local RESTORED_FIELDS = { "kind", "phase", "transfer_job_id", "committed_transfer_id", "committed_tick", "quarantine", "expires_tick" }

function SurfaceLock.is_resolution_candidate(lock)
    return type(lock) == "table" and not lock.resolution_restore
        and (lock.kind == "quarantine" or (lock.kind == "transfer" and SurfaceLock.source_lock_is_committed(lock)))
end

function SurfaceLock.convert_for_resolution(platform_index, request_id)
    local lock = SurfaceLock.get_lock_data(platform_index)
    if not SurfaceLock.is_resolution_candidate(lock) then return false, "Platform is not quarantined or tombstoned" end
    if type(request_id) ~= "string" or request_id == "" then return false, "Resolution request identity is required" end
    local restore = {}
    for _, field in ipairs(RESTORED_FIELDS) do
        restore[field] = lock[field]
        lock[field] = nil
    end
    lock.resolution_restore = restore
    lock.resolution_request_id = request_id
    lock.kind = "transfer"
    lock.phase = SOURCE_TRANSFER_PHASE_PRE_COMMIT
    return true, nil
end

function SurfaceLock.restore_resolution_protection(lock)
    local restore = type(lock) == "table" and lock.resolution_restore
    if type(restore) ~= "table" then return false end
    for _, field in ipairs(RESTORED_FIELDS) do lock[field] = restore[field] end
    lock.resolution_restore = nil
    lock.resolution_request_id = nil
    return true
end

function SurfaceLock.release_for_resolution(platform_index, token)
    if storage.source_recovery_ready ~= true then return false, "Startup recovery is not ready" end
    local record = type(token) == "string" and token ~= "" and (storage.surface_export_resolutions or {})[token] or nil
    local lock = SurfaceLock.get_lock_data(platform_index)
    if not (record and record.release == true and record.platform_index == platform_index
        and lock and lock.platform_uid == record.platform_uid) then
        return false, "Resolution token does not authorize releasing this platform"
    end
    if not SurfaceLock.is_resolution_candidate(lock) then return false, "Platform is not quarantined or tombstoned" end
    return unlock_platform(platform_index, nil, nil, nil, nil, lock, "resolution")
end

function SurfaceLock.is_locked(platform_index)
    return SurfaceLock.get_lock_data(platform_index) ~= nil
end

function SurfaceLock.owned_by_transfer(platform)
    return SurfaceLock.is_locked(platform.index) or SurfaceLock.is_releasing(platform)
        or SurfaceLock.destination_hold_owns_surface(platform.surface, platform)
end

function SurfaceLock.get_lock_data(platform_index)
    return (storage.locked_platforms or {})[platform_index]
end

function SurfaceLock.transfer_delete_identity_ok(lock, current_surface, expected_job_id)
    local owned_quarantine = SurfaceLock.transfer_owns_quarantine(lock, expected_job_id)
    if not lock or (lock.kind ~= "transfer" and not owned_quarantine) then
        return false, "source is not locked-for-transfer (released by an administrator, or never locked)"
    end
    if type(expected_job_id) ~= "string" or expected_job_id == "" or (lock.transfer_job_id ~= expected_job_id and not owned_quarantine) then
        return false, string.format("lock belongs to a different transfer (job_id '%s' != requested '%s')",
            tostring(lock.transfer_job_id), tostring(expected_job_id))
    end
    if not (current_surface and current_surface.valid and current_surface.index == lock.surface_index) then
        return false, "surface identity mismatch (index reused since lock?)"
    end
    if not has_location(lock) then
        return false, "platform location unavailable"
    end
    local force = game.forces[lock.force_name]
    if not SurfaceLock.matches_platform(lock, force and force.platforms[lock.platform_index]) then
        return false, "platform identity changed or is unavailable"
    end
    return true, nil
end

function SurfaceLock.find_lock_key_by_name(platform_name)
    if not storage.locked_platforms then
        return nil
    end
    local found, count = nil, 0
    for idx, lock_data in pairs(storage.locked_platforms) do
        if lock_data.platform_name == platform_name then -- lint-lua:allow sanctioned name→index resolver at the ADMIN tooling boundary (fails loud on ambiguity below) — the owner-approved exception to "identity = surface.index"
            found = idx
            count = count + 1
        end
    end
    if count > 1 then
        return nil, "ambiguous: " .. count .. " locked platforms named '" .. tostring(platform_name) .. "' — unlock by index"
    end
    return found, nil
end

function SurfaceLock.scan_transfer_expiries()
    if not storage.locked_platforms then
        return { checked = 0, expired = 0, skipped = 0, failed = 0, committed = 0 }
    end

    local checked, expired, skipped, failed, committed = 0, 0, 0, 0, 0

    for platform_index, lock_data in pairs(storage.locked_platforms) do
        if type(lock_data) == "table" and EXPIRABLE_LOCK_KINDS[lock_data.kind] then
            checked = checked + 1
            if SurfaceLock.source_lock_is_committed(lock_data) then
                committed = committed + 1
                skipped = skipped + 1
            elseif lock_data.kind == "transfer" or (storage.async_jobs or {})[lock_data.transfer_job_id] then
                skipped = skipped + 1
            else
                local locked_tick = lock_data.locked_tick
                if not locked_tick then
                    skipped = skipped + 1
                else
                    local expires_tick = lock_data.expires_tick or (locked_tick + DEFAULT_TRANSFER_LOCK_TTL_TICKS)
                    if game.tick >= expires_tick then
                        log(string.format("[SurfaceLock] Export lock expired: '%s' (index %s, locked_tick=%s, expires_tick=%s)",
                            tostring(lock_data.platform_name), tostring(platform_index), tostring(locked_tick), tostring(expires_tick)))
                        local ok, err = SurfaceLock.unlock_current_lock(platform_index, lock_data)
                        if ok then
                            expired = expired + 1
                        else
                            failed = failed + 1
                            log(string.format("[SurfaceLock] Transfer-lock expiry UNLOCK FAILED for '%s' (index %s): %s",
                                tostring(lock_data.platform_name), tostring(platform_index), tostring(err)))
                        end
                    end
                end
            end
        end
    end

    SurfaceLock.prune_committed_source_tombstones(game.tick)
    return { checked = checked, expired = expired, skipped = skipped, failed = failed, committed = committed }
end

return SurfaceLock
