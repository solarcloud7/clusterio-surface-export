local root = "docker/seed-data/external_plugins/surface_export/module/"
local json = assert(loadfile(root .. "core/json.lua"))()
local noop = function() end

local function world()
    local force = {name = "player", platforms = {}, get_surface_hidden = function() return false end, set_surface_hidden = noop}
    local env = setmetatable({storage = {}, game = {tick = 1, forces = {player = force}, print = noop}, log = noop,
        helpers = {json_to_table = json.decode}}, {__index = _G})
    local function add(index, hub_unit_number)
        local platform = {valid = true, index = index, name = "platform-" .. index, force = force,
            surface = {valid = true, index = index + 10}, hub = {valid = true, unit_number = hub_unit_number}}
        force.platforms[index] = platform
        return platform
    end
    return env, force, add
end

local function recovery_world()
    local env, force, add = world()
    local locks = {}
    env.storage.locked_platforms = locks
    local lock_api = {
        get_lock_data = function(index) return locks[index] end,
        destination_hold_owns_surface = function() return false end,
        lock_platform = function(p, _, opts) locks[p.index] = {kind = opts.kind, surface_index = p.surface.index}; p.hidden = true; return true end,
        unlock_platform = function(index, _, bootstrap)
            assert(bootstrap, "bootstrap must explicitly own its unlock")
            assert(locks[index].kind == "startup", "recovery released a non-startup lock")
            locks[index] = nil; force.platforms[index].hidden = false; return true
        end,
    }
    env.require = function(name)
        if name:find("destination-hold", 1, true) then return {reconcile_legacy = noop} end
        if name:find("game-utils", 1, true) then return {pcall_warn = noop} end
        if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", env))() end
        if name:find("platform-lineage", 1, true) then return assert(loadfile(root .. "utils/platform-lineage.lua", "t", env))() end
        return lock_api
    end
    local recovery = assert(loadfile(root .. "core/source-recovery.lua", "t", env))()
    return env, force, add, locks, recovery
end

local function verdict(fields) return json.encode(fields) end

do
    local env, _, add, locks, recovery = recovery_world()
    local matched = add(4, 40)
    local unmatched = add(5, 50)
    recovery.startup()
    assert(matched.hidden and unmatched.hidden)
    local begin = recovery.begin("dev-one-boot", "journal-with-records", true, "plugin_history", false)
    assert(begin.success, "an unidentified platform in an older save blocked the whole instance: " .. tostring(begin.error))
    local by_index = {}
    for _, entry in ipairs(begin.platforms) do by_index[entry.platformIndex] = entry end
    assert(by_index[4].hadIdentity == false and by_index[5].hadIdentity == false, "legacy platforms reported an identity")
    assert(by_index[4].hubUnitNumber == 40 and by_index[4].surfaceIndex == 14 and by_index[4].lineage == nil)
    assert(by_index[4].lockKind == "startup")
    assert(env.storage.surface_export_lineages == nil or next(env.storage.surface_export_lineages) == nil, "begin wrote a lineage")
    assert(not recovery.finish().success, "finish accepted unreconciled startup protection")
    local held = recovery.reconcile(4, by_index[4].platformUid, nil, false,
        verdict({verdict = "legacy_unclassified", journalHubMatch = true}))
    assert(held.success and held.quarantined and held.notice.status == "quarantined" and held.notice.reason == "legacy_unclassified")
    assert(locks[4].kind == "quarantine" and locks[4].quarantine.reason == "legacy_unclassified" and matched.hidden)
    local released = recovery.reconcile(5, by_index[5].platformUid, nil, false,
        verdict({verdict = "normal", mint = true, lineage = "lineage:dev-one-boot:50", generation = 0}))
    assert(released.success and not released.quarantined and not unmatched.hidden, "unmatched legacy platform stayed protected")
    assert(env.storage.surface_export_lineages[5].lineage == "lineage:dev-one-boot:50")
    local finished = recovery.finish()
    assert(finished.success and finished.quarantined == 1 and env.storage.source_recovery_ready == true)
    assert(matched.hidden and locks[4].kind == "quarantine", "quarantine released at finish")
    recovery.startup()
    local again = recovery.begin("next-boot", "journal-with-records", true)
    for _, entry in ipairs(again.platforms) do by_index[entry.platformIndex] = entry end
    assert(by_index[4].hadIdentity == false, "a recovery-assigned identity lost its legacy marker")
    assert(by_index[4].lockKind == "quarantine" and by_index[5].lineage == "lineage:dev-one-boot:50")
    print("PASS Dev One: a hub-matched legacy platform is quarantined alone; the other gets a silent lineage; the instance becomes ready")
end

do
    local env, _, add = world()
    local lock_data = {}
    local holds = {}
    env.storage.destination_holds = holds
    env.require = function()
        return {get_lock_data = function(index) return lock_data[index] end,
            destination_hold_owns_surface = function(_, p) return holds.owned == p end}
    end
    local lineage = assert(loadfile(root .. "utils/platform-lineage.lua", "t", env))()
    local p = add(3, 30)
    env.storage.source_recovery_epoch = "epoch"
    env.storage.source_recovery_ready = false
    assert(not lineage.ensure(p), "lineage minted while recovery was reconciling")
    env.storage.source_recovery_ready = true
    lock_data[3] = {kind = "quarantine"}
    assert(not lineage.ensure(p), "a quarantine lock allowed a lineage")
    lock_data[3] = {kind = "transfer"}
    holds.owned = p
    assert(not lineage.ensure(p), "destination hold received a fresh lineage")
    holds.owned = nil
    local minted, generation = lineage.ensure(p)
    assert(minted == "lineage:epoch:30" and generation == 0)
    assert(lineage.ensure(p) == minted, "ensure replaced an existing lineage")
    p.hub = {valid = true, unit_number = 31}
    assert(lineage.get(p) == nil, "a lineage followed a replaced hub")
    p.hub = {valid = true, unit_number = 30}
    p.surface = {valid = true, index = 99}
    assert(lineage.get(p) == nil, "a lineage followed a reused index")
    p.surface = {valid = true, index = 13}
    local other = add(4, 40)
    assert(not lineage.record(other, "4:40", 0), "a per-copy uid was stored as a lineage")
    print("PASS lineage store guards: prefix, generation, readiness, recovery locks, holds, hub and surface binding")

    lock_data[4] = {kind = "quarantine"}
    local none, _, err = lineage.for_export(other, true)
    assert(not none and err and err:find("Transfer requires a platform lineage", 1, true), "a transfer export ran without a lineage")
    local download, download_generation, download_err = lineage.for_export(other, false)
    assert(download == nil and download_generation == nil and download_err == nil, "a download export was refused")
    lock_data[4] = nil
    assert(lineage.for_export(other, true) == "lineage:epoch:40")
    print("PASS transfer exports require a lineage; downloads do not")

    assert(lineage.transfer_carry({_transferId = "1:job", _lineage = "lineage:e:5", _lineageGeneration = 2}) == "lineage:e:5")
    assert(lineage.transfer_carry({_transferId = "restore:x", _standaloneImport = true, _lineage = "lineage:e:5", _lineageGeneration = 2}) == nil,
        "a standalone import adopted the payload lineage")
    assert(lineage.transfer_carry({_lineage = "lineage:e:5", _lineageGeneration = 2}) == nil, "a clone adopted the payload lineage")
    assert(lineage.transfer_carry({_transferId = "1:legacy"}) == nil)
    local _, _, carry_err = lineage.transfer_carry({_transferId = "1:job", _lineage = "1:5", _lineageGeneration = 2})
    assert(carry_err, "an invalid transfer lineage was accepted")
    local held = lineage.hold_carry({lineage = "lineage:e:5", lineage_generation = 2, transfer_id = "1:job", platform_data = {}})
    assert(held and held.lineage == "lineage:e:5" and held.generation == 3, "the destination hold did not advance the generation")
    assert(lineage.hold_carry({lineage = "lineage:e:5", lineage_generation = 2, transfer_id = "restore:x",
        platform_data = {_standaloneImport = true}}) == nil, "a standalone import hold adopted a lineage")
    assert(lineage.hold_carry({lineage = "lineage:e:5", lineage_generation = 2, platform_data = {}}) == nil)
    print("PASS only controller transfers carry the payload lineage")

    assert(lineage.presence(minted).present == true)
    assert(lineage.presence("lineage:epoch:77").present == false)
    holds.transfer = {lineage = "lineage:epoch:77", generation = 3}
    local held = lineage.presence("lineage:epoch:77")
    assert(held.present and held.held and held.generation == 3, "a held destination copy was reported absent")
    assert(not lineage.presence("epoch:77"), "presence accepted a per-copy uid")
    print("PASS presence counts live records and destination holds")

    local minted_index
    for index, record in pairs(env.storage.surface_export_lineages) do if record.lineage == minted then minted_index = index end end
    assert(minted_index)
    assert(lineage.local_copy(minted, 99, "other-transfer") == true, "a local platform carrying the lineage was not reported")
    assert(lineage.local_copy(minted, minted_index, "other-transfer") == false, "the arriving copy counted as another local copy")
    assert(lineage.local_copy("lineage:epoch:77", 99, "transfer") == false, "the transfer's own hold counted as another local copy")
    assert(lineage.local_copy("lineage:epoch:77", 99, "other-transfer") == true, "another destination hold was not reported")
    assert(lineage.local_copy("epoch:77", 99, "other-transfer") == false)
    print("PASS a destination reports every other local copy of the lineage except the arriving hold")
end

do
    local env, force, add = world()
    env.require = function(name)
        if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", env))() end
        if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", env))() end
        if name:find("platform-identity", 1, true) then return function(p) return "copy:" .. p.index end end
        if name:find("passenger-transit", 1, true) then return {transfer_released = noop} end
        if name:find("circuit_memory", 1, true) then return {pending_on_surface = function() return false end} end
        if name:find("ship-wait", 1, true) then return {read = noop, restore = noop} end
        if name:find("platform-schedule", 1, true) then
            return {capture = function() return {} end, apply = function() return true end}
        end
        return {ACTIVATABLE_ENTITY_TYPES = {}, run_beacons = function() end, stop_hub_deliveries = noop, restart_hub_deliveries = noop,
            close_hub = function(hub) hub.closed = true; return {limit = 40} end,
            open_hub = function(hub, closed) assert(closed.limit == 40); hub.closed = false end, pcall_warn = function(_, fn) fn() end, write_burner_heat = function() return true end, write_temperature = function() return true end, write_energy = function() return true end}
    end
    local locks = assert(loadfile(root .. "utils/surface-lock.lua", "t", env))()
    local function protect(index, options)
        local platform = add(index, index * 10)
        platform.hidden = false
        platform.surface.find_entities_filtered = function() return {} end
        assert(locks.lock_platform(platform, force, options))
        assert(platform.hidden)
        return platform
    end
    local manual = protect(1)
    assert(not locks.lock_platform(manual, force, {kind = "transfer", job_id = "other"}))
    assert(manual.hub.closed, "the hub of a locked platform can still take a machine away")
    local transfer = protect(2, {kind = "transfer", expires_tick = 2})
    local claim = {kind = "transfer", job_id = "ship"}
    assert(locks.lock_platform(transfer, force, claim), "first job could not claim the transfer lock")
    assert(locks.lock_platform(transfer, force, claim), "retry lost its own transfer lock")
    assert(not locks.lock_platform(transfer, force, {kind = "transfer", job_id = "other"}), "competing job stole the lock")
    assert(not locks.lock_platform(transfer, force, {kind = "transfer"}), "a second trigger reused a claimed lock")
    local orphan = protect(3, {kind = "export", job_id = "gone"})
    local active = protect(4, {kind = "export", job_id = "live", expires_tick = 2})
    local legacy = protect(5, {kind = "export", job_id = "legacy"})
    env.storage.locked_platforms[5].locked_tick = nil
    local arriving = add(6, 60)
    arriving.surface.find_entities_filtered = function() return {} end
    env.storage.async_jobs = {arriving = {type = "import", target_platform = arriving}}
    local refused, reason = locks.lock_platform(arriving, force, {kind = "transfer", job_id = "early"})
    assert(not refused and reason:find("still being imported", 1, true) and not locks.get_lock_data(6), "half a ship could be sent away")
    assert(locks.lock_platform(arriving, force, {kind = "startup"}), "startup left an unfinished import unprotected")
    env.storage.async_jobs.arriving.completion_interrupted = true
    env.storage.locked_platforms[6] = nil
    assert(locks.lock_platform(arriving, force), "an import that never finishes blocked its platform for good")
    env.storage.locked_platforms[6] = nil
    env.storage.async_jobs = {live = {}}
    env.game.tick = 36000
    locks.scan_transfer_expiries()
    assert(orphan.hidden and active.hidden and transfer.hidden, "a protected platform was released early")
    env.game.tick = 36001
    locks.scan_transfer_expiries()
    assert(not orphan.hidden and locks.get_lock_data(3) == nil, "orphaned export did not expire after ten minutes")
    assert(active.hidden and transfer.hidden and legacy.hidden and manual.hidden, "expiry released a protected copy")
    assert(locks.get_source_transfer_lock_state("ship", 2, transfer.name, force.name).state == "pre_commit")
    assert(locks.commit_source_transfer_lock(2, "ship"))
    assert(not locks.unlock_platform(2, transfer.name, nil, nil, "ship"))
    env.storage.async_jobs.live = nil
    locks.scan_transfer_expiries()
    assert(not active.hidden and transfer.hidden and manual.hidden and legacy.hidden)
    assert(locks.get_source_transfer_lock_state("ship", 2, transfer.name, force.name).state == "committed")
    print("PASS expiry releases only orphaned exports and protects both phases of a transfer")

    for index, flags in ipairs({{false, false}, {false, true}, {true, false}, {true, true}}) do
        local surface_hidden = flags[1]
        force.get_surface_hidden = function() return surface_hidden end
        force.set_surface_hidden = function(_, hidden) surface_hidden = hidden end
        local platform = add(10 + index, 100 + index)
        platform.hidden = flags[2]
        platform.surface.find_entities_filtered = function() return {} end
        assert(locks.lock_platform(platform, force, {kind = "transfer", job_id = "flags"}))
        assert(platform.hidden and surface_hidden, "a locked platform stayed visible")
        assert(locks.unlock_platform(platform.index, nil, nil, nil, "flags"))
        assert(platform.hidden == flags[2] and surface_hidden == flags[1], "the unlock changed the platform's own visibility")
        assert(not locks.unlock_platform(platform.index, nil, nil, nil, "flags"), "a second unlock reported success")
    end
    print("PASS an unlock restores the visibility the platform had before the lock, once")

    env.defines = {cargo_destination = {station = "station"}, inventory = {}}
    env.game.planets = {}
    local first, second = add(20, 200), add(21, 210)
    local pods = {}
    for _, ship in ipairs({first, second}) do
        ship.surface.platform, ship.space_location = ship, {name = "nauvis"}
        ship.surface.find_entities_filtered = function(filter) return filter.type == "cargo-pod" and pods[ship] or {} end
    end
    local function pod(from, to, state)
        pods = {[from] = {{valid = true, surface = from.surface, cargo_pod_state = state, force_finish_ascending = noop,
            cargo_pod_destination = {station = {valid = true, surface = to.surface}}}}}
        return pods[from][1]
    end
    local send = {kind = "transfer", job_id = "pods"}
    local leaving = pod(first, second, "surface_transition")
    assert(locks.lock_platform(second, force, send) and second.hub.closed)
    assert(leaving.cargo_pod_destination.station == first.hub, "cargo on its way to a ship that is being sent did not turn back")
    pod(first, second, "ascending")
    local sent, why = locks.lock_platform(first, force, send)
    assert(not sent and why:find("about to come back", 1, true), "a ship was read before its cargo came back")
    pod(first, first, "surface_transition")
    assert(not locks.lock_platform(first, force, send), "a pod already turning back was forgotten")
    pods = {}
    assert(locks.unlock_platform(21, nil, nil, nil, "pods") and second.hub.closed == false, "the hub's storage stayed closed")
    assert(locks.lock_platform(first, force, send))
    pod(first, second, "surface_transition")
    sent, why = locks.lock_platform(second, force, {kind = "transfer", job_id = "other"})
    assert(not sent and why:find("on its way here", 1, true), "cargo was turned back to a ship that is being sent")
    pods = {}
    env.storage.destination_holds = {ship = {platform_index = 21, surface_index = second.surface.index}}
    assert(not locks.lock_platform(second, force) and not locks.get_lock_data(21), "a held copy was locked")
    env.storage.destination_holds = nil
    print("PASS a ship is sent only when none of its cargo can still come back")

    local resume, activated = nil, {}
    local modules = {
        ["modules/surface_export/utils/surface-lock"] = locks,
        ["modules/surface_export/interfaces/commands/base"] = {
            admin_command = function(name, _, handler) if name == "resume-platform" then resume = handler end end,
            find_platform = function(owner, param) return owner.platforms[tonumber(param)] end,
        },
        ["modules/surface_export/core/async-processor"] = {
            activate_platform = function(surface) activated[#activated + 1] = surface.index; return 1 end,
        },
    }
    env.require = function(name) return assert(modules[name], name) end
    assert(loadfile(root .. "interfaces/commands/resume-platform.lua", "t", env))()
    local destination, free = add(6, 60), add(7, 70)
    env.storage.destination_holds = {ship = {platform_index = destination.index, surface_index = destination.surface.index}}
    for _, platform in ipairs({transfer, destination, free}) do
        platform.paused = true
        resume({}, {force = force, param = tostring(platform.index), print = noop})
    end
    assert(transfer.paused and destination.paused and not free.paused)
    assert(#activated == 1 and activated[1] == free.surface.index, "resume activated a protected copy")
    print("PASS resume respects committed source locks and held destinations")
end

do
    local platform = {valid = true, index = 3, surface = {valid = true, index = 8}, hub = {valid = true, unit_number = 16}, hidden = true}
    local force = {platforms = {[3] = platform}, set_surface_hidden = noop}
    local env = setmetatable({storage = {source_recovery_ready = true, locked_platforms = {},
            source_recovery_identities = {[3] = {surface_index = 8, hub_unit_number = 16, uid = "current:16"}}},
        game = {tick = 100000, forces = {player = force}, print = noop}, log = noop}, {__index = _G})
    env.require = function(name)
        if name:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", env))() end
        if name:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", env))() end
        if name:find("platform-identity", 1, true) then return assert(loadfile(root .. "utils/platform-identity.lua", "t", env))() end
        if name:find("passenger-transit", 1, true) then return {transfer_released = noop} end
        if name:find("platform-schedule", 1, true) then return {apply = function() return true end} end
        return {ACTIVATABLE_ENTITY_TYPES = {}, run_beacons = function() end, stop_hub_deliveries = noop, restart_hub_deliveries = noop, pcall_warn = function(_, fn) fn() end, write_burner_heat = function() return true end, write_temperature = function() return true end, write_energy = function() return true end}
    end
    local locks = assert(loadfile(root .. "utils/surface-lock.lua", "t", env))()
    local q = {kind = "quarantine", platform_name = "q", force_name = "player", platform_index = 3, surface_index = 8,
        platform_uid = "current:16", locked_tick = 1, expires_tick = 2, frozen_states = {}, original_platform_hidden = false,
        quarantine = {reason = "duplicate", lineage = "lineage:e:16", epoch = "boot"}}
    env.storage.locked_platforms[3] = q
    assert(not locks.unlock_platform(3), "generic unlock released a quarantine")
    assert(not locks.unlock_platform(3, nil, true), "startup recovery released a quarantine")
    assert(not locks.unlock_current_lock(3, q), "local cleanup or /unlock-platform released a quarantine")
    assert(not locks.transfer_delete_identity_ok(q, platform.surface, "job"), "a quarantine authorized source deletion")
    assert(locks.get_source_transfer_lock_state("job", 3, "q", "player").state == "identity_mismatch",
        "a quarantine certified transfer ownership")
    local scan = locks.scan_transfer_expiries()
    assert(scan.checked == 0 and scan.failed == 0 and scan.expired == 0, "the expiry scanner examined a quarantine")
    assert(env.storage.locked_platforms[3] == q and platform.hidden)
    assert(not locks.release_quarantine(3, {reason = "duplicate", lineage = "lineage:e:99", epoch = "boot"}))
    assert(env.storage.locked_platforms[3] == q)
    assert(locks.release_quarantine(3, {reason = "duplicate", lineage = "lineage:e:16", epoch = "boot"}))
    assert(env.storage.locked_platforms[3] == nil and platform.hidden == false)
    print("PASS only a matching recovery resolution releases a quarantine")
end

do
    local env, _, add, locks, recovery = recovery_world()
    local p = add(6, 60)
    env.storage.surface_export_lineages = {[6] = {lineage = "lineage:old:60", generation = 1, surface_index = 16, hub_unit_number = 60}}
    recovery.startup()
    local begin = recovery.begin("boot", "journal", false, "plugin_history", false)
    local uid = begin.platforms[1].platformUid
    assert(begin.platforms[1].lineage == "lineage:old:60" and begin.platforms[1].generation == 1)
    locks[6] = {kind = "startup", surface_index = 16}
    local result = recovery.reconcile(6, uid, nil, false,
        verdict({verdict = "duplicate", lineage = "lineage:old:60", generation = 1, holderInstanceId = 2, holderGeneration = 2}))
    assert(result.success and result.quarantined and locks[6].kind == "quarantine" and p.hidden, "a duplicate verdict released the platform")
    assert(locks[6].quarantine.reason == "duplicate" and locks[6].quarantine.holder_instance_id == 2 and locks[6].quarantine.epoch == "boot")
    locks[6] = {kind = "startup", surface_index = 16}
    local changed = recovery.reconcile(6, uid, nil, false, verdict({verdict = "normal", lineage = "lineage:old:60", generation = 0}))
    assert(changed.quarantined and locks[6].quarantine.reason == "reconcile_error", "a stale verdict released the platform")
    locks[6] = {kind = "startup", surface_index = 16}
    local forged = recovery.reconcile(6, uid, nil, false, verdict({verdict = "normal", mint = true, lineage = "lineage:boot:61", generation = 0}))
    assert(forged.quarantined and locks[6].quarantine.reason == "reconcile_error", "a forged mint replaced a lineage")
    locks[6] = {kind = "startup", surface_index = 16}
    assert(recovery.reconcile(6, uid, nil, false, "not json").quarantined, "an unreadable verdict released the platform")
    local fresh = add(7, 70)
    locks[7] = {kind = "startup", surface_index = 17}
    fresh.hidden = true
    local fresh_uid
    for _, entry in ipairs(recovery.begin("boot", "journal", false, "plugin_history", false).platforms) do
        if entry.platformIndex == 7 then fresh_uid = entry.platformUid end
    end
    assert(fresh_uid == "boot:70")
    local wrong_mint = recovery.reconcile(7, fresh_uid, nil, false, verdict({verdict = "normal", mint = true, lineage = "lineage:boot:71", generation = 0}))
    assert(wrong_mint.quarantined and locks[7].quarantine.reason == "reconcile_error" and fresh.hidden, "a mint for another hub was recorded")
    assert(not (env.storage.surface_export_lineages or {})[7])
    locks[7] = {kind = "startup", surface_index = 17}
    local late_mint = recovery.reconcile(7, fresh_uid, nil, false, verdict({verdict = "normal", mint = true, lineage = "lineage:boot:70", generation = 1}))
    assert(late_mint.quarantined, "a mint started above generation zero")
    locks[7] = {kind = "startup", surface_index = 17}
    assert(recovery.reconcile(7, fresh_uid, nil, false, verdict({verdict = "normal", mint = true, lineage = "lineage:boot:70", generation = 0})).success)
    assert(locks[7] == nil and env.storage.surface_export_lineages[7].lineage == "lineage:boot:70")
    fresh.valid = false
    env.game.forces.player.platforms[7] = nil
    locks[6] = {kind = "startup", surface_index = 16}
    local adopt = verdict({verdict = "rollback_other", adopt = true, lineage = "lineage:old:60", generation = 1, adoptGeneration = 3})
    assert(recovery.reconcile(6, uid, nil, false, adopt).quarantined, "plugin_history adopted a rolled-back copy")
    locks[6] = {kind = "startup", surface_index = 16}
    assert(recovery.reconcile(6, uid, nil, false, verdict({verdict = "normal", lineage = "lineage:old:60", generation = 1})).success)
    assert(locks[6] == nil and not p.hidden and env.storage.surface_export_lineages[6].generation == 1)
    print("PASS only a normal verdict unlocks; every other verdict, stale verdict, forged mint or unreadable verdict quarantines")

    recovery.startup()
    assert(recovery.begin("save-boot", "journal", false, "save_game", true).success)
    local adopted = recovery.reconcile(6, uid, nil, false, adopt)
    assert(adopted.success and not adopted.quarantined and locks[6] == nil and adopted.notice.status == "accepted")
    assert(env.storage.surface_export_lineages[6].generation == 3, "adoption did not advance the generation")
    recovery.startup()
    assert(recovery.begin("save-boot-2", "journal", false, "save_game", true).success)
    local lower = verdict({verdict = "rollback_other", adopt = true, lineage = "lineage:old:60", generation = 3, adoptGeneration = 3})
    assert(recovery.reconcile(6, uid, nil, false, lower).quarantined, "adoption kept a non-increasing generation")
    locks[6] = {kind = "startup", surface_index = 16}
    assert(recovery.reconcile(6, uid, nil, false, verdict({verdict = "duplicate", adopt = true, adoptGeneration = 4,
        lineage = "lineage:old:60", generation = 3})).quarantined, "save_game adopted a duplicate")
    local finished = recovery.finish()
    assert(finished.success and finished.quarantined == 1)
    print("PASS save_game adopts only rollback_other with a higher generation")

    local answer = recovery.lineage_presence(json.encode({"lineage:old:60", "lineage:none:1"}))
    assert(answer.success and answer.lineages[1].present == true and answer.lineages[1].generation == 3,
        "a quarantined copy was reported absent")
    assert(answer.lineages[1].platformIndex == 6 and answer.lineages[1].platformUid == uid, "presence did not identify the holding copy")
    assert(answer.lineages[2].present == false)
    env.storage.source_recovery_ready = false
    assert(not recovery.lineage_presence(json.encode({"lineage:old:60"})).success, "a reconciling instance answered presence")
    print("PASS presence answers only when recovery is ready")
end

do
    local force = {name = "player", valid = true, platforms = {}, set_surface_hidden = noop, get_surface_hidden = function() return false end}
    local env = setmetatable({storage = {source_recovery_ready = true, locked_platforms = {}, source_recovery_identities = {}},
        game = {tick = 50, forces = {player = force}, print = noop}, log = noop}, {__index = _G})
    local function add(index, hub)
        local platform = {valid = true, index = index, name = "ship-" .. index, force = force, hidden = false,
            surface = {valid = true, index = index + 10}, hub = {valid = true, unit_number = hub}}
        force.platforms[index] = platform
        env.storage.source_recovery_identities[index] = {uid = "a:" .. hub, surface_index = index + 10, hub_unit_number = hub}
        return platform
    end
    local deleted = {}
    local modules = {}
    env.require = function(name)
        local short = name:match("^modules/surface_export/(.*)$") or name
        if modules[short] then return modules[short] end
        local loaded
        if short == "utils/platform-identity" or short == "utils/surface-lock" or short == "utils/surface-lock-freeze"
            or short == "utils/surface-lock-quarantine" or short == "utils/platform-lineage"
            or short == "utils/transfer-receipts" then
            loaded = assert(loadfile(root .. short .. ".lua", "t", env))()
        elseif short == "utils/game-utils" then
            loaded = {ACTIVATABLE_ENTITY_TYPES = {}, run_beacons = function() end, stop_hub_deliveries = noop, restart_hub_deliveries = noop, pcall_warn = function(_, fn) fn() end, write_burner_heat = function() return true end, write_temperature = function() return true end, write_energy = function() return true end, delete_platform = function(p)
                deleted[#deleted + 1] = p.index; force.platforms[p.index] = nil; p.valid = false; return true end}
        elseif short == "utils/platform-schedule" then
            loaded = {apply = function() return true end, capture = function() return {} end}
        elseif short == "core/gateway" then
            loaded = {evacuate_passengers = function() return {success = true, failures = 0} end}
        elseif short == "core/source-recovery" then
            loaded = {matches = function(p, uid) return modules["utils/platform-identity"](p) == uid end}
        elseif short == "core/passenger-transit" then
            loaded = {depart = function() return {} end, settle = noop, notify_departed = noop, transfer_released = noop}
        elseif short == "utils/operation-timing" then
            loaded = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = function() return noop end})
        else
            loaded = setmetatable({}, {__index = function() return noop end})
        end
        modules[short] = loaded
        return loaded
    end
    env.require("utils/platform-identity")
    local locks = env.require("utils/surface-lock")
    local lineage = env.require("utils/platform-lineage")
    local delete = assert(loadfile(root .. "interfaces/remote/delete-platform-for-transfer.lua", "t", env))()
    local L = "lineage:boot-a:30"

    local outbound = add(3, 30)
    assert(lineage.record(outbound, L, 0))
    env.storage.locked_platforms[3] = {kind = "transfer", phase = "pre_commit", transfer_job_id = "job-out", platform_name = "ship-3",
        force_name = "player", platform_index = 3, surface_index = 13, platform_uid = "a:30", frozen_states = {}}
    assert(delete(3, "ship-3", "player", "job-out", "a:30") == "SUCCESS")
    assert(env.storage.surface_export_lineages[3] == nil, "a deleted source kept its lineage record")
    env.storage.surface_export_lineages[3] = {lineage = L, generation = 0, surface_index = 13, hub_unit_number = 30}
    local reused = add(3, 32)
    assert(lineage.record(reused, "lineage:boot-a:32", 0), "a reused index was blocked by the departed platform's record")
    print("PASS a deleted source forgets its lineage, and its index can be reused")

    local held = add(4, 40)
    held.hidden = true
    local function quarantine(owner)
        env.storage.locked_platforms[4] = {kind = "quarantine", platform_name = "ship-4", force_name = "player", platform_index = 4,
            surface_index = 14, platform_uid = "a:40", frozen_states = {}, original_platform_hidden = false,
            quarantine = {reason = "in_transit", lineage = "lineage:boot-a:40", epoch = "boot", owner_job_id = owner}}
        held.hidden = true
        return env.storage.locked_platforms[4]
    end
    local q = quarantine("job-in-flight")
    assert(not locks.unlock_platform(4, nil, nil, nil, "job-other"), "another transfer released an in-transit quarantine")
    assert(not locks.unlock_current_lock(4, q), "a generic unlock released an in-transit quarantine")
    assert(locks.get_source_transfer_lock_state("job-other", 4, "ship-4", "player").state == "identity_mismatch")
    assert(locks.get_source_transfer_lock_state("job-in-flight", 4, "ship-4", "player").state == "pre_commit",
        "the owning transfer could not prove its source was never deleted")
    assert(locks.unlock_platform(4, nil, nil, nil, "job-in-flight"), "the owning transfer's rollback could not release its source")
    assert(env.storage.locked_platforms[4] == nil and held.hidden == false, "the rolled-back source is not usable")
    quarantine(nil)
    assert(not locks.unlock_platform(4, nil, nil, nil, "job-in-flight"), "a quarantine without an owner was released by a job")
    assert(delete(4, "ship-4", "player", "job-in-flight", "a:40"):find("^ERROR:"), "an unowned quarantine was deleted")
    quarantine("job-in-flight")
    assert(delete(4, "ship-4", "player", "job-other", "a:40"):find("^ERROR:"), "another transfer deleted an in-transit quarantine")
    assert(held.valid and env.storage.locked_platforms[4].kind == "quarantine")
    assert(delete(4, "ship-4", "player", "job-in-flight", "a:40") == "SUCCESS", "the owning transfer could not delete its source")
    assert(not held.valid and env.storage.locked_platforms[4] == nil)
    print("PASS an in-transit quarantine is resolved only by its own transfer: rollback releases it, success deletes it")
end

do
    local env, _, add, locks, recovery = recovery_world()
    add(8, 80)
    recovery.startup()
    local uid = recovery.begin("boot", "journal", false, "plugin_history", false).platforms[1].platformUid
    local in_transit = recovery.reconcile(8, uid, nil, false,
        verdict({verdict = "in_transit", mint = true, lineage = "lineage:boot:80", generation = 0, ownerJobId = "job-8"}))
    assert(in_transit.quarantined and locks[8].quarantine.owner_job_id == "job-8", "an in-transit quarantine lost its owning transfer")
    locks[8] = {kind = "startup", surface_index = 18}
    assert(recovery.reconcile(8, uid, nil, true, verdict({verdict = "normal", ownerJobId = "job-8"})).quarantined)
    assert(locks[8].quarantine.reason == "unresolved_handoff" and locks[8].quarantine.owner_job_id == "job-8")
    locks[8] = {kind = "startup", surface_index = 18}
    assert(recovery.reconcile(8, uid, nil, false, verdict({verdict = "duplicate", ownerJobId = "job-8"})).quarantined)
    assert(locks[8].quarantine.owner_job_id == nil, "a duplicate became releasable by a transfer")
    locks[20] = {kind = "startup", surface_index = 30}
    local absent = recovery.reconcile(20, "gone:1", nil, false, verdict({verdict = "normal"}))
    assert(absent.success and not absent.quarantined and locks[20] == nil, "an absent platform left an orphan lock")
    print("PASS only in-transit and unresolved-handoff quarantines record their owning transfer; absent platforms leave no lock")
end

do
    local env, _, add, locks, recovery = recovery_world()
    local p = add(9, 90)
    add(10, 91)
    env.storage.surface_export_lineages = {[9] = {lineage = "lineage:old:90", generation = 1, surface_index = 19, hub_unit_number = 90}}
    recovery.startup()
    local begin = recovery.begin("save", "journal", true, "save_game", true)
    local uid
    for _, entry in ipairs(begin.platforms) do if entry.platformIndex == 9 then uid = entry.platformUid end end
    local accepted_called = false
    local lock_api = env.require("modules/surface_export/utils/surface-lock")
    lock_api.accept_restored_source = function() accepted_called = true; return true end
    env.storage.surface_export_lineages[10] = {lineage = "lineage:old:90", generation = 0, surface_index = 20, hub_unit_number = 91}
    local refused = recovery.reconcile(9, uid, "job-old", false,
        verdict({verdict = "rollback_other", adopt = true, lineage = "lineage:old:90", generation = 1, adoptGeneration = 2}))
    assert(refused.quarantined and not accepted_called and locks[9].kind == "quarantine" and p.hidden,
        "an adoption whose lineage could not be recorded released the platform")
    assert(env.storage.surface_export_lineages[9].generation == 1)
    print("PASS an adoption whose generation cannot be recorded stays quarantined")
end
