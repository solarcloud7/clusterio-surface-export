-- Real scheduler, completion pipeline and diagnostic writer, with mocked engine operations.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function size(t) local n = 0; for _ in pairs(t or {}) do n = n + 1 end; return n end
local function scenario(standalone, error_at, clone, purpose)
local events, modules, attempts, cached = {}, {}, 0, nil
local machine = {circuit_set_recipe = true}
local env = setmetatable({game = {tick = 100, print = function() error("export phases must not broadcast chat") end, forces = {player = {valid = true, platforms = {[3] = {name = "fixture", hub = {get_inventory = function() return {get_contents = function() return {} end} end}}}}}}, defines = {inventory = {}},
    storage = {async_jobs = {}, async_job_results = {}, surface_export_config = {debug_mode = true},
        locked_platforms = {[3] = {kind = "transfer", transfer_job_id = "test"}}},
    log = noop, table_size = size}, {__index = _G})
local function mark(name)
    attempts = attempts + 1
    assert(not events[name], "repeated step: " .. name); events[name] = env.game.tick
    if name == error_at then error("injected " .. name .. " failure") end
end
local stub = setmetatable({}, {__index = function() return noop end})
for _, name in ipairs({"utils/surface-lock", "core/import-session", "core/import-pipeline",
    "core/import-completion", "import_phases/active_state_restoration",
    "core/gateway-config-staging", "utils/transaction-history", "core/job-results",
    "utils/version-compat", "export_scanners/entity-handlers", "export_scanners/tile_scanner",
    "import_phases/belt_restoration"}) do modules[name] = stub end
modules["validators/ship-settings"] = {pack = function(read) return read end, read = function()
    assert(not events.belt_begin and not events.settings, "the hub can build a machine between the listing and this reading")
    mark("settings"); return {} end}
modules["import_phases/circuit_memory"] = {process_tick = noop, remembers = noop, recipe_item = function(entity) return entity end}
modules["utils/operation-timing"] = {start = noop, stop = noop, finish = noop,
    scope = function(_, stage, fn, ...) mark(stage); return fn(...) end}
modules["utils/game-utils"] = {INSERTER_BONUSES = {}, pcall_warn = function(_, fn) return pcall(fn) end}
modules["utils/surface-lock"] = {unlock_platform = function(index, _, _, _, job_id)
    assert(index == 3 and job_id == "test", "export cleanup omitted its job identity")
    mark("unlock"); return true
end, destination_hold_owns_surface = function() return false end, get_lock_data = noop}
modules["utils/export-cache"] = {prune = function() mark("prune") end,
    record = function(_, data) mark("cache"); assert(data.payload == "compressed"); assert(data.platform_uid == "fixture:copy" and data.force_name == "player")
        assert(data.purpose == purpose, "the cached export lost its resolution purpose")
        cached = data end}
modules["utils/platform-schedule"] = {summarize = function() return {} end}
modules["export_scanners/entity-scanner"] = {scan_items_on_ground = function() return {} end}
modules["export_scanners/inventory-scanner"] = {extract_belt_items = function() mark("belt_read"); return {} end}
modules["core/source-belt-cargo"] = {budget = function() return 100 end,
    owning_lock = function(job) return env.storage.locked_platforms[job.platform_index] end,
    begin = function(job) assert(job.destination_instance_id, "a standalone export staggered its belts")
        assert(env.storage.locked_platforms[3].circuits[1], "the belts were emptied before the circuits were read")
        assert(not machine.circuit_set_recipe, "an emptied belt could take the recipe from an idle machine"); mark("belt_begin") end,
    step = function() mark("belt_step"); return true end,
    finish = function() return {belts = 1, stacks = 0} end}
modules["export_scanners/fluid-registry"] = {list = function() return {} end}
modules["export_scanners/source-cargo-integrity"] = {record = noop, verdict = function() return {ok = true} end}
modules["validators/verification"] = {count_all_items = function() mark("verify"); return {} end,
    count_fluid_segments = function() return {} end}
local payload = {entities = {{entity_id = 1}}, tiles = {}, platform_name = "fixture", platform_uid = "fixture:copy", purpose = purpose}
local function encode(data) return data == payload and '{"captured":true}' or '{}' end
modules["utils/json-compat"] = {encode_json_compat = encode}
modules["utils/util"] = {encode_json_compat = encode, write_file_compat = function() return true end}
env.helpers = {encode_string = function(data) assert(data == '{"captured":true}'); return "compressed" end}
env.require = function(path)
    if path == "modules/clusterio/api" then return {send_json = function(channel) mark(channel) end} end
    local name = assert(path:match("^modules/surface_export/(.*)$"))
    if not modules[name] then modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
    return modules[name]
end
if clone then
    modules["core/import-pipeline"] = {queue = function(_, name, force, requester)
        assert(name == "clone-fixture" and force == "player" and requester == "clone")
        if clone == "refused" then return nil, "admission refused" end
        return "clone-import"
    end}
end
local pipeline = env.require("modules/surface_export/core/export-pipeline")
local admitted, admission_error = pipeline.queue(3, "player")
assert(admitted == nil and admission_error == "Startup recovery is not ready")
pipeline.process_batch = function() return true end -- entity engine operations are covered separately
local scheduler = env.require("modules/surface_export/core/async-processor")
local job = {job_id = "test", type = "export", started_tick = 100, current_index = 1, total_entities = 1,
    platform_index = 3, platform_name = "fixture", force_name = "player", destination_instance_id = 2,
    circuit_entities = {{valid = true, unit_number = 1, type = "assembling-machine", position = {}, get_control_behavior = function() return machine end}},
    export_data = payload, belt_entities = {[1] = {valid = true}}, surface = {valid = true}, census = {}, listed_tick = 100, hub_contents = "", belt_capture = {started_tick = 101}}
env.storage.async_jobs.test = job
if standalone then job.destination_instance_id = nil end
if clone then job.clone_dest_name = "clone-fixture" end
job.purpose = purpose
local shift = standalone and 0 or 1
for tick = 100, 103 + shift do
    env.game.tick = tick
    pcall(scheduler.process_tick)
    if error_at and events[error_at] then
        local count = size(events)
        local attempts_before = attempts
        for later = tick + 1, tick + 3 do
            env.game.tick = later
            modules["core/async-processor"] = nil
            scheduler = env.require("modules/surface_export/core/async-processor")
            pcall(scheduler.process_tick)
        end
        assert(size(events) == count, "interrupted export advanced after " .. error_at)
        assert(attempts == attempts_before, "interrupted export retried " .. error_at)
        if error_at == "surface_export_complete" then
            local result = assert(env.storage.async_job_results.test)
            assert(result.status == "failed" and result.error:find("notification", 1, true),
                "notification failure was reported as a completed job")
            assert(not events.unlock, "transfer notification failure unlocked without controller resolution")
            return
        end
        assert(job.completion_interrupted, "export can replay " .. error_at .. " after interruption")
        assert(not env.storage.async_job_results.test or not env.storage.async_job_results.test.complete)
        assert(not events.unlock, "interrupted export unlocked its source")
        return
    end
end
assert(events.surface_export_complete, "the finished export was not published")
if standalone then
    assert(machine.circuit_set_recipe, "a standalone export changed a machine on the ship")
    assert(events.belt_read and not events.belt_begin, "a standalone export must capture its belts in one callback")
    assert(events.settings and payload.verification.restore_readings.settings and not payload.verification.settings and not payload.verification.entity_flags,
        "a standalone export keeps its readings where no transfer looks for them")
    assert(cached.verification.item_counts and cached.verification.fluid_counts and not cached.verification.restore_readings,
        "the readings are stored twice, in the payload and beside it")
else
    assert(events.settings and payload.verification.settings and events.belt_begin and events.belt_step and not events.belt_read,
        "a transfer must begin the staggered belt capture and step it")
end
if standalone and purpose ~= "resolution" then
    assert(events.unlock and events.unlock >= events.surface_export_complete, "standalone export unlocked before publication")
elseif purpose == "resolution" then
    assert(not events.unlock, "a resolution snapshot released the copy it is about to delete")
else
    assert(not events.unlock, "transfer export released its source")
end
assert(not env.storage.async_jobs.test and env.storage.async_job_results.test.complete)
if clone then
    local result = env.storage.async_job_results.test
    if clone == "refused" then
        assert(result.clone_import_job_id == nil and result.clone_import_error == "admission refused")
    else assert(result.clone_import_job_id == "clone-import" and result.clone_import_error == nil) end
end
end
scenario(false)
scenario(true)
scenario(true, nil, true)
scenario(true, nil, "refused")
scenario(true, nil, nil, "resolution")
scenario(false, "surface_export_complete")
scenario(false, "belt_step")
print("PASS transfer/standalone export completion, staggered transfer belt capture, one-callback standalone capture and interrupted exports")
