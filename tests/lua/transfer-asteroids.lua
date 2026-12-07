local root = "docker/seed-data/external_plugins/surface_export/module/"
local noop = function() end

local env = setmetatable({storage = {}, game = {tick = 1, forces = {}, print = noop}, log = noop}, {__index = _G})
local modules = {
	["utils/version-compat"] = {},
	["utils/util"] = {},
	["utils/platform-schedule"] = {capture = function() return {} end, apply = function() return true end},
	["utils/platform-identity"] = function(platform) return "uid:" .. platform.index end,
	["import_phases/latch_rearm"] = {pending_on_surface = function() return false end},
	["core/passenger-transit"] = {transfer_released = noop},
	["core/source-belt-cargo"] = {},
	["core/route-alerts"] = {raise = noop},
	["core/gateway"] = {},
	["export_scanners/entity-handlers"] = {},
	["export_scanners/connection-scanner"] = {},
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
local SurfaceLock = load("utils/surface-lock")
local EntityScanner = load("export_scanners/entity-scanner")
env.require = function() error("Require cannot be used outside control.lua parsing") end

for type, exported in pairs({
	["asteroid"] = false, ["explosion"] = false, ["item-entity"] = false, ["character"] = false,
	["spider-leg"] = false, ["segment"] = false,
	["asteroid-collector"] = true, ["transport-belt"] = true, ["ammo-turret"] = true, ["space-platform-hub"] = true,
}) do
	assert(EntityScanner.is_exportable_entity({valid = true, type = type}) == exported,
		string.format("type %s must %sbe exported", type, exported and "" or "not "))
end
assert(not EntityScanner.is_exportable_entity({valid = false, type = "transport-belt"}), "an invalid entity is not exported")
assert(not EntityScanner.is_exportable_entity(nil), "a missing entity is not exported")
print("PASS export rule: asteroids and explosion effects are left out; collectors, belts, turrets and the hub are exported")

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
			if destroys == false then return false end
			if destroys == "raises" then error("cannot destroy") end
			spec.valid = false
			return true
		end
		list[#list + 1] = spec
	end
	local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
		return filter.name and {} or list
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

local function frozen(w)
	return w.specs.machine.disabled_by_script == true and w.specs.collector.disabled_by_script == true
end

local leaving = world()
assert(SurfaceLock.lock_platform(leaving.platform, leaving.force, {kind = "transfer", job_id = "job-1"}))
assert(leaving.specs.small.valid == false and leaving.specs.huge.valid == false, "a transfer lock must remove every asteroid")
assert(leaving.specs.machine.valid and leaving.specs.collector.valid, "a transfer lock must remove nothing but asteroids")
assert(frozen(leaving), "the machines are still frozen under a transfer lock")
local recorded = 0
for _ in pairs(env.storage.locked_platforms[3].frozen_states) do recorded = recorded + 1 end
assert(recorded == 2, "the transfer lock records the two machines and nothing for the removed asteroids")
print("PASS transfer lock: removes the asteroids and freezes the machines")

for _, opts in ipairs({false, {kind = "startup"}, {kind = "export", job_id = "job-2"}}) do
	local staying = world()
	assert(SurfaceLock.lock_platform(staying.platform, staying.force, opts or nil))
	assert(staying.specs.small.valid and staying.specs.huge.valid,
		"a " .. (opts and opts.kind or "manual") .. " lock must leave the asteroids alone")
	assert(frozen(staying), "the machines are frozen under every kind of lock")
end
print("PASS other locks: a manual, startup or export lock leaves the asteroids alone")

for _, destroys in ipairs({false, "raises"}) do
	local stubborn = world(destroys)
	assert(SurfaceLock.lock_platform(stubborn.platform, stubborn.force, {kind = "transfer", job_id = "job-3"}))
	assert(stubborn.specs.small.valid and frozen(stubborn), "an asteroid that cannot be removed does not stop the lock")
end
print("PASS transfer lock: an asteroid whose removal is refused or raises does not block the lock")
