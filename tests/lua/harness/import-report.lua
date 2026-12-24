-- Prints the reports about a finished import, one JSON object for each line, as the real module sends them.
-- tests/tools/import-report.test.mjs compares them with the code that reads them.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local json = assert(loadfile(root .. "core/json.lua"))()
local noop = function() end
local real = {["core/import-reporting"] = true, ["core/import-pipeline"] = true, ["core/job-results"] = true, ["utils/phase-recorder"] = true}
local stub, loaded = setmetatable({}, {__index = function() return noop end}), {}
-- What the pipeline asks before it creates the platform of an upload.
local given = {
	["utils/version-compat"] = {parse = noop, runtime_bucket = noop, migrate = function(data) return data end, check_payload_schema = function() return true end},
	["utils/platform-schedule"] = {validate_transfer_payload = function() return true end},
	["core/import-target"] = {resolve = function() return "nauvis" end},
}
local sent
storage, game, script = {async_jobs = {}, async_job_results = {}}, {tick = 310, forces = {}}, {active_mods = {}}
log = noop
require = function(name)
	if name == "modules/clusterio/api" then return {send_json = function(channel, event)
		assert(channel == "surface_export_import_complete", "unexpected channel " .. channel)
		sent = event
	end} end
	local key = name:match("^modules/surface_export/(.*)$")
	if not real[key] then return given[key] or stub end
	loaded[key] = loaded[key] or assert(loadfile(root .. key .. ".lua"))()
	return loaded[key]
end
local reporting = require("modules/surface_export/core/import-reporting")
local pipeline = require("modules/surface_export/core/import-pipeline")
local phases = require("modules/surface_export/utils/phase-recorder").IMPORT_PHASES

local function finished(name, transfer, validation)
	local id = "import_" .. name
	storage.async_job_results[id] = {}
	local metrics = {entities_created = 12}
	for index, phase in ipairs(phases) do
		if phase.from then metrics[phase.from], metrics[phase.to] = index, index + 4 end
	end
	reporting.publish({job_id = id, operation_id = transfer and "1:job" or "import:upload", transfer_id = transfer and "1:job" or nil,
		source_instance_id = transfer and 1 or nil, platform_name = "ship", force_name = "enemy", total_entities = 12, started_tick = 10,
		metrics = metrics}, validation, 300)
	return sent, storage.async_job_results[id].completion
end
local function print_report(name, report, kept)
	assert(kept == report, name .. ": the report that is kept for a status check differs from the one that is sent")
	print(json.encode({name = name, report = report}))
end
local function refusal(extra)
	local verdict = {success = false, itemCountMatch = false, fluidCountMatch = true, failedStage = "items", mismatchDetails = "4 iron plates are missing"}
	for key, value in pairs(extra or {}) do verdict[key] = value end
	return verdict
end

print_report("good upload", finished("good", false, nil))
print_report("refused upload", finished("refused", false, refusal({cleanup_failed = true, cleanup_error = "the platform is held"})))
print_report("good transfer", finished("moved", true, {success = true, itemCountMatch = true, fluidCountMatch = true}))
print_report("refused transfer", finished("rejected", true, refusal()))

local setup = {job_id = "import_setup", operation_id = "import:upload", platform_name = "ship", force_name = "enemy",
	setup_cleanup = {error = "the schedule was refused", platform_index = 3, surface_index = 8}}
assert(pipeline.process_setup_cleanup(setup), "the setup failure was not reported")
print_report("failed setup", sent, storage.async_job_results.import_setup.completion)

-- The pipeline names a restored copy itself: the name of the upload also becomes the name of the transfer.
local copy = {valid = true, name = "ship", index = 4, surface = {valid = true, index = 9}}
copy.apply_starter_pack = function() copy.valid = false error("the hub was refused", 0) end
game.forces.player = {name = "player", platforms = {}, create_space_platform = function() return copy end}
storage.async_job_id_counter = 0
pipeline.queue({_standaloneImport = true, _restoreSnapshot = true, _operationId = "import:upload", _transferId = "1:job", _sourceInstanceId = 1,
	platform = {}, verification = {item_counts = {}, fluid_counts = {}}}, "ship", "player", "RCON")
print_report("failed setup of a restored copy", sent, storage.async_job_results.import_1.completion)
local names = {transfer_id = sent.transfer_id, operation_id = sent.operation_id, source_instance_id = sent.source_instance_id}
reporting.publish({job_id = "import_1", transfer_id = names.transfer_id, operation_id = names.operation_id, source_instance_id = names.source_instance_id,
	platform_name = "ship", force_name = "enemy", total_entities = 12, started_tick = 10, metrics = {entities_created = 12}},
	{success = true, itemCountMatch = true, fluidCountMatch = true}, 300)
print_report("good restored copy", sent, storage.async_job_results.import_1.completion)
