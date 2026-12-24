local root = "docker/seed-data/external_plugins/surface_export/module/"
local function check(condition, message) assert(condition, message) end
local bundle, published
local publish_error
local validation = {success = false, failedStage = "belts", mismatchDetails = "rejected", cleanup_failed = true,
    cleanup_error = "evacuation refused",
    expectedItemCounts = {iron = 2}, actualItemCounts = {iron = 1}, expectedFluidCounts = {["water@15C"] = 3, ["water@40C"] = 2}, actualFluidCounts = {["water@15C"] = 4}}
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
    ["utils/platform-schedule"] = {}, ["utils/version-compat"] = {}, ["utils/json-compat"] = {}, ["utils/string-utils"] = {},
    ["utils/operation-timing"] = {},
    ["import_phases/belt_restoration"] = {attribute_lines = function() return {"left", "right"} end},
    ["utils/phase-recorder"] = {phase_ticks = function() return 0 end, build_spans = function() return {} end},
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
for _, name in ipairs({"utils/game-utils", "utils/table-utils", "utils/util", "validators/verification"}) do
    deps[name] = assert(loadfile(root .. name .. ".lua", "t", env))()
end
local reporting = assert(loadfile(root .. "core/import-reporting.lua", "t", env))()
check(reporting.bank_failure_black_box(job, validation), "failure evidence not banked")
check(bundle.replay_payload == job.platform_data and bundle.diff.items.iron.delta == -1
    and bundle.expected.fluids.water == 5 and bundle.actual.fluids.water == 4, "failure evidence changed")
check(validation.failureBlackBox.file == "failure.json", "failure reference lost")
reporting.publish(job, validation, 9)
check(published.success == false and published.validation == validation and published.cleanup_failed, "failure verdict changed")
check(published.failed_stage == "belts" and published.cleanup_error == "evacuation refused", "recovery evidence lost")
check(published.transfer_id == job.transfer_id and published.operation_id == job.operation_id, "identity lost")
local said = {}
env.game.get_player = function(index) return index == 4 and {print = function(text) said[#said + 1] = text end} or nil end
local function told(verdict, paused)
    said, job.requested_by, job.target_platform.paused = {}, 4, paused
    reporting.publish(job, verdict, 9)
    check(#said == 1 and job.requested_by == nil, "the player who asked got " .. #said .. " answers")
    return said[1]
end
check(told(nil) == "The platform 'test' was imported.", said[1])
check(told({success = true}, true) == "The platform 'test' was imported. It is paused.", said[1])
check(told({success = true, restoreReport = {differences = 2}}, true)
    == "The platform 'test' was imported. It is paused. Differences from the file: 2. The server log lists them.", said[1])
check(told({success = true, restoreReport = {differences = 0, notes = {"Not in the file"}}}, true)
    == "The platform 'test' was imported. It is paused. Not everything could be compared with the file. The server log says what.", said[1])
check(told({success = true, restoreReport = {differences = 0}}, true) == "The platform 'test' was imported. It is paused.", said[1])
check(told({success = false, mismatchDetails = "4 iron plates are missing"}) == "The import of 'test' failed: 4 iron plates are missing", said[1])
check(told(validation) == "The import of 'test' stopped halfway. Anything that was built is kept, hidden and paused. The server log gives the reason.", said[1])
said, env.game.get_player = {}, function() error("the player is gone") end
job.requested_by = 4
reporting.publish(job, nil, 9)
check(#said == 0, "nobody else is told")
publish_error = true
check(not pcall(reporting.publish, job, validation, 9), "publication failure swallowed instead of reaching quarantine")
check(env.storage.async_job_results.job.completion.validation == validation, "publication failure lost retained verdict")
print("PASS import reporting: failure evidence, failed verdicts and retention-before-publication")
