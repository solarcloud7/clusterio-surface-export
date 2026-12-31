local root = "docker/seed-data/external_plugins/surface_export/module/"
local noop = function() end
local first = {valid = true, unit_number = 1, type = "inserter", active = true, is_updatable = true, disabled_by_script = false}
local second = setmetatable({valid = true, unit_number = 2, type = "inserter", active = true, is_updatable = true}, {
    __index = {disabled_by_script = false},
    __newindex = function() error("injected entity deactivation failure") end,
})
local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
    return filter.name and {} or {first, second}
end}
local force = {valid = true, name = "player", get_surface_hidden = function() return false end,
    set_surface_hidden = noop}
local platform = {valid = true, name = "fixture", index = 3, surface = surface, hidden = false, paused = false, force = force}
force.platforms = {[3] = platform}
local uid = "destination:3"
local deleteAccepted = false
local evacuation = "success"
local deleteCalls = 0
local env = setmetatable({storage = {}, game = {tick = 1, forces = {player = force}}, log = noop,
    defines = {space_platform_state = {waiting_at_station = 7}}}, {__index = _G})
local notices = {}
env.game.print = function(message)
    assert(not env.storage.destination_holds.released, "arrival announced before release")
    notices[#notices + 1] = message
end
env.require = function(name)
    if name:find("core/gateway", 1, true) then return {evacuate_passengers = function()
        if evacuation == "throw" then error("injected evacuation failure") end
        if evacuation == "missing" then return nil end
        return {success = evacuation == "success", failures = evacuation == "success" and 0 or 1}
    end} end
    if name:find("route-alerts", 1, true) then return {raise = function(p, kind, icon, reason) env.route_alert = {platform = p, kind = kind, icon = icon, reason = reason} end} end
    if name:find("platform-identity", 1, true) then return function() return uid end end
    if name:find("transfer-receipts", 1, true) then return assert(loadfile(root .. "utils/transfer-receipts.lua", "t", env))() end
    if name:find("version-compat", 1, true) then return {} end
    if name:find("game-utils", 1, true) then return {
        ACTIVATABLE_ENTITY_TYPES = {inserter = true}, delete_platform = function() deleteCalls = deleteCalls + 1; return deleteAccepted end,
        script_enabled = assert(loadfile(root .. "utils/game-utils.lua", "t", env))().script_enabled,
        write_burner_heat = function() return true end, write_temperature = function() return true end,
        write_energy = assert(loadfile(root .. "utils/game-utils.lua", "t", env))().write_energy,
        pcall_warn = function(_, fn) assert(pcall(fn)) end,
        stop_hub_deliveries = function(hub) hub.sending = false return true end,
        restart_hub_deliveries = function(hub) hub.sending = true end,
    } end
    if name:find("surface-lock", 1, true) then return {complete_cargo_pods = function() return 0, 0, 0 end} end
    if name:find("platform-lineage", 1, true) then return assert(loadfile(root .. "utils/platform-lineage.lua", "t", env))() end
    if name:find("clusterio/api", 1, true) then return {} end
    if name:find("arrival-warnings", 1, true) then return assert(loadfile(root .. "core/arrival-warnings.lua", "t", env))() end
    if name:find("ship-wait", 1, true) then return assert(loadfile(root .. "utils/ship-wait.lua", "t", env))() end
    if name:find("machine-text", 1, true) then return assert(loadfile(root .. "utils/machine-text.lua", "t", env))() end
    error(name)
end
local holds = assert(loadfile(root .. "core/destination-hold.lua", "t", env))()
local ok, err = holds.stage("transfer", platform, force, true)
assert(not ok and err:find("injected entity", 1, true))
assert(platform.hidden and platform.paused and first.disabled_by_script)
assert(holds.get("transfer").preparation_failed, "partial hold was released")
assert(not holds.go_live("transfer"), "partial preparation activated")
assert(not holds.discard("transfer"), "refused deletion reported success")
assert(holds.get("transfer"), "refused deletion released the hold")
deleteAccepted = true
for _, mode in ipairs({"refused", "throw", "missing"}) do
    evacuation = mode
    local before = deleteCalls
    assert(not holds.discard("transfer"), "failed evacuation authorized destination deletion")
    assert(deleteCalls == before and holds.get("transfer"), "failed evacuation lost the held destination")
end
evacuation = "success"
assert(holds.discard("transfer") and not holds.get("transfer"))
assert(#notices == 0, "failed preparation or discard announced an arrival")
print("PASS partial staging and refused discard retain quarantine; incomplete preparation cannot activate")

surface.find_entities_filtered = function() return {} end
assert(holds.stage("released", platform, force, true))
assert(holds.go_live("released"))
local firstReceipt = env.storage.surface_export_transfer_receipts.destination_live.records.released
local replayOk, replayReceipt = holds.go_live("released")
assert(replayReceipt.platform_name == "fixture", "replayed arrival lost the destination name")
assert(replayOk and replayReceipt == firstReceipt, "lost activation reply cannot be retried")
assert(#notices == 1 and notices[1] == "Platform 'fixture' arrived.", "release replay duplicated the arrival")
platform.valid = false
assert(not holds.go_live("released"), "receipt accepted a missing destination")
platform.valid = true
assert(not holds.stage("released", platform, force, true), "released ID created a new held copy")
assert(not holds.go_live("unknown"), "missing receipt manufactured activation success")
print("PASS activation receipt is idempotent and cannot stage another destination")

do
    local charged, drained = {valid = true, energy = 0}, {valid = true, energy = 0}
    local gone = setmetatable({valid = false}, {__newindex = function() error("wrote to a missing entity") end})
    local broken = setmetatable({valid = true, name = "accumulator", position = {x = 1, y = 2}}, {__newindex = function() error("injected energy write failure") end})
    local staged, hold = holds.stage("energy", platform, force, true)
    assert(staged)
    hold.stored_energy = {{entity = broken, energy = 1}, {entity = gone, energy = 1},
        {entity = charged, energy = 1234567.890625}, {entity = drained, energy = 5000000}}
    charged.energy, drained.energy = 1240000, 4990000
    assert(holds.verify("energy") and charged.energy == 1240000, "checking the hold changed the charge")
    assert(holds.go_live("energy"), "a failed energy write blocked the release")
    assert(charged.energy == 1234567.890625 and drained.energy == 5000000, "the hold changed the stored energy")
    charged.energy = 1300000
    assert(holds.go_live("energy") and charged.energy == 1300000, "a repeated release rewound a running platform")
    print("PASS release restores the charge an accumulator had before the hold, once")
end

do
    local ran = {valid = true, unit_number = 11, type = "inserter", is_updatable = true, active = true, disabled_by_script = false}
    local stopped = {valid = true, unit_number = 12, type = "inserter", is_updatable = true, active = false, disabled_by_script = true}
    local built = {valid = true, unit_number = 13, type = "inserter", is_updatable = true, active = true, disabled_by_script = false}
    local present = {ran, stopped}
    surface.find_entities_filtered = function(filter) return filter.name and {} or present end
    assert(holds.stage("built", platform, force, true) and ran.disabled_by_script)
    ran.active, stopped.active = false, true
    present[3] = built
    assert(holds.go_live("built"))
    assert(not ran.disabled_by_script and stopped.disabled_by_script, "release changed which machines ran on the original")
    assert(not built.disabled_by_script, "a machine built from a ghost during the hold was switched off for good")
    surface.find_entities_filtered = function() return {} end
    print("PASS a machine built during the hold keeps running after release")
end

platform.hidden = true
assert(not holds.get("preparing"), "temporary hiding manufactured a validated hold")
assert(not holds.go_live("preparing"), "temporary hiding authorized activation")
assert(holds.stage("preparing", platform, force, true, {platform_hidden = false, surface_hidden = false}))
assert(holds.go_live("preparing"))
assert(platform.hidden == false, "completed import retained temporary preparation visibility")
print("PASS early preparation visibility is restored only through a validated hold")

do
    local surface_hidden, fail_once
    local get_hidden, set_hidden, find = force.get_surface_hidden, force.set_surface_hidden, surface.find_entities_filtered
    force.get_surface_hidden = function() return surface_hidden end
    force.set_surface_hidden = function(_, hidden) surface_hidden = hidden end
    surface.find_entities_filtered = function()
        if fail_once then fail_once = false error("injected stage failure") end
        return {}
    end
    for index, flags in ipairs({{false, false}, {false, true}, {true, false}, {true, true}}) do
        local id = "flags-" .. index
        surface_hidden, platform.hidden, platform.paused = flags[1], flags[2], false
        fail_once = true
        assert(not holds.stage(id, platform, force) and not fail_once and not holds.get(id))
        assert(surface_hidden == flags[1] and platform.hidden == flags[2] and not platform.paused, "a refused hold changed the platform")
        assert(holds.stage(id, platform, force) and surface_hidden and platform.hidden and platform.paused)
        assert(holds.go_live(id))
        assert(surface_hidden == flags[1] and platform.hidden == flags[2] and not platform.paused, "the release changed the platform's own visibility")
    end
    local _, old = holds.stage("old-save", platform, force)
    old.original_platform_hidden = nil
    assert(holds.go_live("old-save") and platform.hidden, "a hold that saved no platform visibility changed it")
    force.get_surface_hidden, force.set_surface_hidden, surface.find_entities_filtered = get_hidden, set_hidden, find
    platform.hidden = false
    print("PASS a release or a refused hold restores the visibility and pause the platform had")
end

do
    local staged, hold = holds.stage("owner", platform, force, true)
    local second, reason = holds.stage("other", platform, force, true)
    assert(staged and not second and reason:find("already held by transfer_id owner", 1, true), "two transfers held one ship")
    assert(holds.get("owner") == hold and not holds.get("other") and holds.verify("owner"), "a refused second hold changed the first")
    assert(holds.go_live("owner") and not platform.hidden and not platform.paused, "a refused second hold changed what the first restores")
    print("PASS a ship held by one transfer cannot be held by another")
end

platform.paused = true
platform.get_schedule = function() return {current = 2} end
local staged, route_hold = holds.stage("route", platform, force, true)
assert(staged and route_hold.original_paused == true)
route_hold.resume_route = true
assert(platform.paused == true, "the hold keeps a continuing route parked until release")
assert(holds.go_live("route"))
assert(platform.paused == false, "a continuing route must leave the destination moving at release")
platform.paused = true
assert(holds.stage("parked", platform, force, true))
assert(holds.go_live("parked"))
assert(platform.paused == true, "a hub arrival without a continuing route stays parked")
assert(env.route_alert == nil, "an ordinary gateway arrival raises no route alert")
platform.paused = true
local _, blocked_hold = holds.stage("route-blocked", platform, force, true)
blocked_hold.route_hold = true
assert(holds.go_live("route-blocked"))
assert(platform.paused == true and env.route_alert and env.route_alert.icon == "surfexp_gateway_hub", "an arrival that cannot continue stays parked and raises an alert")
assert(env.route_alert.reason[2] == "holding at the Gateway: edit the schedule and unpause it", "the held alert says what to do")
platform.paused = true
local _, planet_hold = holds.stage("route-planet", platform, force, true)
planet_hold.route_hold, planet_hold.route_hold_planet = true, "gleba"
assert(holds.go_live("route-planet"))
assert(platform.paused == true and env.route_alert.reason[3][1] == "space-location-name.gleba", "an arrival for a planet this server does not have stays parked and names the planet")
force.print = noop
platform.paused = true
local _, passenger_hold = holds.stage("route-passengers", platform, force, true)
passenger_hold.resume_route = true
assert(holds.go_live("route-passengers", nil, {{name = "Solar", items = {{name = "iron-plate", count = 5}}}}))
assert(platform.paused == false, "a continuing route leaves without waiting for passengers to reconnect")
local arrival = env.storage.surface_export_arrivals.Solar["route-passengers"]
assert(arrival and arrival.items[1].count == 5, "the passenger still boards and receives their gear afterwards")
env.storage.surface_export_arrivals = nil
print("PASS a continuing route resumes only at release, without waiting for passengers, whose arrival is still recorded; other gateway arrivals stay parked")

do
    -- The game counts a wait for inactivity anew when the pause ends, so only a later write stays.
    local clock = {current = 2}
    platform.get_schedule = function() return clock end
    setmetatable(platform, {__index = function(_, key) if key == "state" then return platform.paused and 8 or 7 end end})
    local function arrive(id, tick, paused, waited)
        platform.paused, env.game.tick, clock.tick_of_last_activity = paused, tick, "untouched"
        local _, hold = holds.stage(id, platform, force, true)
        hold.waited = waited
        local _, result = holds.go_live(id)
        return clock.tick_of_last_activity, result.warnings
    end
    assert(arrive("waited", 90000, false, 3400) == 86600, "a ship that had almost waited long enough starts to wait again")
    assert(arrive("young", 100, false, 3400) == 0, "a wait longer than the age of the server")
    assert(arrive("new-stop", 90000, false, nil) == "untouched", "a ship at a new stop got the wait of the old one")
    assert(arrive("stays-paused", 90000, true, 3400) == "untouched")
    clock = setmetatable({}, {__newindex = function() error("injected clock failure") end})
    platform.paused = false
    local _, hold = holds.stage("clock-failure", platform, force, true)
    hold.waited = 3400
    local released, result = holds.go_live("clock-failure")
    assert(released and result.warnings[1].code == "waited" and result.warnings[1].text:find("waits there longer", 1, true), "a lost wait stopped the release, or nobody is told")
    setmetatable(platform, nil)
    platform.get_schedule = function() return {current = 2} end
    print("PASS a ship goes on waiting for inactivity where it was, unless it is at a new stop or stays paused")
end

assert(holds.stage("print-failure", platform, force, true))
local print_notice = env.game.print
env.game.print = function() error("injected chat failure") end
assert(holds.go_live("print-failure"), "chat failure changed the release result")
assert(holds.go_live("print-failure"), "chat failure lost the release receipt")
env.game.print = print_notice

assert(holds.stage("identity", platform, force, true, nil, "import-a"))
platform.name = "renamed"
assert(holds.verify("identity", "import-a"), "rename rejected the same copy")
assert(not holds.go_live("identity", "import-b"), "another job released the hold")
assert(not holds.discard("identity", "import-b"), "another job deleted the platform")
uid = "replacement:3"
assert(not holds.verify("identity"), "same indexes authorized a replacement UID")
assert(not holds.go_live("identity"), "replacement was activated")
assert(not holds.discard("identity"), "replacement was deleted")
assert(holds.get("identity"), "mismatched hold lost its recovery evidence")
uid = "destination:3"
assert(holds.go_live("identity", "import-a"))
uid = "replacement:3"
assert(not holds.go_live("identity"), "stale release receipt acknowledged a replacement")
uid = "destination:3"
print("PASS destination UID and job bind verification, activation, discard, and release receipts")

platform.hub = {valid = true, unit_number = 44, sending = true}
surface.find_entities_filtered = function(filter) return {filter.name and platform.hub} end
local carried = {lineage = "lineage:source-boot:9", generation = 2}
assert(not holds.stage("bad-lineage", platform, force, true, nil, "import-l", {lineage = "9", generation = 2}),
    "a per-copy uid became a destination lineage")
assert(not holds.stage("zero-generation", platform, force, true, nil, "import-l", {lineage = carried.lineage, generation = 0}),
    "a transfer arrival kept generation zero")
local staged_lineage, lineage_hold = holds.stage("lineage", platform, force, true, nil, "import-l", carried)
assert(staged_lineage and lineage_hold.lineage == carried.lineage and lineage_hold.generation == 2)
assert(platform.hub.sending == false, "a held copy could send its cargo to a planet")
assert(not holds.stage("lineage", platform, force, true, nil, "import-l", {lineage = "lineage:other:9", generation = 2}),
    "a re-stage changed the held lineage")
local verified, verified_hold = holds.verify("lineage", "import-l")
assert(verified and verified_hold.lineage == carried.lineage and verified_hold.generation == 2)
assert(not (env.storage.surface_export_lineages or {})[3], "a held copy recorded its lineage before release")
local live_copy = {valid = true, index = 7, name = "older copy", surface = {valid = true, index = 70}, hub = {valid = true, unit_number = 70}}
force.platforms[7] = live_copy
env.storage.surface_export_lineages = {[7] = {lineage = carried.lineage, generation = 1, surface_index = 70, hub_unit_number = 70}}
assert(not holds.go_live("lineage", "import-l"), "release created a second live local copy of one lineage")
assert(holds.get("lineage") and platform.hidden, "refused release lost the hold")
force.platforms[7] = nil
live_copy.valid = false
assert(holds.go_live("lineage", "import-l"), "a record left by a platform that already departed blocked its return")
assert(platform.hub.sending == true, "a released ship no longer sends cargo")
assert(env.storage.surface_export_lineages[3].lineage == carried.lineage and env.storage.surface_export_lineages[3].generation == 2)
local lineage_receipt = env.storage.surface_export_transfer_receipts.destination_live.records.lineage
assert(lineage_receipt.lineage == carried.lineage and lineage_receipt.generation == 2)
local replayed, replayed_receipt = holds.verify("lineage", "import-l")
assert(replayed and replayed_receipt.lineage == carried.lineage, "a lost activation reply lost the lineage")
local standalone_ok = holds.stage("standalone", platform, force, true, nil, "import-s")
assert(standalone_ok and holds.go_live("standalone", "import-s"))
assert(env.storage.surface_export_lineages[3].lineage == carried.lineage, "a standalone arrival rewrote a lineage")
env.storage.surface_export_lineages = nil
platform.hub, surface.find_entities_filtered = nil, function() return {} end
print("PASS destination holds carry the transfer lineage and record it only at release")

local function legacy(id)
    env.storage.destination_holds[id] = {transfer_id=id, force_name="player", platform_index=3,
        surface_index=8, original_hidden=false, original_platform_hidden=false, original_paused=false, active_states={}}
    return env.storage.destination_holds[id]
end
local legacy_hold=legacy("legacy")
env.storage.async_jobs={owner={type="import",job_id="owner",transfer_id="legacy",force_name="player",
    target_platform=platform,target_surface=surface}}
platform.hidden=true
holds.reconcile_legacy()
assert(legacy_hold.platform_uid==uid and legacy_hold.job_id=="owner")
holds.reconcile_legacy()
assert(holds.go_live("legacy","owner"),"verified saved job could not recover its legacy hold")
local unverified=legacy("unknown-owner")
holds.reconcile_legacy()
assert(unverified.identity_unverified and not holds.go_live("unknown-owner"))
assert(not holds.discard("unknown-owner"),"index-only legacy hold authorized deletion")
env.storage.destination_holds["unknown-owner"]=nil
local conflicting=legacy("legacy-conflict")
conflicting.platform_uid="other-copy"
env.storage.async_jobs.owner.transfer_id="legacy-conflict"
holds.reconcile_legacy()
assert(conflicting.identity_unverified and conflicting.platform_uid=="other-copy" and not conflicting.job_id)
assert(not holds.discard("legacy-conflict"))
env.storage.destination_holds["legacy-conflict"]=nil
local receipts=env.storage.surface_export_transfer_receipts.destination_live.records
receipts.old={force_name="player",platform_index=3,surface_index=8}
holds.reconcile_legacy()
assert(receipts.old.identity_unverified and not holds.go_live("old"),"old receipt invented current-copy authority")
print("PASS legacy destination ownership migrates only from exact saved job references; unknown evidence remains protected")

setmetatable(env.game.forces, {__index=function(_, key)
    assert(type(key)=="string", "Factorio force lookup requires a string")
end})
local incomplete=legacy("incomplete")
incomplete.force_name=nil
holds.reconcile_legacy()
assert(incomplete.identity_unverified)
assert(not holds.verify("incomplete"))
assert(not holds.go_live("incomplete"))
assert(not holds.discard("incomplete"))
assert(env.storage.destination_holds.incomplete==incomplete, "incomplete metadata released ownership")
env.storage.destination_holds.incomplete=nil
receipts.incomplete=incomplete
assert(not holds.go_live("incomplete"))
receipts.incomplete=nil
print("PASS incomplete location metadata retains destination ownership without engine lookup errors")

-- Circuit memory must not run or use up its job while the hold owns the surface.
env.storage = {destination_holds = {transfer = {}}, latch_rearm_jobs = {
    held = {version = 3, transfer_id = "transfer", at_tick = 0, stage = "supply", items = {}},
}}
env.require = function() return {} end
local rearm = assert(loadfile(root .. "import_phases/circuit_memory.lua", "t", env))()
rearm.process_tick()
assert(env.storage.latch_rearm_jobs.held.stage == "supply", "a held job ran")
assert(env.storage.latch_rearm_jobs.held.at_tick == 0, "a held job was rescheduled")
print("PASS circuit memory waits for destination release")

-- A job saved by an older plugin version still returns the original rules, however often the engine refuses them.
local allow_write = false
local parameters = {original = true}
local cb = setmetatable({}, {__newindex = function(_, key, value)
    assert(key == "parameters" and value == parameters)
    if not allow_write then error("injected rule refusal") end
end})
local item = {entity = {valid = true, get_control_behavior = function() return cb end}, captured_parameters = parameters}
local record = {version = 2, stage = "restore", at_tick = 0, items = {item}}
env.storage = {latch_rearm_jobs = {retry = record}}
for _ = 1, 3 do
    env.game.tick = record.at_tick
    rearm.process_tick()
    assert(env.storage.latch_rearm_jobs.retry == record and item.rules == parameters)
    rearm.process_tick()
end
allow_write = true
env.game.tick = record.at_tick
rearm.process_tick()
assert(item.rules == nil and record.stage == "finish")
rearm.process_tick()
assert(not env.storage.latch_rearm_jobs.retry)
print("PASS a refused rule restore retains the original rules and completes after engine recovery")

-- Saved before the older version had touched any rules: only the outputs are missing.
local early = {entity = {valid = false}, captured_parameters = parameters, captured_outputs = {{signal = {name = "signal-A"}, count = 1}}}
record = {version = 2, stage = "preflight", at_tick = 0, items = {early}}
env.storage = {latch_rearm_jobs = {early = record}}
rearm.process_tick()
assert(early.outputs == early.captured_outputs and not early.rules, "a memory saved before its restoration began was dropped")
print("PASS a memory restoration saved before it began starts over with its saved outputs")

-- An interrupted restoration may be quarantined, but that hold is never a validated destination.
local stub = setmetatable({}, {__index = function() return noop end})
env.require = function(name)
    if name:find("core/destination-hold", 1, true) then return holds end
    if name:find("core/import-completion-restore", 1, true) then return assert(loadfile(root .. "core/import-completion-restore.lua", "t", env))() end
    return stub
end
local completion = assert(loadfile(root .. "core/import-completion.lua", "t", env))()
local job = {job_id = "partial", transfer_id = "partial-transfer", target_platform = platform, target_surface = surface}
completion.interrupt(job, "injected partial inventory write")
assert(job.completion_interrupted.error == "injected partial inventory write")
assert(holds.get(job.transfer_id).preparation_failed)
assert(not holds.go_live(job.transfer_id), "interrupted import was released")
assert(platform.hidden and platform.paused, "interrupted destination escaped quarantine")
print("PASS interrupted import quarantine cannot authorize destination release")
