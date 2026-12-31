-- Every way to start a transfer, with the real commands, Gateway window, trigger and export queue.
-- A refusal must come before anything on the ship changes. An export that stays here is never refused.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local states = {on_the_path = 1, waiting_at_station = 2, waiting_for_departure = 3, no_path = 4, no_schedule = 5, paused = 6}
local function noop() end

local function world(ship)
	local touched, printed, handlers = {}, {}, {}
	local function touch(name) return function() touched[#touched + 1] = name; return true end end
	local hub = {valid = true, name = "space-platform-hub", request_missing_construction_materials = false,
		get_requester_point = function() return {sections = {}} end}
	local surface = {valid = true, index = 9, find_entities_filtered = function() return {hub} end,
		count_entities_filtered = function() return 0 end}
	local platform = {valid = true, index = 3, name = "Ship", surface = surface, hub = hub, speed = 0, paused = false,
		state = states.waiting_at_station, space_location = {name = HUB}}
	surface.platform = platform
	for key, value in pairs(ship or {}) do platform[key] = value end
	if ship and ship.flying then platform.space_location = nil end
	local force = {valid = true, name = platform.force or "player", platforms = {[3] = platform}}
	platform.force = force
	local player = {index = 1, valid = true, admin = true, force = force, name = "pilot", physical_surface_index = 1,
		print = function(line) printed[#printed + 1] = type(line) == "table" and table.concat(line) or line end, gui = {screen = {}}}
	local lock
	local function take(which) return function() touched[#touched + 1] = which; lock = {}; return true end end
	local modules = {
		["modules/clusterio/api"] = {send_json = noop},
		["utils/surface-lock"] = {DEFAULT_TRANSFER_LOCK_TTL_TICKS = 1, lock_platform = take("locked"),
			is_locked = function() return lock ~= nil end, get_lock_data = function() return lock end,
			unlock_platform = touch("unlocked"), unlock_current_lock = touch("unlocked")},
		["utils/operation-timing"] = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = function() return noop end}),
		["utils/platform-schedule"] = {capture = function() return {records = {}} end,
			summarize = function() return {record_count = 0, interrupt_count = 0} end},
		["utils/game-utils"] = {platform_has_hub = function() return true end, cross_surface_linked_belts = function() return 0 end},
		["utils/platform-lineage"] = {for_export = function() return "lineage", 1 end},
		["utils/platform-identity"] = function() return "uid" end,
		["utils/util"] = {format_timestamp = noop},
		["utils/version-compat"] = {PAYLOAD_SCHEMA_VERSION = 1},
		["core/source-recovery"] = {platform_uid = function() return "uid" end,
			export_job_id = function(counter) return "job-" .. counter end},
		["core/passenger-transit"] = {park = touch("parked its passengers"), assign_job = noop, return_parked = noop},
		["export_scanners/fluid-registry"] = {new = function() return {} end},
		["export_scanners/source-cargo-integrity"] = {new = function() return {} end},
		["export_scanners/tile_scanner"] = {scan_surface = function() return {} end},
	}
	local real = {"core/transfer-refusal", "core/transfer-trigger", "core/async-processor", "core/export-pipeline", "core/export-completion", "core/gateway",
		"core/gateway-guard", "core/construction-requests", "interfaces/commands/base", "interfaces/remote/base",
		"interfaces/remote/export-platform", "interfaces/remote/export-platform-to-file", "interfaces/remote/clone-platform",
		"interfaces/gui/gateway-transfer"}
	for _, name in ipairs(real) do real[name] = true end
	local stub = setmetatable({}, {__index = function() return noop end})
	local env = setmetatable({storage = {source_recovery_ready = true, async_jobs = {}, async_job_id_counter = 0}, log = noop,
		game = {tick = 100, forces = {[force.name] = force}, players = {player}, get_player = function() return player end},
		script = {active_mods = {base = "2.1.25"}}, defines = {space_platform_state = states},
		prototypes = {space_location = {[HUB] = {}}}, commands = {add_command = function(name, _, fn) handlers[name] = fn end}}, {__index = _G})
	local function load(name)
		if real[name] and not modules[name] then modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
		return modules[name] or stub
	end
	env.require = function(name) return load(modules[name] and name or name:gsub("^modules/surface_export/", "")) end
	for _, name in ipairs({"transfer-platform", "gateway-transfer", "export-platform"}) do
		assert(loadfile(root .. "interfaces/commands/" .. name .. ".lua", "t", env))()
	end
	local function command(name, parameter)
		return function()
			handlers[name]({player_index = 1, parameter = parameter})
			return next(env.storage.async_jobs) ~= nil, table.concat(printed, "\n")
		end
	end
	return {platform = platform, touched = touched, env = env, ways = {
		["the dashboard or clusterioctl"] = function() return load("interfaces/remote/export-platform")(3, force.name, 2, "operation", "uid") end,
		["/transfer-platform"] = command("transfer-platform", "3 2"),
		["/export-platform to a server"] = command("export-platform", "3 2"),
		["/gateway-transfer"] = command("gateway-transfer", "3 2"),
		["the Gateway window"] = function()
			local result = load("interfaces/gui/gateway-transfer").start_transfer(platform, force.name, HUB, {instanceId = 2}, player)
			return result.started, result.start_err or result.reason
		end,
	}, copies = {
		["a download"] = function() return load("interfaces/remote/export-platform")(3, force.name, nil, "operation", "uid") end,
		["/export-platform"] = command("export-platform", "3"),
		["an export to a file"] = function() return load("interfaces/remote/export-platform-to-file")(3, force.name, "ship.json") end,
		["a clone"] = function() return load("interfaces/remote/clone-platform")(3, "Copy").success end,
	}}
end

local function refused(ship, says)
	for way in pairs(world().ways) do
		local w = world(ship)
		local started, why = w.ways[way]()
		assert(not started and next(w.env.storage.async_jobs) == nil, way .. " started a transfer that must be refused")
		assert(#w.touched == 0, way .. " touched the refused ship: " .. table.concat(w.touched, ", "))
		-- The Gateway window and /gateway-transfer ask for a parked ship first.
		assert(why:find(says, 1, true) or ship.flying and (why == "not_docked" or why:find("not parked at a gateway", 1, true)),
			way .. " did not say why: " .. why)
		assert(way ~= "the dashboard or clusterioctl" or not why:find("\n"), "the server reads only the last line of a reply")
	end
end
local function copied(ship)
	for way in pairs(world().copies) do
		local w = world(ship)
		if ship.force and way == "a clone" then goto next end -- clones only ships of the player force
		assert(w.copies[way]() and next(w.env.storage.async_jobs), way .. " refused a ship that stays here")
		::next::
	end
end

for _, ship in ipairs({
	{state = states.waiting_at_station}, {state = states.waiting_at_station, speed = 2.85},
	{state = states.paused, paused = true}, {state = states.no_schedule}, {state = states.no_path},
}) do
	for way in pairs(world().ways) do
		local w = world(ship)
		local started, why = w.ways[way]()
		assert(started and next(w.env.storage.async_jobs), way .. " refused a ship that is parked at a Gateway: " .. tostring(why))
	end
end
local leaving = world{state = states.waiting_for_departure}
assert(leaving.ways["the dashboard or clusterioctl"](), "a ship that waits for fuel at its stop was refused")
print("PASS a parked ship can be sent in every way: waiting, paused, without a route, or while its speed still reads above zero")

for _, ship in ipairs({
	{state = states.on_the_path, speed = 2.85}, {state = states.on_the_path},
	{state = states.paused, paused = true, speed = 1.4}, {state = states.no_schedule, speed = 1.4}, {state = states.no_path},
}) do
	ship.flying = true
	refused(ship, "Wait until it has stopped")
	refused(ship, "If it is paused, unpause it first.") -- paused between two stops, it never reaches one
	copied(ship)
end
print("PASS a flying ship is refused in every way before it is touched, also paused or without a route, and can still be copied")

for way in pairs(world().ways) do
	local w = world()
	w.env.storage.source_recovery_ready = false
	local started, why = w.ways[way]()
	assert(not started and next(w.env.storage.async_jobs) == nil and #w.touched == 0,
		way .. " touched a ship before the check after the start was finished: " .. table.concat(w.touched, ", "))
	assert(why:find("still checking its platforms", 1, true) or why == "Startup recovery is not ready", way .. " did not say why: " .. tostring(why))
end
print("PASS a ship is refused before it is touched while the check after the start still runs")

refused({force = "enemy"}, "Only platforms of the force 'player' can be sent")
refused({force = "enemy", flying = true, state = states.on_the_path}, "force")
copied({force = "enemy"})
print("PASS a ship of another force is refused in every way before it is touched, and can still be exported")

refused({name = ""}, "Platform #3 has no name. Give it a name")
refused({name = "", flying = true, state = states.on_the_path}, "no name")
copied({name = ""})
assert(world{name = "  "}.ways["the dashboard or clusterioctl"](), "the game accepts spaces as a name, so a ship that has one was refused")
print("PASS a ship without a name is refused in every way before it is touched, and can still be copied")
