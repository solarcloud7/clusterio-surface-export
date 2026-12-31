local root = "docker/seed-data/external_plugins/surface_export/module/"
local json = assert(loadfile(root .. "core/json.lua"))()
local function verdict(fields) return json.encode(fields) end
local function normal(lineage, generation) return verdict({verdict = "normal", lineage = lineage, generation = generation}) end
local force = {name = "player", platforms = {}}
local platform = {valid = true, index = 3, force = force, surface = {valid = true, index = 8},
    hub = {valid = true, unit_number = 15}}
force.platforms[3] = platform
local env = setmetatable({storage = {}, game = {forces = {player = force}}, log = function() end,
    helpers = {json_to_table = function(text) local ok, value = pcall(json.decode, text); if ok then return value end end}},
    {__index = _G})
local locks = {}
env.storage.locked_platforms = locks
local lock_api = {
    get_lock_data = function(index) return locks[index] end,
    destination_hold_owns_surface = function() return false end,
    lock_platform = function(p, _, opts) locks[p.index] = {kind = opts.kind, surface_index = p.surface.index}; p.hidden = true; return true end,
    unlock_platform = function(index, _, bootstrap)
        assert(bootstrap, "bootstrap must explicitly own its unlock")
        locks[index] = nil; platform.hidden = false; return true
    end,
    commit_source_transfer_lock = function(index, id)
        assert(locks[index].transfer_job_id == id)
        locks[index].phase = "committed"; return true
    end,
    transfer_delete_identity_ok = function(lock, _, id)
        return lock and lock.kind == "transfer" and lock.transfer_job_id == id, "wrong transfer"
    end,
    is_resolution_candidate = function(lock)
        return lock ~= nil and (lock.kind == "quarantine" or (lock.kind == "transfer" and lock.phase == "committed"))
    end,
}
env.require = function(name)
    if name:find("destination-hold", 1, true) then return {reconcile_legacy = function() end} end
    if name:find("game-utils", 1, true) then
        return {pcall_warn = function(_, fn) fn() end, stop_hub_deliveries = function() return true end, close_hub = function() return {limit = 40} end}
    end
    if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", env))() end
    if name:find("platform-lineage", 1, true) then return assert(loadfile(root .. "utils/platform-lineage.lua", "t", env))() end
    return lock_api
end
local recovery = assert(loadfile(root .. "core/source-recovery.lua", "t", env))()
recovery.startup()
assert(platform.hidden and not env.storage.source_recovery_ready)
local boot = recovery.begin("boot-a", "journal-a", false)
assert(boot.success and boot.platforms[1].platformUid == "boot-a:15" and boot.platforms[1].hubUnitNumber == 15)
assert(boot.platforms[1].hadIdentity == false and boot.platforms[1].lineage == nil and boot.platforms[1].lockKind == "startup")
assert(recovery.reconcile(3, "boot-a:15", nil, false, verdict({verdict = "normal", mint = true, lineage = "lineage:boot-a:15", generation = 0})).success)
assert(recovery.finish().success and not platform.hidden)

-- Simulate loading the earlier checkpoint: saved identities survive, the runtime lock does not.
recovery.startup()
assert(platform.hidden, "restored source was usable before reconciliation")
assert(not recovery.begin("boot-b", "wrong-journal", true).success)
assert(platform.hidden, "foreign authority released a restored source")
assert(recovery.begin("boot-b", "journal-a", true).success)
local foreign = recovery.reconcile(3, "foreign-platform", "job-a", false, normal("lineage:boot-a:15", 0))
assert(foreign.quarantined and locks[3].kind == "quarantine" and locks[3].quarantine.reason == "reconcile_error" and platform.hidden)
locks[3].kind, locks[3].quarantine = "startup", nil
assert(recovery.reconcile(3, "boot-a:15", "job-a", false, verdict({verdict = "duplicate", lineage = "lineage:boot-a:15", generation = 0})).quarantined)
assert(recovery.finish().success)
assert(platform.hidden and locks[3].phase == "committed")
assert(recovery.source_identity(3, "player", "job-a").platformUid == "boot-a:15")
assert(not recovery.source_identity(3, "player", "job-b").success)

-- Index reuse is a different identity, even if the platform name is reused.
locks[3] = nil
platform.hub.unit_number = 16
recovery.surface_created(platform.surface.index)
assert(not recovery.matches(platform, "boot-a:15"))
assert(recovery.matches(platform, "boot-b:16"))

-- A checkpoint predating identity tracking cannot be reconciled by index/name guessing.
env.storage.source_recovery_identities = {}
env.storage.source_recovery_surface_epochs = {}
recovery.startup()
local legacy = recovery.begin("boot-c", "journal-a", true)
assert(legacy.success and legacy.platforms[1].hadIdentity == false and legacy.platforms[1].platformUid == "boot-c:16")
assert(legacy.platforms[1].lineage == nil, "a lineage followed a replaced hub")
assert(platform.hidden and not env.storage.source_recovery_ready)
assert(not recovery.finish().success)
assert(recovery.reconcile(3, "boot-c:16", nil, false, verdict({verdict = "legacy_unclassified"})).quarantined)
assert(platform.hidden and locks[3].kind == "quarantine" and recovery.finish().success)
-- Factorio throws on member reads from invalid entity handles.
locks[3] = nil
env.storage.source_recovery_identities[3] = {surface_index = 8, hub_unit_number = 16, uid = "boot-b:16"}
platform.hub = setmetatable({valid = false}, {__index = function() error("invalid LuaEntity read") end})
recovery.startup()
local valid_read, result = pcall(recovery.begin, "boot-d", "journal-a", true)
assert(valid_read and result.success, "invalid hub crashed or blocked recovery")
assert(result.platforms[1].platformUid == nil and result.platforms[1].hubUnitNumber == nil)
assert(recovery.reconcile(3, nil, nil, false, verdict({verdict = "no_identity"})).quarantined)
assert(locks[3].quarantine.reason == "no_identity" and platform.hidden and recovery.finish().success)
locks[3] = nil
print("PASS startup protection, retired identity quarantine, replay binding, and per-platform untracked-save quarantine")

-- Startup must not perform transfer-only cargo preparation or wait for scheduler work
-- that is intentionally suspended until reconciliation finishes.
do
    local pending = true
    local finished = 0
    local pod = {valid = true, type = "cargo-pod", cargo_pod_state = "ascending",
        force_finish_ascending = function() finished = finished + 1 end}
    local s = {valid = true, index = 8, find_entities_filtered = function() return {pod} end}
    local f = {name = "player", get_surface_hidden = function() return false end, set_surface_hidden = function() end}
    local p = {valid = true, name = "untouched", index = 3, surface = s, force = f, hidden = false}
    local e
    e = setmetatable({storage = {}, game = {tick = 1, print = function() end}, log = function() end,
        require = function(name)
            if name:find("game-utils", 1, true) then return {ACTIVATABLE_ENTITY_TYPES = {}, run_beacons = function() end, write_burner_heat = function() return true end} end
            if name:find("platform-schedule", 1, true) then return {capture = function() return {} end} end
            if name:find("ship-wait", 1, true) then return {read = function() end} end
            if name:find("circuit_memory", 1, true) then return {pending_on_surface = function() return pending end} end
            if name:find("platform-identity", 1, true) then return function() return nil end end
            if name:find("passenger-transit", 1, true) then return {transfer_released = function() end} end
            if name:find("source-belt-cargo", 1, true) then return {restore = function() return true end} end
            if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", e))() end
            if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", e))() end
            error(name)
        end}, {__index = _G})
    local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", e))()
    local _, refusal = lock.lock_platform(p, f, {kind = "export"})
    assert(refusal:find("Circuit memory", 1, true), "an export could capture temporary circuit rules")
    assert(lock.lock_platform(p, f, {kind = "startup"}), "startup cannot await suspended latch work")
    assert(finished == 0, "ordinary startup force-finished an unrelated cargo pod")
end
print("PASS startup leaves cargo pods and pending circuit work alone")

platform.hub = {valid = true, unit_number = 16}
env.storage.source_recovery_identities[3] = {surface_index = 8, hub_unit_number = 16, uid = "boot-b:16"}
locks[3] = nil
lock_api.accept_restored_source = function(index, old_id)
    assert(index == 3 and old_id == "job-old")
    locks[index] = nil; platform.hidden = false; return true
end
recovery.startup()
assert(recovery.begin("boot-save", "journal-a", true, "save_game", true).success)
env.storage.surface_export_passengers = {[5] = {state = "returned", job_id = "job-old", platform_index = 3, platform_uid = "boot-b:16"},
    [6] = {state = "returned", job_id = "job-other", platform_index = 3, platform_uid = "boot-b:16"}}
env.storage.surface_export_arrivals = {pat = {["returned:job-old"] = {platform_index = 3, platform_uid = "boot-b:16", items = {}}}}
env.storage.surface_export_lineages = {[3] = {lineage = "lineage:boot-b:16", generation = 1, surface_index = 8, hub_unit_number = 16}}
env.storage.surface_export_route_picks = {["player:3"] = {platform_uid = "boot-b:16", servers = {vulcanus = "4"}},
    ["player:4"] = {platform_uid = "boot-b:17", servers = {vulcanus = "5"}}}
local rollback = {verdict = "rollback_other", adopt = true, lineage = "lineage:boot-b:16", generation = 1, adoptGeneration = 3,
    holderInstanceId = 2, holderGeneration = 2}
locks[3] ={kind = "transfer", phase = "pre_commit", transfer_job_id = "job-old", surface_index = 8, resolution_request_id = "req-delete",
    resolution_restore = {kind = "transfer", phase = "committed", transfer_job_id = "job-old"}}
local resolving = recovery.reconcile(3, "boot-b:16", "job-old", false, verdict(rollback))
assert(not resolving.accepted and platform.hidden ~= false and locks[3].resolution_request_id == "req-delete"
    and env.storage.surface_export_lineages[3].generation == 1, "save_game adopted a copy an administrator resolution is deleting")
locks[3] = {kind = "startup", surface_index = 8}
local accepted = recovery.reconcile(3, "boot-b:16", "job-old", false, verdict(rollback))
assert(env.storage.surface_export_passengers[5].platform_uid == accepted.platformUid
    and env.storage.surface_export_arrivals.pat["returned:job-old"].platform_uid == accepted.platformUid,
    "passenger records of the adopted transfer follow the new identity")
assert(env.storage.surface_export_passengers[6].platform_uid == "boot-b:16", "other transfers keep their identity")
local picks = env.storage.surface_export_route_picks
assert(picks["player:3"].platform_uid == accepted.platformUid and picks["player:3"].servers.vulcanus == "4",
    "a restored ship forgot the server that was chosen for its stop")
assert(picks["player:4"].platform_uid == "boot-b:17", "another ship's chosen server changed owner")
env.storage.surface_export_passengers, env.storage.surface_export_arrivals, env.storage.surface_export_route_picks = nil, nil, nil
assert(accepted.accepted and not platform.hidden, "save-game policy did not accept the restored source")
assert(recovery.finish().success)
assert(not recovery.matches(platform, "boot-b:16"), "old identity can address an accepted restoration")
assert(recovery.matches(platform, accepted.platformUid), "new identity was not retained")
assert(env.storage.surface_export_lineages[3].generation == 3, "adoption did not advance the lineage generation")
local first_id = recovery.export_job_id(1, "same-platform")
recovery.startup()
assert(recovery.begin("next-boot", "journal-a", true, "plugin_history", false).success)
assert(recovery.reconcile(3, accepted.platformUid, nil, false, normal("lineage:boot-b:16", 3)).success)
assert(recovery.finish().success)
assert(recovery.matches(platform, accepted.platformUid), "restart changed the accepted platform identity")
assert(recovery.export_job_id(1, "same-platform") ~= first_id, "old save reused an export operation ID")
recovery.startup()
assert(recovery.begin("blocked-boot", "journal-a", true, "save_game", false).success)
rollback.generation = 3; rollback.adoptGeneration = 4
assert(recovery.reconcile(3, accepted.platformUid, "pending-job", false, verdict(rollback)).quarantined)
assert(platform.hidden, "save-game mode released unresolved ownership")
print("PASS save-game adoption, persistent fresh identity, new export IDs, and unresolved ownership protection")

locks[3].hub_closed, locks[3].hub_deliveries = nil, nil
recovery.startup()
assert(locks[3].hub_closed.limit == 40 and locks[3].hub_deliveries)
print("PASS a hub that an older version left at work on a protected ship is stopped at startup")

for _, paused in ipairs({false, true}) do
    platform.paused, locks[3].original_paused = paused, nil
    recovery.startup()
    assert(platform.paused == true and locks[3].original_paused == paused, "a ship that an older version locked flies on, or forgets that it was paused")
    recovery.startup()
    assert(platform.paused == true and locks[3].original_paused == paused, "the second start took the lock's own pause for the ship's")
end
platform.paused, locks[3].original_paused, locks[3].surface_index = false, nil, 9
recovery.startup()
assert(platform.paused == false and locks[3].original_paused == nil, "a lock of another ship paused this one")
platform.paused, locks[3].surface_index = nil, 8
print("PASS a ship that an older version locked is paused at startup and remembers its own pause")

-- A startup that raises an error stops the whole server, and the next start fails the same way.
do
    local lines, lock_platform = {}, lock_api.lock_platform
    env.log = function(message) lines[#lines + 1] = message end
    for index = 4, 6 do
        force.platforms[index] = {valid = true, index = index, name = "Ship " .. index, force = force, surface = {valid = true, index = 20 + index}}
    end
    for _, broken in ipairs({function() return false, "the reason" end, function() error("the reason") end}) do
        locks[4], locks[5], locks[6] = nil, nil, nil
        lock_api.lock_platform = function(p, ...) if p.index == 5 then return broken() end return lock_platform(p, ...) end
        recovery.startup()
        assert(locks[4] and locks[6] and not locks[5], "one ship that could not be locked left another one free")
        assert(table.concat(lines, "\n"):find("Ship 5.*the reason"), "the log does not name the ship and the reason")
        local begun = recovery.begin("broken-boot", "journal-a", true, "plugin_history", false)
        assert(not begun.success and begun.error:find("Ship 5", 1, true) and not begun.platforms and env.storage.source_recovery_ready == false,
            "the server went on to release ships although one was never protected")
    end
    lock_api.lock_platform = lock_platform
    recovery.startup()
    assert(locks[5] and recovery.begin("next-boot-2", "journal-a", true, "plugin_history", false).success, "a later start that locks every ship is still refused")
    for index = 4, 6 do force.platforms[index], locks[index] = nil, nil end
    env.log = function() end
end
print("PASS one ship that cannot be locked at startup leaves no other ship free, and the server stays protected")

local unlock_force = {platforms = {}, set_surface_hidden = function() end}
local unlock_platform = {valid = true, index = 3, surface = {valid = true, index = 8},
    hub = {valid = true, unit_number = 16}}
unlock_force.platforms[3] = unlock_platform
local e = setmetatable({storage = {source_recovery_ready = true, locked_platforms = {},
        source_recovery_identities = {[3] = {surface_index = 8, hub_unit_number = 16, uid = "current:16"}}},
    game = {forces = {player = unlock_force}, print = function() end}, log = function() end}, {__index = _G})
local real_recovery
e.require = function(name)
    if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", e))() end
    if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", e))() end
    if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", e))() end
    return {ACTIVATABLE_ENTITY_TYPES = {}}
end
local real_lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", e))()
real_recovery = assert(loadfile(root .. "core/source-recovery.lua", "t", e))()
e.require = function() error("Require cannot be used outside control.lua parsing") end
local held = {kind = "transfer", phase = "committed", transfer_job_id = "old", platform_name = "fixture",
    force_name = "player", platform_index = 3, surface_index = 8, platform_uid = "current:16", frozen_states = {}}
e.storage.locked_platforms[3] = held
assert(not real_lock.unlock_platform(3), "normal unlock released a committed source")
assert(not real_lock.accept_restored_source(3, "old"), "adoption outside startup was authorized")
e.storage.source_recovery_ready = false
e.storage.source_recovery_mode = "save_game"
assert(not real_lock.accept_restored_source(3, "old"), "unresolved handoff was released")
e.storage.source_recovery_allow_adoption = true
assert(not real_lock.accept_restored_source(3, "foreign"), "another job bypassed the committed guard")
e.storage.source_recovery_ready = true
e.storage.source_recovery_notices = {[3] = {status = "accepted", platformUid = "current:16"}}
held.phase = "pre_commit"; held.transfer_job_id = "new"
assert(not real_lock.unlock_platform(3, nil, nil, nil, "old"), "delayed old unlock released the new transfer")
assert(not real_lock.unlock_platform(3), "unidentified unlock released an accepted restoration")
assert(e.storage.locked_platforms[3] == held, "rejected unlock mutated the lock")
print("PASS real committed lock and delayed unlock guards")

assert(real_lock.unlock_current_lock(3, held), "local cleanup could not release its observed lock")
e.storage.locked_platforms[3] = held
assert(not real_lock.unlock_current_lock(3, {}), "a replaced lock was released by stale local cleanup")
held.phase = "committed"
assert(not real_lock.unlock_current_lock(3, held), "local cleanup bypassed committed ownership")
held.phase = "pre_commit"
e.storage.source_recovery_ready = false
assert(not real_lock.unlock_current_lock(3, held), "local cleanup bypassed startup recovery")
e.storage.source_recovery_ready = true
held.kind = "manual"; held.transfer_job_id = nil
assert(real_lock.unlock_current_lock(3, held), "manual lock could not be released after save adoption")
held.kind = "transfer"; held.transfer_job_id = "new"
e.storage.locked_platforms[3] = held
assert(real_lock.unlock_platform(3, nil, nil, nil, "new"), "current job could not release its own lock")
e.storage.locked_platforms[3] = held
print("PASS current local cleanup and current job unlock preserve ownership guards")

e.storage.source_recovery_notices[3].platformUid = nil
assert(not real_lock.unlock_platform(3), "a notice without identity bypassed restoration protection")
e.storage.source_recovery_notices[3].platformUid = "retired:15"
assert(real_lock.unlock_platform(3), "a stale notice for another UID blocked an unrelated platform")
assert(e.storage.locked_platforms[3] == nil)
e.storage.locked_platforms[3] = held
e.storage.source_recovery_identities = {}
assert(not real_lock.unlock_platform(3), "an unverified current identity bypassed restoration protection")
assert(e.storage.locked_platforms[3] == held)
print("PASS restoration notices require the live platform identity")

recovery.startup()
assert(recovery.begin("pending-boot", "journal-a", true, "save_game", true).success)
env.storage.async_jobs = {pending = {platform_index = 3}}
assert(recovery.reconcile(3, accepted.platformUid, "pending-job", false, verdict(rollback)).quarantined,
    "controller history overrode a job still owned by the loaded save")
assert(platform.hidden)
print("PASS loaded Lua jobs retain ownership in Save game mode")

do
    local f = {platforms = {}, set_surface_hidden = function() error("released hidden surface before schedule validation") end}
    local p = {valid = true, hidden = true, surface = {valid = true, index = 8}}
    f.platforms[3] = p
    local record = {kind = "transfer", phase = "committed", transfer_job_id = "old", force_name = "player",
        platform_index = 3, surface_index = 8, original_schedule = {}, frozen_states = {}}
    local state = {source_recovery_ready = false, source_recovery_mode = "save_game", source_recovery_allow_adoption = true,
        locked_platforms = {[3] = record}}
    local context
    context = setmetatable({storage = state, game = {forces = {player = f}},
        require = function(name)
            if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", context))() end
            if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", context))() end
            if name:find("platform-schedule",1,true) then return {apply = function() return false,"injected schedule rejection" end} end
            return {ACTIVATABLE_ENTITY_TYPES = {}}
        end}, {__index = _G})
    local locks_api = assert(loadfile(root .. "utils/surface-lock.lua", "t", context))()
    local ok, err = locks_api.accept_restored_source(3,"old")
    assert(not ok and err:find("injected schedule rejection",1,true))
    assert(state.locked_platforms[3] == record and p.hidden, "failed restoration released the source")
end
print("PASS rejected schedule retains restoration protection")

locks[3] = nil
env.storage.async_jobs = {}
recovery.startup()
assert(recovery.begin("pre-retirement", "journal-a", false, "save_game", false).success)
local unresolved = recovery.reconcile(3, accepted.platformUid, nil, true, normal("lineage:boot-b:16", 3))
assert(unresolved.success and unresolved.quarantined, "startup released a source still owned by an unresolved controller handoff")
assert(platform.hidden and locks[3].kind == "quarantine" and locks[3].quarantine.reason == "unresolved_handoff")
local finished = recovery.finish()
assert(finished.success and finished.quarantined == 1 and platform.hidden, "one unresolved platform blocked the instance or was released")
print("PASS pre-retirement checkpoint stays protected per platform while ownership is unresolved")

local live_notice = env.storage.source_recovery_notices[3]
local live_identity = env.storage.source_recovery_identities[3]
env.storage.source_recovery_notices[99] = {platformUid = "gone", status = "accepted"}
env.storage.source_recovery_identities[99] = {uid = "gone"}
local receipts = {source_delete = {records = {old = {platform_index = 99}}, order = {"old"}, next_slot = 2}}
env.storage.surface_export_transfer_receipts = receipts
local preserved_lock = locks[3]
env.storage.surface_export_lineages[99] = {lineage = "lineage:gone:1", generation = 0}
for index = 1000, 1500 do
    force.platforms[index] = {valid = true, index = index, force = force, surface = {valid = true, index = index},
        hub = {valid = true, unit_number = index}}
end
assert(not recovery.begin("prune-failed", "journal-a", true).success, "an oversized roster was truncated")
assert(env.storage.source_recovery_notices[99] and env.storage.source_recovery_identities[99]
    and env.storage.surface_export_lineages[99], "partial roster pruned metadata")
for index = 1000, 1500 do force.platforms[index] = nil end
assert(recovery.begin("prune-complete", "journal-a", true).success)
assert(not env.storage.source_recovery_notices[99] and not env.storage.source_recovery_identities[99]
    and not env.storage.surface_export_lineages[99], "absent platform metadata was retained")
assert(env.storage.surface_export_lineages[3], "present platform lineage was pruned")
assert(env.storage.source_recovery_notices[3] == live_notice and env.storage.source_recovery_identities[3] == live_identity)
assert(locks[3] == preserved_lock and env.storage.surface_export_transfer_receipts == receipts and receipts.source_delete.records.old,
    "metadata pruning changed transfer authority")
print("PASS complete roster prunes only absent platform metadata")

-- It disappeared after the start and before the check, for example because a player had deleted it. No start could ever finish.
do
    local sent, resolving = {kind = "transfer", phase = "pre_commit", transfer_job_id = "job-gone"}, {kind = "quarantine"}
    locks[97], locks[98], locks[99] = resolving, sent, {kind = "startup", surface_index = 99}
    local begun = recovery.begin("ship-gone", "journal-a", true)
    assert(begun.success and #begun.platforms == 1 and begun.platforms[1].platformIndex == 3)
    assert(recovery.reconcile(3, accepted.platformUid, nil, false, normal("lineage:boot-b:16", 3)).success)
    local done = recovery.finish()
    assert(done.success, "a ship that no longer exists keeps the server closed: " .. tostring(done.error))
    assert(locks[98] == sent and locks[97] == resolving, "a transfer or an administrator may still ask for these")
    locks[97], locks[98] = nil, nil
end
print("PASS a ship that disappeared before the startup check does not keep the server closed")

do
    local failures = {}
    local function check(label, fn)
        e.storage.source_recovery_ready = true
        e.storage.source_recovery_notices = {}
        e.storage.source_recovery_identities = {[3] = {surface_index = 8, hub_unit_number = 16, uid = "current:16"}}
        e.game.tick = 1
        held.kind = "transfer"; held.phase = "pre_commit"; held.transfer_job_id = "new"
        held.platform_uid = "current:16"
        held.force_name = "player"; held.platform_index = 3
        e.storage.locked_platforms[3] = held
        local ok, err = pcall(fn)
        if not ok then failures[#failures + 1] = label .. ": " .. tostring(err) end
    end
    setmetatable(e.game.forces, {__index=function(_, key)
        assert(type(key)=="string", "Factorio force lookup requires a string")
    end})
    check("missing force_name retains source ownership", function()
        held.force_name=nil
        assert(not real_lock.transfer_delete_identity_ok(held, unlock_platform.surface, "new"))
        assert(real_lock.get_source_transfer_lock_state("new",3,"fixture","player").state=="identity_mismatch")
        assert(not real_lock.unlock_platform(3,nil,nil,nil,"new"))
        assert(e.storage.locked_platforms[3]==held, "incomplete metadata released ownership")
    end)
    check("rename preserves verified deletion and source state", function()
        unlock_platform.name="renamed-live-copy"
        assert(real_lock.transfer_delete_identity_ok(held, unlock_platform.surface, "new"))
        assert(real_lock.get_source_transfer_lock_state("new",3,"old-display-name","player").state=="pre_commit")
        held.phase="committed"
        assert(real_lock.get_source_transfer_lock_state("new",3,"old-display-name","player").state=="committed")
    end)
    check("display text cannot veto the owning job", function()
        assert(real_lock.unlock_platform(3, "Platform #3", nil, nil, "new"))
    end)
    check("same indexes cannot unlock a different UID", function()
        held.platform_uid = "retired:16"
        assert(not real_lock.unlock_platform(3, nil, nil, nil, "new"))
        assert(e.storage.locked_platforms[3] == held)
    end)
    check("a missing lock job cannot authorize deletion", function()
        held.transfer_job_id = nil
        assert(not real_lock.transfer_delete_identity_ok(held, unlock_platform.surface, "new"))
    end)
    check("deletion needs a transfer lock, its own job and the locked surface", function()
        local surface = unlock_platform.surface
        assert(not real_lock.transfer_delete_identity_ok(nil, surface, "new"))
        assert(not real_lock.transfer_delete_identity_ok(held, surface, "other"))
        assert(not real_lock.transfer_delete_identity_ok(held, {valid = true, index = surface.index + 1}, "new"))
        assert(not real_lock.transfer_delete_identity_ok(held, {valid = false, index = surface.index}, "new"))
        held.kind = nil
        assert(not real_lock.transfer_delete_identity_ok(held, surface, "new"))
    end)
    check("a missing lock job cannot certify ownership", function()
        held.transfer_job_id = nil
        assert(real_lock.get_source_transfer_lock_state("new", 3, "fixture", "player").state == "identity_mismatch")
    end)
    check("a stale lock cannot certify a replacement copy", function()
        held.platform_uid = "retired:16"
        assert(real_lock.get_source_transfer_lock_state("new", 3, "fixture", "player").state == "identity_mismatch")
    end)
    assert(#failures == 0, table.concat(failures, "\n"))
end
print("PASS source mutations require copy and job identity, independent of display names")

local gui_uid, started = "copy-a", 0
local gui_platform={valid=true,index=3,name="renamed",force={name="player"},space_location={name="gateway"}}
local gui_force={platforms={[3]=gui_platform}}
local gui_player={index=1,print=function() end,gui={screen={}}}
local gui_env=setmetatable({game={forces={player=gui_force}},storage={source_recovery_ready=true}},{__index=_G})
gui_env.require=function(name)
    if name:find("platform-identity",1,true) then return function() return gui_uid end end
    if name:find("transfer-refusal",1,true) then return assert(loadfile(root.."core/transfer-refusal.lua","t",gui_env))() end
    if name:find("gateway-guard",1,true) then return {evaluate=function() return {allowed=true} end,
        guard_and_transfer=function(opts) return {started=opts.start_fn()} end} end
    if name:find("passenger-transit",1,true) then return {park=function() return {} end,assign_job=function() end,return_parked=function() end} end
    if name:find("transfer-trigger",1,true) then return {start=function() started=started+1;return true end} end
    if name:find("surface-lock",1,true) then return {is_locked=function() return false end} end
    return {parked_at_gateway=function() return "gateway" end,collect_passengers=function() return {},0 end}
end
local gui=assert(loadfile(root.."interfaces/gui/gateway-transfer.lua","t",gui_env))()
local selection={platform_index=3,platform_uid="copy-a",force_name="player",gateway_name="gateway",selected=1,
    targets={{instanceId=2}}}
gui.confirm_transfer(gui_player,selection)
assert(started==1,"renamed same-copy selection was refused")
gui_uid="copy-b";gui.confirm_transfer(gui_player,selection)
assert(started==1,"old in-game dialog started a replacement platform")
selection.platform_uid=nil;gui.confirm_transfer(gui_player,selection)
assert(started==1,"unidentified in-game dialog started a transfer")
print("PASS in-game gateway confirmation binds the displayed copy instead of a reusable index")

do
    local retention
    local plat = {valid = true, index = 4, name = "ship", surface = {valid = true, index = 12}}
    local ctx
    ctx = setmetatable({storage = {locked_platforms = {[4] = {kind = "transfer", phase = "pre_commit", transfer_job_id = "job-r",
        platform_index = 4, platform_name = "ship", force_name = "player", surface_index = 12, platform_uid = "uid:4"}}},
        game = {tick = 100, forces = {player = {platforms = {[4] = plat}}}}, log = function() end,
        require = function(name)
            if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", ctx))() end
            if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", ctx))() end
            if name:find("passenger-transit", 1, true) then return {transfer_released = function() end} end
            if name:find("platform-identity", 1, true) then return function() return "uid:4" end end
            return {ACTIVATABLE_ENTITY_TYPES = {}}
        end}, {__index = _G})
    local lock_module = assert(loadfile(root .. "utils/surface-lock.lua", "t", ctx))()
    retention = lock_module.COMMITTED_SOURCE_TOMBSTONE_RETENTION_TICKS
    assert(lock_module.commit_source_transfer_lock(4, "job-r"))
    ctx.game.tick = 100 + retention + 1
    assert(lock_module.commit_source_transfer_lock(4, "job-r"), "a retried commit is accepted")
    assert(ctx.storage.committed_source_transfer_tombstones["job-r"], "a retried commit must not prune its own tombstone")
    assert(lock_module.clear_committed_source_lock_after_delete(4, "job-r"), "the source lock clears after a late retried deletion")
    print("PASS a commit retried after the tombstone retention keeps its tombstone")
end


-- One warning per quarantined platform, to the first administrator who joins.
do
    env.storage.source_recovery_notices = {[3] = {platformIndex = 3, platformName = "ship", status = "quarantined", reason = "duplicate"},
        [4] = {platformIndex = 4, platformName = "other", status = "accepted", reason = "rollback_other"},
        [5] = {platformIndex = 5, platformName = "in-flight", status = "protected", reason = "reconcile_error"}}
    locks[3] = {kind = "quarantine"}
    locks[5] = {kind = "transfer", phase = "pre_commit"}
    local printed = {}
    local admin = {valid = true, admin = true, print = function(message) printed[#printed + 1] = message end}
    local crew = {valid = true, admin = false, print = function(message) error("a non-administrator was warned: " .. tostring(message)) end}
    assert(recovery.announce_pending(crew) == 0)
    assert(recovery.announce_pending(admin) == 1 and #printed == 1, "an administrator did not get exactly one warning")
    assert(printed[1]:find("ship", 1, true) and printed[1]:find("quarantined", 1, true) and printed[1]:find("Gateways", 1, true))
    assert(recovery.announce_pending(admin) == 0 and #printed == 1, "the warning repeated")
    assert(env.storage.source_recovery_notices[5].announced == nil, "a copy that the web listing cannot show was announced")
    locks[5] = {kind = "transfer", phase = "committed"}
    assert(recovery.announce_pending(admin) == 1 and not printed[2]:find("(", 1, true), "a retired transfer source was not announced without a verdict in brackets")
    print("PASS a quarantined platform is announced once, to an administrator")
end