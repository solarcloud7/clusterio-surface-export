-- Everything must stand on the copy exactly where it stood on the original.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local logs, machines = {}, {}
function log(message) logs[#logs + 1] = message end
storage, defines = {}, {direction = {north = 0}, inventory = {chest = 1}, wire_connector_id = {}, wire_origin = {}}
local cache = {["utils/ghost-settings"] = {}, ["import_phases/connection_restoration"] = {}, ["core/entity-flags"] = {}, ["utils/game-utils"] = {},
	["utils/util"] = {QUALITY_NORMAL = "normal", make_quality_key = function(name) return name end},
	["export_scanners/inventory-scanner"] = {has_state = function() return false end}}
local env = setmetatable({}, {__index = _G})
env.require = function(path)
	local name = path:gsub("^modules/surface_export/", "")
	if not cache[name] then cache[name] = (loadfile(root .. name .. ".lua", "t", env) or function() return {} end)() or {} end
	return cache[name]
end
local Deserializer = env.require("modules/surface_export/core/deserializer")
Deserializer.create_entity = function(_, record) return machines[record.entity_id] end
Deserializer.restore_entity_state = function() end
local EntityCreation = env.require("modules/surface_export/import_phases/entity_creation")
local RestoreReport = env.require("modules/surface_export/validators/restore-report")

-- Floor with things on it. The game puts no new item exactly where another one lies, but it can be moved there.
local function floor(moves)
	local surface = {lying = {}}
	function surface.create_entity(wanted)
		local at = {x = math.floor(wanted.position.x * 256) / 256, y = math.floor(wanted.position.y * 256) / 256}
		for _, other in ipairs(surface.lying) do if other.position.x == at.x and other.position.y == at.y then return nil end end
		local item = {valid = true, name = "item-on-ground", position = at, stack = {valid_for_read = true, name = wanted.stack.name, count = wanted.stack.count}}
		function item.teleport(to) if moves then item.position = {x = to.x, y = to.y} end return moves end
		surface.lying[#surface.lying + 1] = item
		return item
	end
	function surface.find_non_colliding_position(_, at) return {x = at.x + 0.25, y = at.y} end
	return surface
end
local function import(records, surface)
	logs = {}
	local job = {job_id = "test", current_index = 0, total_entities = #records, entities_to_create = records, entity_map = {}, target_surface = surface}
	assert(EntityCreation.process_batch(job, function() return 100 end, function() return false end))
	local result = {success = true}
	return EntityCreation.apply_place_verdict(job, true, result), result, job
end
local function car(id, x, y, dx, dy)
	machines[id] = {valid = true, active = false, name = "car", type = "car", position = {x = x + (dx or 0) / 256, y = y + (dy or 0) / 256}, direction = 0}
	return {entity_id = id, name = "car", type = "car", position = {x = x, y = y}, direction = 0}
end
local function wood(x, y) return {type = "item-on-ground", name = "wood", count = 1, position = {x = x, y = y}} end

for step = 0, 255 do
	local x, y = 5 + step / 256, -6 - step / 256
	assert(import({car(1, x, y), wood(x, y)}, floor(true)), "a healthy ship was refused at step " .. step)
	-- Files of 0.13.0-beta.8 and older hold two decimals, and the game cuts them to steps of 1/256.
	local saved = {x = math.floor(x * 100 + 0.5) / 100, y = math.floor(y * 100 + 0.5) / 100}
	local old = car(1, math.floor(saved.x * 256) / 256, math.floor(saved.y * 256) / 256)
	old.position = saved
	assert(import({old, wood(saved.x, saved.y)}, floor(true)), "an old file was refused at step " .. step)
end
local wagon = car(1, 5.5, 7.25, 14, -14)
wagon.type, machines[1].type = "cargo-wagon", "cargo-wagon"
assert(import({wagon}, floor(true)), "a train that the game set on its rail was refused")
machines[1].position.x = 7.5
assert(not import({wagon}, floor(true)), "a wagon on another rail was accepted")
print("PASS what stands where it stood is accepted, also from an old file")

for _, off in ipairs({{1, 0}, {0, -1}, {512, 0}}) do
	local fine, result, job = import({car(1, 0.5, 0.5), car(2, 5.25, 7.5, off[1], off[2]), car(3, 9.5, 9.5, 1, 1)}, floor(true))
	assert(not fine and result.success == false and result.failedStage == "entities")
	local text = string.format("car at (5.2, 7.5) stands at %.8g, %.8g on the copy instead of 5.25, 7.5, and 1 more", 5.25 + off[1] / 256, 7.5 + off[2] / 256)
	assert(result.mismatchDetails == text or result.mismatchDetails == text:gsub("5%.2,", "5.3,"), result.mismatchDetails)
	job.platform_data, job.metrics, job.target_platform = {platform = {}}, {}, {}
	local lines = table.concat(RestoreReport.read(job).lines, "\n")
	assert(lines:find("instead of 5.25, 7.5", 1, true) and lines:find("instead of 9.5, 9.5", 1, true), lines)
end
local fine, result = nil, {failedStage = "items", mismatchDetails = "Item mismatches: y"}
fine = EntityCreation.apply_place_verdict({misplaced = {"x"}}, false, result)
assert(fine == false and result.failedStage == "items" and result.mismatchDetails == "Item mismatches: y; x", "an earlier failure lost its stage")
print("PASS a machine that stands 1/256 of a tile off stops the transfer, and an import lists it")

local surface = floor(true)
fine, result = import({wood(3.125, 4.5), wood(3.125, 4.5)}, surface)
assert(fine and #surface.lying == 2, tostring(result.mismatchDetails))
for _, item in ipairs(surface.lying) do assert(item.position.x == 3.125 and item.position.y == 4.5, "an item lies at " .. item.position.x) end
assert(table.concat(logs, "\n"):find("wood", 1, true), "nothing in the log says that an item had no room at first")
fine, result = import({wood(3.125, 4.5), wood(3.125, 4.5)}, floor(false))
assert(not fine and result.mismatchDetails:find("wood at", 1, true) and result.mismatchDetails:find("stands at 3.375, 4.5 on the copy instead of 3.125, 4.5", 1, true), tostring(result.mismatchDetails))
print("PASS an item without room goes to its exact place, or the transfer stops")

-- Files of 0.13.0-beta.8 and older can hold creatures. They stay out, whatever the file says about them.
local built = {items_to_place_this = {{name = "mod-item", count = 1}}}
prototypes = {entity = {["small-worm-turret"] = {}, ["small-demolisher"] = {}, ["unit-spawner"] = {}, ["spider-unit"] = {}, ["unit"] = {}, ["mod-turret"] = built, ["mod-unit"] = built}}
local function record(id, kind, name) return {entity_id = id, name = name or kind, type = kind, position = {x = id, y = 0.5}, specific_data = {}} end
local stored = {record(1, "entity-ghost"), record(2, "segmented-unit", "small-demolisher"), record(3, "car"), record(4, "turret", "small-worm-turret"),
	record(5, "turret", "mod-turret"), record(6, "unit-spawner"), record(7, "spider-unit"), record(8, "unit"), record(9, "turret", "turret-of-a-removed-mod"),
	record(10, "unit", "mod-unit"), record(11, "unit", "unit-of-a-removed-mod")}
logs = {}
local placed = {}
for _, found in ipairs(EntityCreation.placement_order(stored)) do placed[#placed + 1] = found.entity_id end
assert(table.concat(placed, " ") == "3 5 9 10 11 1", "placed: " .. table.concat(placed, " "))
assert(table.concat(logs, "\n"):find("5 creatures", 1, true) and logs[1]:find("small-demolisher", 1, true), "the log does not say what stayed out")
local job = {metrics = {}, target_platform = {}, entity_map = {}, entities_to_create = {}, platform_data = {platform = {}, entities = {stored[2]},
	verification = {entity_flags = {entity_2 = {damage = {health = "5"}}}}}}
assert(RestoreReport.read(job).differences == 0, "an import reports a creature as missing")
print("PASS creatures in an old file are not placed and not reported as lost")
