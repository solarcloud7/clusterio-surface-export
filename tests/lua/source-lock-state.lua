local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end

local function new_env()
    local force = {name = "player", platforms = {}, set_surface_hidden = noop}
    local env = setmetatable({
        storage = {source_recovery_ready = true, locked_platforms = {}, surface_export_config = {},
            source_recovery_identities = {[3] = {surface_index = 8, hub_unit_number = 16, uid = "current:16"}}},
        game = {tick = 1000, forces = {player = force}, print = noop},
        log = noop,
    }, {__index = _G})
    env.require = function(name)
        if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", env))() end
        return {ACTIVATABLE_ENTITY_TYPES = {}}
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

env.storage.locked_platforms[3] = nil
force.platforms[3] = nil
s = state()
assert(s.state == "identity_mismatch", "no platform and no lock is unchanged: identity_mismatch, got " .. tostring(s.state))

env.storage.committed_source_transfer_tombstones = {job = {transfer_id = "job", committed_tick = 900, source_deleted_tick = 950,
    platform_index = 3, force_name = "player", surface_index = 8}}
assert(state().state == "source_gone_matching_transfer", "a deletion receipt still reports source_gone_matching_transfer")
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
env.storage.locked_platforms[3] = transfer_lock("job")
env.storage.surface_export_config = {test_force_unlock_refusal = true}
assert(lock.unlock_platform(3, nil, nil, nil, "job"), "without debug_mode the hook must be inert")
print("PASS the fail-safe unlock refusal hook is inert without debug_mode")
