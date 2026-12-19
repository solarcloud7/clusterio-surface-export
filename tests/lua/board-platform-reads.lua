local root = "docker/seed-data/external_plugins/surface_export/module/"

local handlers = {}
local summary
local env = setmetatable({}, {__index = _G})
env.log = function() end
env.rcon = {print = function() end}
env.helpers = {table_to_json = function(value) summary = value; return "{}" end}
env.rendering = {get_all_objects = function() return {} end}
local loaded = {}
env.require = function(name)
	local key = name:gsub("^modules/surface_export/", "")
	if loaded[key] then return loaded[key] end
	if key == "interfaces/commands/base" then
		loaded[key] = {admin_command = function(command, _, handler) handlers[command] = handler end}
	elseif key == "interfaces/gui/selection-lab" then
		loaded[key] = {set_quiet = function() end}
	elseif key == "utils/util" then
		loaded[key] = {}
	else
		loaded[key] = assert(loadfile(root .. key .. ".lua", "t", env))()
	end
	return loaded[key]
end
assert(loadfile(root .. "interfaces/commands/run-tests.lua", "t", env))()
local test_run = assert(handlers["test-run"], "the board command was not registered")

local function entity(name, type_name, x, y, state)
	return {valid = true, name = name, type = type_name, position = {x = x, y = y},
		active = state.active, disabled_by_script = state.script, disabled_by_control_behavior = state.control}
end

local function strip()
	return {
		entity("spidertron", "spider-vehicle", 1, 1, {active = true, script = false, control = false}),
		entity("gun-turret", "ammo-turret", 128, -22, {active = true, script = false, control = false}),
		entity("gun-turret", "ammo-turret", 134, -22, {active = false, script = false, control = true}),
		entity("assembling-machine-2", "assembling-machine", 128.5, -17.5, {active = false, script = false, control = true}),
	}
end

local function surface_of(entities)
	return {valid = true, name = "platform-1", find_entities_filtered = function(filter)
		local found = {}
		for _, candidate in ipairs(entities) do
			local matches = (not filter.name or candidate.name == filter.name)
				and (not filter.type or candidate.type == filter.type)
			if matches and filter.area then
				local p, a = candidate.position, filter.area
				matches = p.x >= a[1][1] and p.x <= a[2][1] and p.y >= a[1][2] and p.y <= a[2][2]
			end
			if matches then found[#found + 1] = candidate end
		end
		return found
	end}
end

local function read(anchor, path, expected)
	return {check = "physical_read", locator = {anchor = anchor}, read = "property", path = path, op = "eq", expected = expected}
end

local function fixture(id, fingerprint)
	return {id = id, name = id, padKind = "platform", platformName = "lab-omnibus-state-v1", fingerprint = fingerprint,
		anchors = {
			{name = "turret-enabled", entity = "gun-turret", x = 128, y = -22},
			{name = "turret-circuit", entity = "gun-turret", x = 134, y = -22},
			{name = "assembler-circuit", entity = "assembling-machine-2", x = 128.5, y = -17.5},
		},
		lifecycle = {version = 1, act = "transfer", verify = {
			read("turret-enabled", "disabled_by_script", false),
			read("turret-circuit", "disabled_by_script", false),
			read("turret-circuit", "disabled_by_control_behavior", true),
			read("assembler-circuit", "disabled_by_script", false),
			read("assembler-circuit", "disabled_by_control_behavior", true),
		}}}
end

local COUNTS = {spiderVehicles = 1, spiderVehiclesInactive = 0, infinityPipes = 0, infinityPipesInactive = 0,
	beacons = 0, beaconsInactive = 0}

local function board(fixtures, entities, platform_name)
	summary = nil
	env.storage = {surface_export_config = {debug_mode = true}, surface_export_test_roster = {hash = "test", fixtures = fixtures}}
	env.game = {forces = {player = {platforms = {
		{valid = true, name = platform_name or "lab-omnibus-state-v1", surface = surface_of(entities)},
	}}}}
	test_run({parameter = nil}, {player = nil, print = function() end})
	assert(summary, "the board printed no summary")
	local by_id = {}
	for _, result in ipairs(summary.results) do by_id[result.id] = result end
	return by_id, summary
end

do
	local results, summary = board({fixture("active-state-parity", COUNTS), fixture("declared-only", {})}, strip())
	assert(summary.ready == 2 and summary.passed == 0)
	assert(results["active-state-parity"].verdict == "ready", "matching counts and reads only establish readiness: "
		.. tostring(results["active-state-parity"].detail))
	assert(results["declared-only"].verdict == "ready", "a fixture with declared reads and no meter is pending: "
		.. tostring(results["declared-only"].detail))
	print("PASS local checks alone never establish transfer success")
end

do
	local subject = fixture("declared-only", {})
	subject.lifecycle.verify = {{check="physical_read", locator={self=true},
		read="engine_item_count_mismatches", op="eq", expected=0}}
	local entities = strip()
	entities[1].get_item_count = function() error("interrupted read") end
	local results = board({subject}, entities)
	assert(results["declared-only"].verdict == "fail" and
		tostring(results["declared-only"].detail):find("Unknown item count",1,true))
	print("PASS an unreadable item count fails board readiness")
end

do
	local entities = strip()
	entities[3].disabled_by_script = true
	local results = board({fixture("active-state-parity", COUNTS), fixture("declared-only", {})}, entities)
	for _, id in ipairs({"active-state-parity", "declared-only"}) do
		local result = results[id]
		assert(result.verdict == "fail", id .. " must fail when an anchored entity is disabled by script: " .. tostring(result.verdict))
		assert(tostring(result.detail):find("turret-circuit.property(disabled_by_script)", 1, true),
			id .. " must name the entity and the member: " .. tostring(result.detail))
	end
	print("PASS platform fixtures: one entity left disabled by script fails the fixture and is named")
end

do
	local entities = strip()
	entities[4].disabled_by_control_behavior = false
	local results = board({fixture("active-state-parity", COUNTS)}, entities)
	assert(results["active-state-parity"].verdict == "fail"
		and tostring(results["active-state-parity"].detail):find("assembler-circuit.property(disabled_by_control_behavior)", 1, true),
		"a lost circuit condition must fail: " .. tostring(results["active-state-parity"].detail))
	table.remove(entities, 4)
	results = board({fixture("active-state-parity", COUNTS)}, entities)
	assert(results["active-state-parity"].verdict == "fail"
		and tostring(results["active-state-parity"].detail):find("missing at", 1, true),
		"an anchored entity that did not arrive must fail: " .. tostring(results["active-state-parity"].detail))
	print("PASS platform fixtures: a lost circuit condition and an absent entity fail")
end

do
	local entities = strip()
	entities[1].active = false
	local results = board({fixture("active-state-parity", COUNTS)}, entities)
	assert(results["active-state-parity"].verdict == "fail"
		and tostring(results["active-state-parity"].detail):find("spiderVehiclesInactive", 1, true),
		"the counted classes are still compared: " .. tostring(results["active-state-parity"].detail))
	local plain = fixture("active-state-parity", COUNTS)
	plain.lifecycle, plain.anchors = nil, nil
	results = board({plain}, strip())
	assert(results["active-state-parity"].verdict == "pass", "a platform fixture without declared reads is unchanged")
	results = board({fixture("active-state-parity", COUNTS)}, strip(), "another-platform")
	assert(results["active-state-parity"].verdict == "missing", "an absent platform is missing, not failed")
	print("PASS platform fixtures: counts still compared, meter-only fixtures unchanged, absent platform is missing")
end
