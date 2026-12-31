-- The real lock and export queue. The game reports a pause or its end inside the write, so the fake ship does too.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end

local function world(paused)
	local events, modules = {}, nil
	local stopped = paused
	local hub = {valid = true, unit_number = 16, name = "space-platform-hub", type = "space-platform-hub",
		request_missing_construction_materials = false, get_requester_point = function() return {sections = {}} end,
		get_logistic_point = function() return {} end}
	local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
		return filter.type == "cargo-pod" and modules.pods or {}
	end}
	local force = {valid = true, name = "player", get_surface_hidden = function() return false end, set_surface_hidden = noop, platforms = {}}
	local env = setmetatable({log = noop, script = {active_mods = {base = "2.1.25"}},
		storage = {source_recovery_ready = true, async_jobs = {}, async_job_id_counter = 0},
		game = {tick = 5, forces = {player = force}, planets = {}},
		defines = {cargo_destination = {}, space_platform_state = {waiting_at_station = 7}}}, {__index = _G})
	local clock = {tick_of_last_activity = 0}
	local stub = setmetatable({}, {__index = function() return noop end})
	modules = {
		["utils/util"] = {format_timestamp = noop}, ["utils/version-compat"] = {PAYLOAD_SCHEMA_VERSION = 1},
		["utils/platform-schedule"] = {capture = function() return {records = {}} end, apply = function() return true end,
			summarize = function() return {record_count = 0, interrupt_count = 0} end},
		["utils/platform-identity"] = function() return "uid" end,
		["utils/platform-lineage"] = {for_export = function() return "lineage", 1 end, get = function() return "lineage", 1 end},
		["core/source-recovery"] = {platform_uid = function() return "uid" end, export_job_id = function(counter) return "job-" .. counter end},
		["import_phases/circuit_memory"] = {pending_on_surface = function() return false end},
		["export_scanners/fluid-registry"] = {new = function() return {} end},
		["export_scanners/source-cargo-integrity"] = {new = function() return {} end},
		["export_scanners/tile_scanner"] = {scan_surface = function() return {} end},
	}
	local real = {["utils/ship-wait"] = true, ["utils/surface-lock"] = true, ["utils/surface-lock-freeze"] = true, ["utils/surface-lock-quarantine"] = true, ["core/export-pipeline"] = true, ["core/export-completion"] = true, ["core/construction-requests"] = true, ["core/transfer-refusal"] = true}
	env.require = function(path)
		local name = path:gsub("^modules/surface_export/", "")
		if real[name] and not modules[name] then modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
		return modules[name] or stub
	end
	modules["utils/game-utils"] = {ACTIVATABLE_ENTITY_TYPES = {}, BELT_ENTITY_TYPES = {}, platform_has_hub = function() return true end,
		cross_surface_linked_belts = function() return 0 end, stop_hub_deliveries = noop, restart_hub_deliveries = noop, close_hub = noop, run_beacons = noop,
		write_burner_heat = function() return true end, pcall_warn = function(_, fn) return fn() end}
	local lock = env.require("modules/surface_export/utils/surface-lock")
	local ship = setmetatable({valid = true, index = 3, name = "Ship", surface = surface, hub = hub, force = force, hidden = false,
		get_schedule = function() return clock end, space_location = {name = "nauvis"}}, {__index = function(ship, key)
			if key == "paused" then return stopped end
			if key == "state" then return stopped and 8 or rawget(ship, "space_location") and 7 or 3 end
		end,
		__newindex = function(ship, key, value)
			if key ~= "paused" then rawset(ship, key, value); return end
			if stopped == value then return end
			stopped = value
			if not value then clock.tick_of_last_activity = env.game.tick end -- as the game does
			events[#events + 1] = {paused = value, locked = lock.is_locked(3), owned = lock.owned_by_transfer(ship), releasing = lock.is_releasing(ship)}
		end})
	force.platforms[3] = ship
	return {ship = ship, force = force, lock = lock, events = events, clock = clock, game = env.game, modules = modules, storage = env.storage,
		queue = function(...) return env.require("modules/surface_export/core/export-pipeline").queue(3, "player", "test", ...) end}
end

for _, options in ipairs({{kind = "transfer", job_id = "job"}, {kind = "export", job_id = "job"}, {kind = "startup"}, false}) do
	local w = world(false)
	assert(w.lock.lock_platform(w.ship, w.force, options or nil))
	assert(w.ship.paused == true, "a locked ship is not paused, so it leaves its stop when its wait is over")
	assert(#w.events == 1 and w.events[1].locked, "an open Gateway window was not told that the ship is locked")
	assert(w.lock.unlock_platform(3, nil, options and options.kind == "startup"))
	assert(w.ship.paused == false and not w.lock.is_locked(3), "an unlocked ship stayed paused")
	assert(#w.events == 2 and not w.events[2].locked, "an open Gateway window still found the ship locked")
	assert(w.events[2].owned and w.events[2].releasing, "a planet route may start a transfer from inside the unlock")
	assert(not w.lock.owned_by_transfer(w.ship) and not w.lock.is_releasing(w.ship), "a released ship still counts as owned by a transfer")
end
print("PASS a locked ship is paused, and unlocking lets it go on without starting a route")

-- Locked in flight, the ship drifts on. When it arrives meanwhile, only the unlock tells the route and the Gateway window.
local function lands(options, change)
	local w = world(false)
	w.ship.space_location = nil
	assert(w.lock.lock_platform(w.ship, w.force, options))
	w.ship.space_location = {name = "surfexp_gateway_hub"}
	local lock = w.lock.get_lock_data(3)
	if change then change(w, lock) end
	return w, lock
end
for _, options in ipairs({{kind = "export", job_id = "job"}, {kind = "startup"}}) do
	local w, lock = lands(options)
	lock.circuits = {{}}
	local settling
	w.modules["import_phases/circuit_memory"].start = function() settling = #w.events end
	assert(w.lock.unlock_platform(3, nil, options.kind == "startup"))
	assert(#w.events == 2 and not w.events[2].locked and not w.events[2].owned and not w.events[2].releasing,
		"a ship that arrived while it was locked waits at the Gateway for good")
	assert(settling == 1, "a route could send the ship before its circuits settle")
end
print("PASS a ship that arrived while it was locked does its arrival step after the unlock")

local flying = world(false)
flying.ship.space_location = nil
assert(flying.lock.lock_platform(flying.ship, flying.force, {kind = "export", job_id = "job"}) and flying.lock.unlock_platform(3))
assert(flying.events[2].releasing, "a ship that still flies did not arrive")
local old = lands({kind = "export", job_id = "job"}, function(_, lock) lock.flying = nil end)
assert(old.lock.unlock_platform(3) and old.events[2].releasing, "a lock of an older version cannot say whether the ship arrived")
local resolved = lands({kind = "startup"}, function(w, lock)
	lock.kind, lock.quarantine = "quarantine", {}
	w.storage.surface_export_resolutions = {token = {release = true, platform_index = 3, platform_uid = "uid"}}
end)
assert(resolved.lock.release_for_resolution(3, "token"))
assert(resolved.events[2].releasing, "a ship that an administrator released gets a new identity next, so nothing may send it yet")
print("PASS a ship that did not arrive, or is still being resolved, starts nothing from its unlock")

local held = world(true)
assert(held.lock.lock_platform(held.ship, held.force, {kind = "transfer", job_id = "job"}) and held.lock.unlock_platform(3))
assert(held.ship.paused == true and #held.events == 0, "a ship that was paused before it was locked must stay paused")
local resumed = world(true)
assert(resumed.lock.lock_platform(resumed.ship, resumed.force, {kind = "transfer", job_id = "job"}))
resumed.ship.paused = false
assert(resumed.lock.unlock_platform(3) and resumed.ship.paused == true, "the pause from before the lock was not put back")
local older = world(true)
assert(older.lock.lock_platform(older.ship, older.force, {kind = "transfer", job_id = "job"}))
older.lock.get_lock_data(3).original_paused = nil
assert(older.lock.unlock_platform(3) and older.ship.paused == true, "a lock of an older version changed the pause")
local refused = world(false)
refused.modules.pods = {{cargo_pod_state = "unknown"}}
assert(not refused.lock.lock_platform(refused.ship, refused.force, {kind = "transfer", job_id = "job"}))
assert(refused.ship.paused == false and #refused.events == 0, "a lock that was refused left the ship paused")
print("PASS the pause from before the lock comes back, and a refused lock pauses nothing")

local unread = world(false)
unread.modules["utils/platform-schedule"].capture = function() return nil, "the reason" end
unread.modules["utils/platform-schedule"].apply = function() error("a schedule that was never read was written") end
assert(not unread.lock.lock_platform(unread.ship, unread.force, {kind = "transfer", job_id = "job"}) and unread.ship.paused == false,
	"a ship whose schedule could not be read may not be sent")
assert(unread.lock.lock_platform(unread.ship, unread.force, {kind = "startup"}) and unread.ship.paused == true,
	"a ship whose schedule could not be read was left free at startup")
assert(unread.lock.unlock_platform(3, nil, true) and unread.ship.paused == false)
print("PASS a ship whose schedule cannot be read is still protected at startup, and never sent")

-- A stop can let a ship go after a time without activity.
local function waits(w, options)
	w.game.tick, w.clock.tick_of_last_activity = 90000, 86600
	assert(w.lock.lock_platform(w.ship, w.force, options))
	w.game.tick = 90500
	if options.lands then w.ship.space_location = {name = "nauvis"} end
	assert(w.lock.unlock_platform(3, nil, options.kind == "startup"))
	return w.game.tick - w.clock.tick_of_last_activity
end
for _, kind in ipairs({"transfer", "export", "startup"}) do
	assert(waits(world(false), {kind = kind, job_id = "job"}) == 3400, "after a " .. kind .. " lock the ship starts to wait again")
end
assert(waits(world(true), {kind = "transfer", job_id = "job"}) == 3900, "the lock changed the wait of a ship that stays paused")
local lander = world(false)
lander.ship.space_location = nil
assert(waits(lander, {kind = "transfer", job_id = "job", lands = true}) == 0, "the time in flight counted as a wait at the stop")
local clockless = world(false)
clockless.ship.get_schedule = function() error("injected clock failure") end
assert(clockless.lock.lock_platform(clockless.ship, clockless.force, {kind = "transfer", job_id = "job"}) and clockless.lock.unlock_platform(3),
	"a ship whose wait cannot be read cannot be locked or freed")
local sent_waiting = world(false)
sent_waiting.game.tick, sent_waiting.clock.tick_of_last_activity = 90000, 86600
assert(sent_waiting.storage.async_jobs[assert(sent_waiting.queue(2))].export_data.platform.waited_ticks == 3400, "the saved ship forgot how long it has waited")
print("PASS a ship goes on waiting where it was before the lock, and says how long when it is sent")

for _, paused in ipairs({true, false}) do
	for name, prepare in pairs({
		["a transfer from the dashboard"] = function(w) return w.queue(2) end,
		["a transfer from the game"] = function(w)
			assert(w.lock.lock_platform(w.ship, w.force, {kind = "transfer"}))
			return w.queue(2)
		end,
		["a download"] = function(w) return w.queue() end,
		["a download of a ship that an administrator locked"] = function(w)
			assert(w.lock.lock_platform(w.ship, w.force))
			return w.queue()
		end,
	}) do
		local w = world(paused)
		local id = assert(prepare(w))
		assert(w.storage.async_jobs[id].export_data.platform.paused == paused, name .. " saved the pause of the lock instead of the ship's own")
	end
end
print("PASS the saved ship is paused only if it was paused before the lock")

for _, ignored in ipairs({true, false}) do
	local w = world(false)
	w.ship.surface.ignore_surface_conditions = ignored
	assert(w.storage.async_jobs[assert(w.queue(2))].export_data.platform.ignore_surface_conditions == ignored,
		"the saved ship lost whether surface conditions are ignored")
end
print("PASS the saved ship says whether surface conditions are ignored")
