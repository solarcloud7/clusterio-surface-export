local root = "docker/seed-data/external_plugins/surface_export/module/"
local function check(condition, message) assert(condition, message) end
local bundle, published, history
local publish_error
local validation = {success = false, failedStage = "belts", mismatchDetails = "rejected", cleanup_failed = true,
    cleanup_error = "evacuation refused", destinationPreserved = true,
    expectedItemCounts = {iron = 2}, actualItemCounts = {iron = 1}, expectedFluidCounts = {water = 5}, actualFluidCounts = {water = 4}}
local job = {job_id = "job", platform_name = "test", transfer_id = "123:export", operation_id = "operation", source_instance_id = 123,
    force_name = "player", started_tick = 1, target_surface = {valid = true}, target_platform = {valid = true, name = "test"},
    metrics = {}, total_entities = 4, platform_data = {payload = true}}
local deps = {
    ["export_scanners/fluid-registry"] = {new = function() return {} end, list = function() return {"segment"} end},
    ["export_scanners/inventory-scanner"] = {},
    ["export_scanners/entity-scanner"] = {scan_surface = function() return {{name = "belt"}} end},
    ["utils/debug-export"] = {
        export_import_result = function() end,
        write_failure_black_box = function(_, data) bundle = data; return "failure.json" end,
    },
    ["utils/platform-schedule"] = {},
    ["utils/operation-timing"] = {},
    ["import_phases/belt_restoration"] = {attribute_lines = function() return {"left", "right"} end},
    ["utils/game-utils"] = {FORCE_SYNC_PROPS = {}},
    ["utils/util"] = {parse_fluid_temp_key = function(key) return key end},
    ["utils/phase-profiler"] = {get = function() return {} end, discard = function() end},
    ["utils/phase-recorder"] = {phase_ticks = function() return 0 end, build_spans = function() return {} end},
    ["utils/transaction-history"] = {record_import = function(j, v) history = {j, v} end},
}
local env = setmetatable({storage = {async_job_results = {job = {}}}, game = {tick = 10, forces = {player = {}}},
    script = {active_mods = {base = "2.1.17"}}, log = function() end}, {__index = _G})
env.require = function(path)
    if path == "modules/clusterio/api" then return {send_json = function(channel, event)
        check(channel == "surface_export_import_complete", "wrong event")
        check(env.storage.async_job_results.job.completion == event, "event published before retention")
        if publish_error then error("lost publish") end
        published = event
    end} end
    return assert(deps[path:gsub("^modules/surface_export/", "")], path)
end
local reporting = assert(loadfile(root .. "core/import-reporting.lua", "t", env))()
check(reporting.bank_failure_black_box(job, validation), "failure evidence not banked")
check(bundle.replay_payload == job.platform_data and bundle.diff.items.iron.delta == -1, "failure evidence changed")
check(validation.failureBlackBox.file == "failure.json", "failure reference lost")
reporting.publish(job, validation, 9)
check(published.success == false and published.validation == validation and published.cleanup_failed, "failure verdict changed")
check(published.failed_stage == "belts" and published.cleanup_error == "evacuation refused" and published.destination_preserved, "recovery evidence lost")
check(published.transfer_id == job.transfer_id and published.operation_id == job.operation_id, "identity lost")
publish_error = true
check(not pcall(reporting.publish, job, validation, 9), "publication failure swallowed instead of reaching quarantine")
check(env.storage.async_job_results.job.completion.validation == validation, "publication failure lost retained verdict")
reporting.record_performance(job, validation)
check(history[1] == job and history[2] == validation, "history changed")
print("PASS import reporting: failure evidence, failed verdicts, retention-before-publication and history")
