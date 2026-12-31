local GameUtils = require("modules/surface_export/utils/game-utils")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local ShipWait = require("modules/surface_export/utils/ship-wait")
local CircuitMemory = require("modules/surface_export/import_phases/circuit_memory")
local PassengerTransit = require("modules/surface_export/core/passenger-transit")
local SourceBeltCargo = require("modules/surface_export/core/source-belt-cargo")
local platform_identity = require("modules/surface_export/utils/platform-identity")
local SurfaceLockFreeze = require("modules/surface_export/utils/surface-lock-freeze")
local attach_quarantine = require("modules/surface_export/utils/surface-lock-quarantine")

local SurfaceLock = {}

local has_location = SurfaceLockFreeze.has_location
local ACTIVATABLE_ENTITY_TYPES = GameUtils.ACTIVATABLE_ENTITY_TYPES
local DEFAULT_TRANSFER_LOCK_TTL_TICKS = 36000
local WORST_CASE_MARGIN_TICKS = 3000
SurfaceLock.DEFAULT_TRANSFER_LOCK_TTL_TICKS = DEFAULT_TRANSFER_LOCK_TTL_TICKS
local SOURCE_TRANSFER_PHASE_PRE_COMMIT = "pre_commit"
local SOURCE_TRANSFER_PHASE_COMMITTED = "committed"
local COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS = DEFAULT_TRANSFER_LOCK_TTL_TICKS + WORST_CASE_MARGIN_TICKS
SurfaceLock.COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS = COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS
local EXPIRABLE_LOCK_KINDS = { transfer = true, export = true }

SurfaceLock.activate_all = SurfaceLockFreeze.activate_all
SurfaceLock.complete_cargo_pods = SurfaceLockFreeze.complete_cargo_pods
SurfaceLock.turn_back = SurfaceLockFreeze.turn_back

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
    local incoming = lock_opts and lock_opts.kind == "transfer" and SurfaceLockFreeze.leaving_pods(platform) or {}
    for _, pod in ipairs(incoming) do
        if SurfaceLockFreeze.transfer_lock_on(pod.surface.platform) then
            return false, "A cargo pod from another platform that is being sent is on its way here. Try again in a moment."
        end
    end
    local descending, ascending, items = 0, 0, 0
    if not startup then
        local ok
        ok, descending, ascending, items = pcall(SurfaceLockFreeze.complete_cargo_pods, surface, hub)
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
    local stopped, stop_err = pcall(SurfaceLockFreeze.stop_ship, platform, force, lock)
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
    local restored = SurfaceLockFreeze.unfreeze_entities(surface, lock_data.frozen_states, lock_data.burner_heat)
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

attach_quarantine(SurfaceLock, {
    unlock_platform = unlock_platform,
    has_location = has_location,
    SOURCE_TRANSFER_PHASE_PRE_COMMIT = SOURCE_TRANSFER_PHASE_PRE_COMMIT,
    DEFAULT_TRANSFER_LOCK_TTL_TICKS = DEFAULT_TRANSFER_LOCK_TTL_TICKS,
    EXPIRABLE_LOCK_KINDS = EXPIRABLE_LOCK_KINDS,
})

return SurfaceLock
