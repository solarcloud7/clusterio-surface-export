local root = "docker/seed-data/external_plugins/surface_export/module/"
local noop = function() end

local function entity(spec)
	spec.valid = true
	local script = spec.script == true
	return setmetatable({}, {
		__index = function(_, key)
			if key == "active" then return spec.updatable and not script and not spec.circuit end
			if key == "is_updatable" then return spec.updatable end
			if key == "disabled_by_script" then return script end
			if key == "disabled_by_control_behavior" then return spec.circuit == true end
			return spec[key]
		end,
		__newindex = function(_, key, value)
			assert(key == "disabled_by_script", "unexpected write to " .. tostring(key))
			if spec.updatable then script = value end
		end,
	})
end

local env = setmetatable({storage = {}, game = {tick = 1, forces = {}, print = noop}, log = noop}, {__index = _G})
local modules = {
	["utils/version-compat"] = {},
	["utils/ship-wait"] = {read = noop, restore = noop},
	["utils/platform-schedule"] = {capture = function() return {} end, apply = function() return true end},
	["utils/platform-identity"] = function(platform) return "uid:" .. platform.index end,
	["import_phases/circuit_memory"] = {pending_on_surface = function() return false end},
	["core/passenger-transit"] = {transfer_released = noop},
	["core/source-belt-cargo"] = {},
	["core/route-alerts"] = {raise = noop},
	["core/gateway"] = {},
	["core/deserializer"] = {},
}
env.require = function(name)
	if name == "modules/clusterio/api" then return {} end
	local short = name:match("^modules/surface_export/(.*)$")
	return assert(short and modules[short], "unexpected module " .. name)
end
local function load(short)
	modules[short] = assert(loadfile(root .. short .. ".lua", "t", env))()
	return modules[short]
end
load("utils/game-utils")
load("utils/machine-text")
load("core/arrival-warnings")
load("utils/surface-lock-freeze")
load("utils/surface-lock-quarantine")
local SurfaceLock = load("utils/surface-lock")
load("utils/transfer-receipts")
load("utils/platform-lineage")
local DestinationHold = load("core/destination-hold")
load("import_phases/furnace_progress")
local Restoration = load("import_phases/active_state_restoration")
env.require = function() error("Require cannot be used outside control.lua parsing") end

local BUILT = {running = false, stopped = true, circuit = false, turret = false, turret_stopped = true, turret_circuit = false}

local function world(arriving)
	local specs = {
		running = {unit_number = 1, type = "assembling-machine", updatable = true},
		stopped = {unit_number = 2, type = "assembling-machine", updatable = true, script = true},
		circuit = {unit_number = 3, type = "assembling-machine", updatable = true, circuit = true},
		bay = {unit_number = 4, type = "cargo-bay", updatable = false},
		belt = {unit_number = 5, type = "transport-belt", updatable = false},
		turret = {unit_number = 6, type = "ammo-turret", updatable = true},
		turret_stopped = {unit_number = 7, type = "ammo-turret", updatable = true, script = true},
		turret_circuit = {unit_number = 8, type = "ammo-turret", updatable = true, circuit = true},
	}
	local entities, list = {}, {}
	for name, spec in pairs(specs) do
		spec.name = name
		if arriving then spec.script = spec.updatable end
		entities[name] = entity(spec)
		list[#list + 1] = entities[name]
	end
	local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
		return (filter.name or filter.type == "cargo-pod") and {} or list
	end}
	local hidden = false
	local force = {valid = true, name = "player", get_surface_hidden = function() return hidden end,
		set_surface_hidden = function(_, value) hidden = value end}
	local platform = {valid = true, name = "fixture", index = 3, surface = surface, hidden = false, paused = false, force = force}
	force.platforms = {[3] = platform}
	env.game.forces = {player = force}
	env.storage.locked_platforms = nil
	return {specs = specs, entities = entities, list = list, platform = platform, force = force}
end

local function assert_as_built(w, when)
	for name, script in pairs(BUILT) do
		assert(w.entities[name].disabled_by_script == script,
			string.format("%s: %s must read disabled_by_script == %s", when, name, tostring(script)))
	end
end

for _, kind in ipairs({"manual", "startup"}) do
	local w = world()
	assert(SurfaceLock.lock_platform(w.platform, w.force, kind == "startup" and {kind = "startup"} or nil))
	local lock = env.storage.locked_platforms[3]
	local states = lock.frozen_states
	assert(states[1] == true and w.entities.running.disabled_by_script == true, "a running machine is recorded enabled and frozen")
	assert(states[2] == false and w.entities.stopped.disabled_by_script == true, "a script-disabled machine is recorded disabled")
	assert(states[3] == true, "a machine stopped only by its circuit condition must be recorded enabled")
	assert(w.entities.circuit.disabled_by_script == true, "a machine stopped only by its circuit condition must be frozen while locked")
	assert(states[4] == false and states[5] == false, "entities that cannot be stopped keep their false record")
	assert(states[6] == nil and w.entities.turret.disabled_by_script == false, "an enabled turret is neither recorded nor frozen")
	assert(states[7] == false, "a script-disabled turret is recorded disabled")
	assert(states[8] == nil, "a turret stopped only by its circuit condition must not be recorded disabled")
	w.specs.circuit.circuit = false
	assert(w.entities.circuit.active == false, "a locked machine must not start when its circuit condition turns true")
	w.specs.circuit.circuit = true
	assert(SurfaceLock.unlock_platform(3, nil, kind == "startup"))
	assert_as_built(w, kind .. " lock then unlock")
end
print("PASS source lock: records the script state, freezes every machine that can run, and unlock returns each entity as built")

for _, turns_true in ipairs({false, true}) do
	local w = world()
	local id = "hold-" .. tostring(turns_true)
	local staged, hold = DestinationHold.stage(id, w.platform, w.force, true)
	assert(staged, tostring(hold))
	local states = hold.active_states
	assert(states["1"] == true and states["2"] == false, "running and script-disabled machines are recorded as such")
	assert(states["3"] == true, "a held machine stopped only by its circuit condition must be recorded enabled")
	assert(states["4"] == false, "a cargo bay keeps its false record")
	assert(states["5"] == nil and states["6"] == nil and states["8"] == nil, "the hold records activatable types only")
	assert(w.entities.circuit.disabled_by_script == true, "a held machine stopped only by its circuit condition must be deactivated")
	if turns_true then
		w.specs.circuit.circuit = false
		assert(w.entities.circuit.active == false, "a held machine must not start when its circuit condition turns true")
	end
	assert(DestinationHold.go_live(id))
	assert_as_built(w, "hold then go-live" .. (turns_true and " after the circuit condition turned true" or ""))
end
print("PASS destination hold: records the script state, deactivates every machine that can run, and go-live returns each entity as built")

local source = world()
assert(SurfaceLock.lock_platform(source.platform, source.force))
local payload = {}
for id, state in pairs(env.storage.locked_platforms[3].frozen_states) do payload[tostring(id)] = state end
local arrival = world(true)
local entities_to_create, entity_map = {}, {}
for name, spec in pairs(arrival.specs) do
	entities_to_create[#entities_to_create + 1] = {entity_id = spec.unit_number, type = spec.type}
	entity_map[spec.unit_number] = arrival.entities[name]
end
Restoration.restore(entities_to_create, entity_map, payload)
assert_as_built(arrival, "captured states applied to an arrival whose entities all start script-disabled")
print("PASS transfer: the states the source lock records restore each arriving entity as built")

-- A running speed beacon lets the machine hold 46,000 J. Without beacons it holds 8,889 J, and beside only
-- an efficiency beacon 1,778 J. Heat above the limit is gone for good the moment a beacon starts or stops.
local function heated(efficiency)
	local heat, burner = 46000, {}
	local beacon = entity({unit_number = 1, type = "beacon", name = "beacon", updatable = true})
	local saver = efficiency and entity({unit_number = 3, type = "beacon", name = "beacon", updatable = true})
	local function limit()
		if not beacon.disabled_by_script then return 46000 end
		return saver and not saver.disabled_by_script and 1778 or 8889
	end
	local machine = entity({unit_number = 2, type = "assembling-machine", name = "biochamber", updatable = true, burner = burner, position = {x = 4.5, y = 2.5}})
	for _, one in ipairs({beacon, saver}) do
		local set = getmetatable(one).__newindex
		getmetatable(one).__newindex = function(self, key, value)
			set(self, key, value)
			heat = math.min(heat, limit())
		end
	end
	setmetatable(burner, {__index = function(_, key) return key == "heat" and heat or nil end,
		__newindex = function(_, _, value) heat = math.min(value, limit()) end})
	local w = world()
	w.platform.surface.find_entities_filtered = function(filter)
		return (filter.name or filter.type == "cargo-pod") and {} or {beacon, machine, saver}
	end
	w.platform.surface.platform = w.platform
	return w, machine, beacon
end
do
	local w, machine, beacon = heated()
	assert(SurfaceLock.lock_platform(w.platform, w.force))
	local recorded = env.storage.locked_platforms[3].burner_heat[2]
	assert(recorded.before == 46000 and recorded.locked == 8889, "the lock must record the heat from before and after it stopped the beacon")
	assert(beacon.disabled_by_script and machine.disabled_by_script and machine.burner.heat == 8889)
	assert(SurfaceLock.unlock_platform(3))
	assert(not beacon.disabled_by_script and machine.burner.heat == 46000, "a refused transfer must give the original its heat back")
	w, machine, beacon = heated(true)
	assert(SurfaceLock.lock_platform(w.platform, w.force))
	recorded = env.storage.locked_platforms[3].burner_heat[2]
	assert(recorded.before == 46000 and recorded.locked == 1778 and machine.burner.heat == 1778,
		"stopping the speed beacon first leaves only the efficiency beacon acting")
	assert(SurfaceLock.unlock_platform(3))
	assert(not beacon.disabled_by_script and machine.burner.heat == 46000)
	w, machine, beacon = heated()
	assert(DestinationHold.stage("heat", w.platform, w.force, true))
	DestinationHold.get("heat").burner_heat = {{entity = machine, heat = 46000}}
	assert(beacon.disabled_by_script and machine.burner.heat == 8889)
	assert(DestinationHold.go_live("heat"))
	assert(not beacon.disabled_by_script and machine.burner.heat == 46000, "the arrival must be released with the original's heat")
end
do
	local w, machine = heated(true)
	assert(SurfaceLock.lock_platform(w.platform, w.force))
	env.storage.locked_platforms[3].frozen_states[1] = false
	local lines = {}
	env.log = function(message) lines[#lines + 1] = message end
	assert(SurfaceLock.unlock_platform(3) and machine.burner.heat == 1778)
	env.log = noop
	assert(table.concat(lines, "\n"):find("biochamber at (4.5, 2.5)", 1, true),
		"the log does not name the machine that lost heat: " .. table.concat(lines, "\n"))
end
print("PASS heat above a machine's own limit survives the lock and the hold stopping its beacons")

-- The original is gone by then, so the arrival goes live and its answer says what is lost.
do
	local w, machine, beacon = heated(true)
	beacon.disabled_by_script = true
	assert(DestinationHold.stage("lost", w.platform, w.force, true))
	local hold = DestinationHold.get("lost")
	local function battery(id, energy)
		return setmetatable({}, {__index = {valid = true, name = "accumulator", type = "accumulator", unit_number = id, position = {x = id, y = 2.5}, energy = energy},
			__newindex = function() if energy == "broken" then error("engine words") end end})
	end
	hold.burner_heat = {{entity = machine, heat = 46000}}
	hold.stored_energy = {{entity = battery(7, "broken"), energy = 5}, {entity = battery(8, 4), energy = 5}, {entity = battery(9, 5), energy = 5}}
	hold.temperatures = {{entity = setmetatable({}, {__index = {valid = true, name = "heat-pipe", type = "heat-pipe", position = {x = 1.5, y = -3}, temperature = 15},
		__newindex = noop}), temperature = 900}}
	hold.hub_deliveries = true
	local find = w.platform.surface.find_entities_filtered
	w.platform.surface.find_entities_filtered = function(filter)
		if filter.name ~= "space-platform-hub" then return find(filter) end
		return {{valid = true, name = filter.name, get_logistic_point = function() error("engine words") end}}
	end
	local released, answer = DestinationHold.go_live("lost")
	assert(released and not w.platform.hidden, "a loss stopped the release of the only ship")
	local found = {}
	for _, warning in ipairs(answer.warnings) do
		assert(not found[warning.code] and not warning.text:find("engine words", 1, true), warning.text)
		found[warning.code] = warning.count .. " " .. warning.text
	end
	for code, start in pairs({
		stored_charge = "2 The stored charge of accumulator at (7.0, 2.5) and 1 more machine could not be put back. ",
		burner_heat = "1 Some heat of biochamber at (4.5, 2.5) could not be put back. ",
		heat = "1 The heat of heat-pipe at (1.5, -3.0) could not be put back. ",
		hub_deliveries = "1 The deliveries of the ship's hub could not be switched on again, ",
	}) do
		assert(found[code] and found[code]:find(start, 1, true) == 1, code .. ": " .. tostring(found[code]))
		found[code] = nil
	end
	assert(not next(found), "a warning nobody expected")
	local again, receipt = DestinationHold.go_live("lost")
	assert(again and receipt.warnings == answer.warnings, "a repeated release forgot what is lost")
	w = heated()
	assert(DestinationHold.stage("healthy", w.platform, w.force, true))
	released, answer = DestinationHold.go_live("healthy")
	assert(released and answer.warnings == nil, "a healthy arrival carries a warning")
end
print("PASS the answer to a release names the charge, the heat and the deliveries that are lost")

local stranded = world(true)
SurfaceLock.activate_all(stranded.platform.surface)
for name in pairs(stranded.specs) do
	assert(stranded.entities[name].disabled_by_script == false, "resume must leave " .. name .. " enabled by script")
end
print("PASS resume: every script-disabled entity that can run is switched on, turrets included")
