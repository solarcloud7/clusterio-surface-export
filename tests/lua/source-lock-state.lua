local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end

local function new_env()
    local force = {name = "player", platforms = {}, set_surface_hidden = noop}
    local env = setmetatable({
        storage = {source_recovery_ready = true, locked_platforms = {}, surface_export_config = {},
            source_recovery_identities = {[3] = {surface_index = 8, hub_unit_number = 16, uid = "current:16"}}},
        game = {tick = 1000, forces = {player = force}, print = noop},
        log = noop, defines = {cargo_destination = {station = "station", surface = "surface"}},
    }, {__index = _G})
    env.require = function(name)
        if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", env))() end
        if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", env))() end
        if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", env))() end
        return {ACTIVATABLE_ENTITY_TYPES = {["assembling-machine"] = true}, BELT_ENTITY_TYPES = {["transport-belt"] = true}}
    end
    local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", env))()
    env.require = function() error("Require cannot be used outside control.lua parsing") end
    return env, lock, force
end

local function platform(hub_unit_number)
    return {valid = true, index = 3, surface = {valid = true, index = 8}, hub = {valid = true, unit_number = hub_unit_number or 16}}
end

local function transfer_lock(job, phase)
    return {kind = "transfer", phase = phase or "pre_commit", transfer_job_id = job, platform_name = "fixture", force_name = "player",
        platform_index = 3, surface_index = 8, platform_uid = "current:16", frozen_states = {}}
end

local env, lock, force = new_env()
local state = function(job) return lock.get_source_transfer_lock_state(job or "job", 3, "fixture", "player") end

force.platforms[3] = platform()
local s = state()
assert(s.state == "unlocked", "a live platform with no lock must report unlocked, got " .. tostring(s.state))

env.storage.locked_platforms[3] = {kind = "export", transfer_job_id = "job", job_id = "job", platform_name = "fixture", force_name = "player",
    platform_index = 3, surface_index = 8, platform_uid = "current:16"}
s = state()
assert(s.state == "identity_mismatch", "a live platform with any lock at its index must never read as unlocked, got " .. tostring(s.state))

env.storage.locked_platforms[3] = transfer_lock("other")
assert(state().state == "identity_mismatch", "another transfer's lock stays identity_mismatch")

env.storage.locked_platforms[3] = transfer_lock("job")
assert(state().state == "pre_commit", "a matching uncommitted lock still reports pre_commit")
env.storage.locked_platforms[3].phase = "committed"
assert(state().state == "committed", "a matching committed lock still reports committed")
env.storage.locked_platforms[3].phase = nil
assert(state().state == "pre_commit", "a lock from an older save is not committed")

env.storage.locked_platforms[3] = nil
force.platforms[3] = nil
s = state()
assert(s.state == "identity_mismatch", "no platform and no lock is unchanged: identity_mismatch, got " .. tostring(s.state))

env.storage.committed_source_transfer_tombstones = {job = {transfer_id = "job", committed_tick = 900, source_deleted_tick = 950,
    platform_index = 3, force_name = "player", surface_index = 8}}
assert(state().state == "source_gone_matching_transfer", "a deletion receipt still reports source_gone_matching_transfer")
local receipts = env.storage.committed_source_transfer_tombstones
receipts.old, receipts.unreadable = {committed_tick = 999 - lock.COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS}, {}
assert(lock.prune_committed_source_tombstones(1000) == 2 and receipts.job, "only expired or unreadable deletion receipts may go")
print("PASS lock-state: unlocked only for a live platform with no lock; other states unchanged")

local owned_env, owned_lock = new_env()
local owned = owned_lock.owned_by_transfer
local target = platform()
assert(owned(target) == false, "a platform with no lock and no hold is not owned")
owned_env.storage.locked_platforms[3] = transfer_lock("job")
assert(owned(target) == true, "a transfer lock owns the platform")
owned_env.storage.locked_platforms[3] = nil
owned_env.storage.destination_holds = {["hold-1"] = {surface_index = 8, platform_index = 3}}
assert(owned(target) == true, "a destination hold owns the platform")
print("PASS owned_by_transfer: a lock at the index, else a destination hold on the platform's surface")

env, lock, force = new_env()
force.platforms[3] = platform()
force.platforms[3].hidden = true
env.storage.locked_platforms[3] = transfer_lock("job")
assert(lock.unlock_platform(3, nil, nil, nil, "job"))
assert(force.platforms[3].hidden, "a lock that saved no platform visibility changed it")
print("PASS an unlock changes no platform visibility the lock did not save")

env, lock, force = new_env()
local held = platform()
held.hidden, force.platforms[3] = true, held
force.set_surface_hidden = function() error("the unlock showed a held destination") end
env.storage.locked_platforms[3] = transfer_lock("job")
env.storage.locked_platforms[3].original_platform_hidden = false
env.storage.destination_holds = {hold = {surface_index = 8, platform_index = 3}}
env.storage.locked_platforms[3].surface_index = 9
assert(not lock.unlock_platform(3, nil, nil, nil, "job") and env.storage.locked_platforms[3], "a hold ended the lock of another ship")
env.storage.locked_platforms[3].surface_index = 8
assert(lock.unlock_platform(3, nil, nil, nil, "job") and not env.storage.locked_platforms[3])
assert(held.hidden and env.storage.destination_holds.hold, "the unlock released a held destination")
print("PASS an unlock leaves a platform hidden while a destination hold owns it")

env, lock, force = new_env()
local ship, planet = platform(), {name = "nauvis"}
ship.surface.platform, ship.name, force.platforms[3] = ship, "fixture", ship
local function pod_from(origin) return {valid = true, surface = origin, cargo_pod_destination = {station = {valid = true, surface = ship.surface}}} end
local free = pod_from(planet)
lock.turn_back(free)
assert(free.cargo_pod_destination.station, "a pod for a ship that is not locked was turned back")
lock.hub_built(ship, {valid = true, type = "assembling-machine", unit_number = 5})
local held_lock = transfer_lock("job")
env.storage.locked_platforms[3] = held_lock
local from_planet, from_ship = pod_from(planet), pod_from({name = "other", platform = {hub = "other hub"}})
lock.turn_back(from_planet) lock.turn_back(from_ship)
assert(from_planet.cargo_pod_destination.surface == planet and not from_planet.cargo_pod_destination.station)
assert(from_ship.cargo_pod_destination.station == "other hub", "cargo from another ship did not go back to it")
local machine = {valid = true, type = "assembling-machine", unit_number = 5}
lock.hub_built(ship, machine)
assert(machine.disabled_by_script and held_lock.frozen_states[5] == true, "a machine the hub built runs while its ship is read")
assert(held_lock.hub_built_tick == 1000 and not held_lock.hub_belt_tick)
lock.hub_built(ship, {valid = true, type = "transport-belt", unit_number = 6})
assert(held_lock.hub_belt_tick == 1000 and held_lock.frozen_states[6] == nil)
print("PASS a locked ship turns arriving cargo back and stops what its hub builds")
