-- The real export queue steps, scanner and final check over a fake ship on which heat flows in every tick, as it
-- does in the game on a locked, paused and hidden one.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function size(t) local n = 0; for _ in pairs(t or {}) do n = n + 1 end; return n end
local REACTOR, PIPE = 10, 1

local logs = {}
local function heated(name, kind, id, x, degrees)
	return {valid = true, name = name, type = kind, unit_number = id, position = {x = x, y = 0.5}, direction = 0,
		force = {name = "player"}, quality = {name = "normal"}, prototype = {name = name}, temperature = degrees,
		get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = function() return 0 end}
end
local function line()
	local list = {heated("nuclear-reactor", "reactor", 1, 0.5, 900)}
	for i = 1, 20 do list[#list + 1] = heated("heat-pipe", "heat-pipe", i + 1, i + 3.5, 15 + i / 7) end
	return list
end
local function capacity(name) return name == "nuclear-reactor" and REACTOR or PIPE end
local function flow(list)
	for i = 1, #list - 1 do
		local a, b = list[i], list[i + 1]
		local joules = (a.temperature - b.temperature) * 0.2
		a.temperature, b.temperature = a.temperature - joules / capacity(a.name), b.temperature + joules / capacity(b.name)
	end
end
local function total(rows, degrees)
	local sum = 0
	for _, row in ipairs(rows) do sum = sum + capacity(row.name) * degrees(row) end
	return sum
end
local function saved(record) return tonumber(record.specific_data.temperature) end

local env = setmetatable({log = function(message) logs[#logs + 1] = message end, table_size = size,
	defines = {inventory = {}}, storage = {}, game = {tick = 100, forces = {player = {name = "player", platforms = {[3] = {}}}}}}, {__index = _G})
local stub = setmetatable({}, {__index = function() return noop end})
local modules = {
	["export_scanners/connection-scanner"] = setmetatable({extract_circuit_connections = function() return {} end,
		extract_logistic_sections = function() return {} end, extract_entity_filters = function() return {} end}, {__index = stub}),
	["export_scanners/inventory-scanner"] = {extract_all_inventories = function() return {} end, extract_fluidboxes = noop},
	["export_scanners/fluid-registry"] = {new = function() return {segments = {}} end, list = function() return {} end},
	["import_phases/circuit_memory"] = {remembers = noop, takes_recipe = noop},
	["utils/util"] = {get_entity_category = function(entity) return entity.type end, make_fluid_temp_key = noop},
	["utils/version-compat"] = {},
	["utils/ghost-settings"] = {},
	["utils/operation-timing"] = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = stub}),
	["validators/cargo-counter"] = {count_entity_items = function() return {} end, count_entity_fluids = function() return {} end},
	["validators/verification"] = {count_all_items = function() return {} end, count_fluid_segments = function() return {} end, fluids_by_name = function() return {} end},
	["validators/ship-settings"] = {read = function() return {} end, pack = function(settings) return settings end},
	["validators/logistic-requests"] = {read = function() return {} end},
	["core/source-belt-cargo"] = {owning_lock = noop},
	["utils/surface-lock"] = {get_lock_data = function() return {} end},
}
local real = {["core/export-pipeline"] = true, ["core/export-completion"] = true, ["core/entity-flags"] = true, ["export_scanners/entity-handlers"] = true, ["export_scanners/entity-handlers-world"] = true, ["export_scanners/entity-scanner"] = true,
	["export_scanners/source-cargo-integrity"] = true, ["validators/entity-flags"] = true, ["utils/game-utils"] = true, ["utils/machine-text"] = true}
env.require = function(path)
	local name = path:gsub("^modules/surface_export/", "")
	if real[name] and not modules[name] then modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
	return modules[name] or stub
end
local function use(name) return env.require("modules/surface_export/" .. name) end
local Pipeline, Flags = use("core/export-pipeline"), use("validators/entity-flags")

-- One machine for each tick, so that the last is read long after the first.
local function export(list, destination, change)
	local job = {job_id = "job", type = "export", platform_index = 3, platform_name = "Ship", force_name = "player", destination_instance_id = destination,
		surface = {find_entities_filtered = function() return {} end}, entities = list, total_entities = #list, current_index = 0, listed_tick = 1, belt_entities = {},
		fluid_registry = {segments = {}}, export_data = {entities = {}}}
	job.census = use("export_scanners/source-cargo-integrity").new(job.fluid_registry)
	repeat
		local done = Pipeline.process_batch(job, function() return 1 end, noop)
		flow(list)
		env.game.tick = env.game.tick + 1
	until done
	if change then change(job) end
	local live = not change and total(list, function(entity) return entity.temperature end)
	Pipeline.abort_transfer_on_census_mismatch = function(refused) refused.refused = refused.census_verdict.flagError end
	Pipeline.complete(job, 50)
	return job, live
end

for _, destination in ipairs({2, false}) do
	local list = line()
	local start = total(list, function(entity) return entity.temperature end)
	local job, live = export(list, destination or nil)
	assert(math.abs(live - start) < 1e-6, "the fake ship itself lost heat")
	local sum = total(job.export_data.entities, saved)
	assert(math.abs(sum - live) < 1e-6, string.format("%s of a ship that was read over many ticks holds %.3f instead of %.3f",
		destination and "a transfer" or "a download", sum, live))
	for i, record in ipairs(job.export_data.entities) do
		assert(type(record.specific_data.temperature) == "string", "JSON would round the temperature")
		assert(saved(record) == list[i].temperature, record.name .. " was not saved as it was in one moment")
	end
end
print("PASS the heat of a ship that is read over many ticks is saved as it was in one tick")

do
	local list = line()
	local job = export(list, 2, function()
		for key in pairs(list[5]) do list[5][key] = nil end
		setmetatable(list[5], {__index = function(_, key) if key == "valid" then return false end error("LuaEntity API call when LuaEntity was invalid.") end})
		list[5].name, list[5].unit_number = "heat-pipe", 5
	end)
	assert(job.refused and job.refused:find("The temperature of heat-pipe at (7.5, 0.5) could not be read", 1, true),
		"a pipe that vanished while the ship was read was sent with an old reading: " .. tostring(job.refused))
end
print("PASS a machine whose heat could not be read with the others stops the transfer")

-- In the game a ghost of a reactor or pipe reads 15 degrees, though it holds no heat.
do
	local function with_ghost()
		local list = line()
		list[22] = heated("entity-ghost", "entity-ghost", 22, 30.5, 15)
		list[22].ghost_name, list[22].ghost_type, list[22].insert_plan, list[22].item_requests = "heat-pipe", "heat-pipe", {}, {}
		return list
	end
	local list = with_ghost()
	local job = export(list, 2, function() list[22].valid = false end)
	assert(not job.refused, "the ghost of a heat pipe stopped a healthy ship: " .. tostring(job.refused))
	assert(job.export_data.entities[22].specific_data.temperature == nil)
	job = export(with_ghost(), 2)
	local map = {}
	for i, entity in ipairs(with_ghost()) do map[i] = entity entity.temperature = saved(job.export_data.entities[i]) or 15 end
	local detail = Flags.check_destination(job.export_data.entities, map, job.export_data.verification.entity_flags)
	assert(not detail, "the ghost of a heat pipe refused a healthy ship: " .. tostring(detail))
end
print("PASS the ghost of a heat pipe counts as cold")

-- The copy. Written numbers come back up to one last digit off, as measured in the game.
local function copy(job, change)
	local map = {}
	for _, record in ipairs(job.export_data.entities) do
		map[record.entity_id] = heated(record.name, record.type, record.entity_id + 100, record.position.x, saved(record))
	end
	if change then change(map, job) end
	return Flags.check_destination(job.export_data.entities, map, job.export_data.verification.entity_flags)
end
do
	local list = line()
	list[21].temperature = 900.123456789
	local job = export(list, 2)
	local detail = copy(job)
	assert(not detail, detail)
	local lowest, highest = math.huge, 0
	for _, entity in ipairs(list) do lowest, highest = math.min(lowest, entity.temperature), math.max(highest, entity.temperature) end
	assert(lowest < 256 and highest > 512, "the ship does not cover the sizes at which the last digit differs")
	local function digit(degrees) local _, exponent = math.frexp(degrees) return math.ldexp(1, exponent - 53) end
	for _, direction in ipairs({1, -1}) do
		detail = copy(job, function(map) for _, entity in pairs(map) do entity.temperature = entity.temperature + direction * digit(entity.temperature) end end)
		assert(not detail, "a healthy ship was refused because the game changed the last digit: " .. tostring(detail))
		detail = copy(job, function(map) map[1].temperature = map[1].temperature + direction * 2 * digit(map[1].temperature) end)
		assert(detail and detail:find("nuclear-reactor at (0.5, 0.5) differs in its temperature", 1, true), "more than the last digit was approved")
	end
	local unknown
	detail, unknown = copy(job, function(map) map[2].temperature = 612.34375 end)
	assert(detail:find("^heat%-pipe at %(4%.5, 0%.5%) differs in its temperature: original %d+%.%d+, copy 612%.34375$") and not unknown, detail)
	detail, unknown = copy(job, function(map) map[2].temperature = nil end)
	assert(detail and unknown, "a temperature that could not be read was approved")
	detail, unknown = copy(job, function() job.export_data.verification.entity_flags.entity_2.temperature = nil end)
	assert(detail:find("The temperature of heat-pipe at (4.5, 0.5) is missing from the original's readings", 1, true) and unknown, detail)
end
print("PASS the heat of the copy equals the original's up to the last digit, or the transfer is refused")

-- The arrival is held until the original is gone, and its heat flows on meanwhile.
do
	for name in pairs({["core/destination-hold"] = true, ["utils/transfer-receipts"] = true}) do real[name] = true end
	modules["utils/surface-lock"].complete_cargo_pods = function() return 0, 0, 0 end
	modules["utils/platform-identity"] = function() return "uid" end
	local list = line()
	for _, entity in ipairs(list) do entity.active, entity.is_updatable, entity.disabled_by_script = false, false, false end
	local force = {valid = true, name = "player", platforms = {}, get_surface_hidden = function() return false end, set_surface_hidden = noop}
	local platform = {valid = true, name = "Ship", index = 3, hidden = false, paused = false, force = force}
	platform.surface = {valid = true, index = 8, platform = platform,
		find_entities_filtered = function(filter) return (filter.name or filter.type) and {} or list end}
	force.platforms[3], env.game.forces.player, env.game.print = platform, force, noop
	local Hold = use("core/destination-hold")
	local held, hold = Hold.stage("transfer", platform, force, true)
	assert(held, tostring(hold))
	hold.temperatures = {}
	for i, entity in ipairs(list) do hold.temperatures[i] = {entity = entity, temperature = entity.temperature} end
	for _ = 1, 50 do flow(list) end
	assert(list[1].temperature < 800, "the fake heat did not flow")
	list[21].valid = false
	assert(Hold.go_live("transfer"))
	for i = 1, 20 do assert(list[i].temperature == hold.temperatures[i].temperature, list[i].name .. " went live with the heat it had after the wait") end
end
print("PASS an arrival goes live with the heat the original had")
