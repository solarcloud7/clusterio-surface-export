local root = "docker/seed-data/external_plugins/surface_export/module/"
local noop = function() end

local env = setmetatable({storage = {}, game = {tick = 1, forces = {}, print = noop}, log = noop}, {__index = _G})
local modules = {
	["utils/version-compat"] = {},
	["utils/util"] = {},
	["utils/ship-wait"] = {read = noop, restore = noop},
	["utils/platform-schedule"] = {capture = function() return {} end, apply = function() return true end},
	["utils/platform-identity"] = function(platform) return "uid:" .. platform.index end,
	["import_phases/circuit_memory"] = {pending_on_surface = function() return false end},
	["core/passenger-transit"] = {transfer_released = noop},
	["core/source-belt-cargo"] = {},
	["core/route-alerts"] = {raise = noop},
	["core/gateway"] = {},
	["export_scanners/entity-handlers"] = {},
	["export_scanners/connection-scanner"] = {},
	["export_scanners/inventory-scanner"] = {},
}
env.require = function(name)
	local short = name:match("^modules/surface_export/(.*)$")
	return assert(short and modules[short], "unexpected module " .. name)
end
local function load(short)
	modules[short] = assert(loadfile(root .. short .. ".lua", "t", env))()
	return modules[short]
end
load("utils/game-utils")
load("utils/surface-lock-freeze")
load("utils/surface-lock-quarantine")
local SurfaceLock = load("utils/surface-lock")
local EntityScanner = load("export_scanners/entity-scanner")
env.require = function() error("Require cannot be used outside control.lua parsing") end

for type, exported in pairs({
	["asteroid"] = false, ["explosion"] = false, ["item-entity"] = false, ["character"] = false,
	["spider-leg"] = false, ["segment"] = false,
	["unit"] = false, ["unit-spawner"] = false, ["spider-unit"] = false, ["segmented-unit"] = false, ["turret"] = false,
	["asteroid-collector"] = true, ["ammo-turret"] = true, ["spider-vehicle"] = true, ["combat-robot"] = true, ["fish"] = true,
}) do
	assert(EntityScanner.is_exportable_entity({valid = true, type = type, prototype = {}}) == exported,
		string.format("type %s must %sbe exported", type, exported and "" or "not "))
end
for _, type in ipairs({"turret", "unit", "unit-spawner", "spider-unit", "segmented-unit"}) do
	assert(EntityScanner.is_exportable_entity({valid = true, type = type, prototype = {items_to_place_this = {{name = "mod-item", count = 1}}}}),
		"a " .. type .. " that players build must be exported")
end
print("PASS export rule: asteroids, explosion effects and creatures are left out; collectors and robots are exported")

local function world(destroys)
	local specs = {
		machine = {unit_number = 1, type = "assembling-machine", name = "assembling-machine-3", is_updatable = true,
			disabled_by_script = false},
		collector = {unit_number = 2, type = "asteroid-collector", name = "asteroid-collector", is_updatable = true,
			disabled_by_script = false},
		small = {type = "asteroid", name = "small-metallic-asteroid", is_updatable = true, disabled_by_script = false},
		huge = {type = "asteroid", name = "huge-oxide-asteroid", is_updatable = true, disabled_by_script = false},
	}
	local list = {}
	for _, spec in pairs(specs) do
		spec.valid = true
		spec.destroy = function()
			assert(spec.type == "asteroid", "only asteroids may be destroyed, not " .. spec.name)
			if destroys then error("cannot destroy") end
			spec.valid = false
			return true
		end
		list[#list + 1] = spec
	end
	local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
		local matches = {}
		for _, spec in ipairs(list) do
			if spec.valid and (not filter.type or filter.type == spec.type) and (not filter.name or filter.name == spec.name) then
				matches[#matches + 1] = spec
			end
		end
		return matches
	end}
	local hidden = false
	local force = {valid = true, name = "player", get_surface_hidden = function() return hidden end,
		set_surface_hidden = function(_, value) hidden = value end}
	local platform = {valid = true, name = "fixture", index = 3, surface = surface, hidden = false, paused = false, force = force}
	force.platforms = {[3] = platform}
	env.game.forces = {player = force}
	env.storage.locked_platforms = nil
	return {specs = specs, platform = platform, force = force}
end

local leaving = world()
assert(SurfaceLock.lock_platform(leaving.platform, leaving.force, {kind = "transfer", job_id = "job-1"}))
assert(leaving.specs.small.valid == false and leaving.specs.huge.valid == false, "a transfer lock must remove every asteroid")
assert(leaving.specs.machine.valid and leaving.specs.collector.valid
	and leaving.specs.machine.disabled_by_script == true and leaving.specs.collector.disabled_by_script == true,
	"a transfer lock must remove nothing but asteroids, and still freeze the machines")
print("PASS transfer lock: removes the asteroids and freezes the machines")

local staying = world()
assert(SurfaceLock.lock_platform(staying.platform, staying.force, {kind = "export", job_id = "job-2"}))
assert(staying.specs.small.valid and staying.specs.huge.valid, "an export lock must leave the asteroids alone")
print("PASS other locks: an export lock leaves the asteroids alone")

local stubborn = world("raises")
assert(SurfaceLock.lock_platform(stubborn.platform, stubborn.force, {kind = "transfer", job_id = "job-3"}))
assert(stubborn.specs.small.valid, "an asteroid whose removal raises does not stop the lock")
print("PASS transfer lock: an asteroid whose removal raises does not block the lock")
