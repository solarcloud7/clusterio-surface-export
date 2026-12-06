local root = "docker/seed-data/external_plugins/surface_export/module/"

local calls, logs, throwing, generation = {}, {}, {}, 0
local function fn(name)
	return function()
		calls[name] = (calls[name] or 0) + 1
		if throwing[name] then error(name .. " failed #" .. generation) end
	end
end
local function module(prefix, names)
	local result = {}
	for _, name in ipairs(names) do result[name] = fn(prefix .. "." .. name) end
	return result
end

local player = {index = 1, name = "pilot", valid = true, connected = true, physical_surface_index = 7}
local sent = {}
local modules = {
	["modules/clusterio/api"] = {events = {on_server_startup = "startup", on_instance_updated = "updated"},
		send_json = function(channel) sent[#sent + 1] = channel end},
	["modules/surface_export/utils/game-utils"] = assert(loadfile(root .. "utils/game-utils.lua", "t",
		setmetatable({require = function() return {} end, log = function(message) logs[#logs + 1] = message end}, {__index = _G})))(),
	["modules/surface_export/interfaces/gui/gateway-transfer"] = module("GatewayTransferGui", {"on_tick", "offer", "platform_state_changed", "start_transfer"}),
	["modules/surface_export/interfaces/gui/instance-panel"] = module("InstancePanel", {"refresh_position", "refresh", "refresh_button", "refresh_visibility", "refresh_viewport"}),
	["modules/surface_export/interfaces/gui/teleport-gui"] = module("TeleportGui", {"flush_announcements", "is_allowed"}),
	["modules/surface_export/interfaces/gui/gateway-portal"] = module("GatewayPortal", {"refresh"}),
	["modules/surface_export/interfaces/gui/cluster-route"] = module("ClusterRoute", {"refresh"}),
	["modules/surface_export/interfaces/gui/debug-controls"] = module("DebugControls", {"refresh"}),
	["modules/surface_export/interfaces/gui/community-links"] = module("CommunityLinks", {"refresh", "on_join"}),
	["modules/surface_export/core/route-alerts"] = module("RouteAlerts", {"refresh", "connect_from_gps", "clear"}),
	["modules/surface_export/core/async-processor"] = module("AsyncProcessor", {"process_tick", "init"}),
	["modules/surface_export/utils/surface-lock"] = module("SurfaceLock", {"scan_transfer_expiries"}),
	["modules/surface_export/core/planet-policy"] = module("PlanetPolicy", {"ensure_player", "enforce"}),
	["modules/surface_export/core/passenger-transit"] = {owns = function() return false end, on_tick = fn("PassengerTransit.on_tick"), on_join = fn("PassengerTransit.on_join")},
	["modules/surface_export/core/passenger-arrival"] = module("PassengerArrival", {"process_connected", "process"}),
	["modules/surface_export/core/source-recovery"] = module("SourceRecovery", {"announce_pending"}),
	["modules/surface_export/core/gateway"] = module("Gateway", {"find_target", "parked_at_gateway"}),
}
local forgotten = {}
modules["modules/surface_export/interfaces/gui/cluster-route"].forget = function(index) forgotten[#forgotten + 1] = index end
local parsing = true
local env = setmetatable({
	storage = {},
	defines = {events = setmetatable({}, {__index = function(_, name) return name end}),
		space_platform_state = {on_the_path = 1, waiting_at_station = 2, no_path = 3, paused = 4}},
	prototypes = {custom_input = {}},
	game = {tick = 600, connected_players = {player}, get_player = function(index) return index == 1 and player or nil end},
	log = function(message) logs[#logs + 1] = message end,
	require = function(name)
		assert(parsing, "Require can't be used outside of control.lua parsing.")
		return modules[name] or setmetatable({}, {__index = function() return function() end end})
	end,
}, {__index = _G})
local control = assert(loadfile(root .. "control.lua", "t", env))()
parsing = false
local events = control.events

local display = {
	"GatewayTransferGui.on_tick", "InstancePanel.refresh_position", "InstancePanel.refresh",
	"TeleportGui.flush_announcements", "GatewayPortal.refresh", "InstancePanel.refresh_button",
	"DebugControls.refresh", "CommunityLinks.refresh",
}
local function reset(failing)
	calls, logs, sent, throwing, generation = {}, {}, {}, {}, generation + 1
	for _, name in ipairs(failing or {}) do throwing[name] = true end
end
local function logged(name)
	for _, message in ipairs(logs) do
		if message:find(name .. " failed", 1, true) then return true end
	end
	return false
end

reset(display)
env.storage = {surface_export_pending_arrivals = {[1] = {use_default = false}}}
local ok, err = pcall(events.on_tick)
assert(ok, "a throwing display refresh escaped on_tick: " .. tostring(err))
for _, name in ipairs(display) do
	assert(calls[name], name .. " was not reached on a tick that schedules it")
	assert(logged(name), name .. " failure was swallowed without a log line")
end
assert(calls["PlanetPolicy.ensure_player"] == 1, "pending arrival relocation was skipped")
assert(calls["AsyncProcessor.process_tick"] == 1, "a display failure kept the transfer queue from running")
assert(calls["SurfaceLock.scan_transfer_expiries"] == 1, "a display failure kept lock expiry from running")

for _, loud in ipairs({"AsyncProcessor.process_tick", "SurfaceLock.scan_transfer_expiries", "PlanetPolicy.ensure_player"}) do
	reset({loud})
	env.storage = {surface_export_pending_arrivals = {[1] = {use_default = false}}}
	ok, err = pcall(events.on_tick)
	assert(not ok and tostring(err):find(loud .. " failed", 1, true), loud .. " failure no longer stops on_tick: " .. tostring(err))
end

reset({"GatewayTransferGui.offer", "InstancePanel.refresh_button", "DebugControls.refresh", "GatewayPortal.refresh", "CommunityLinks.refresh"})
ok, err = pcall(events.on_player_joined_game, {player_index = 1})
assert(ok, "a throwing join refresh escaped the join handler: " .. tostring(err))
assert(calls["SourceRecovery.announce_pending"] == 1, "a join display failure skipped the quarantine notice")
assert(logged("GatewayTransferGui.offer") and logged("GatewayPortal.refresh"), "join display failures were not logged")

reset({"PlanetPolicy.ensure_player"})
ok, err = pcall(events.on_player_joined_game, {player_index = 1})
assert(not ok and tostring(err):find("PlanetPolicy.ensure_player failed", 1, true), "player relocation failure no longer stops the join handler")

reset({"GatewayTransferGui.platform_state_changed", "GatewayPortal.refresh"})
env.storage = {}
local platform = {valid = true, name = "Ship", state = 4, surface = {index = 7}, force = {name = "player"}}
ok, err = pcall(events.on_space_platform_changed_state, {platform = platform})
assert(ok, "a throwing platform-state display refresh escaped the handler: " .. tostring(err))
assert(calls["GatewayPortal.refresh"] == 1, "the portal refresh for the player aboard was not reached")
assert(sent[1] == "surface_platform_state_changed", "a display failure kept the controller from hearing the state change")

for _, state in ipairs({1, 2}) do
	reset()
	env.storage = {}
	ok, err = pcall(events.on_space_platform_changed_state, {platform = {valid = true, name = "Ship", state = state, surface = {index = 7}, force = {name = "player"}}})
	assert(ok and sent[1] == "surface_platform_state_changed", "a platform state change failed: " .. tostring(err))
	assert(env.storage.platform_flight_data == nil, "a platform state change stored flight data")
	assert(calls["Gateway.parked_at_gateway"] == (state == 2 and 1 or nil), "arrival routing ran for the wrong platform state: " .. state)
	reset()
	env.storage = {platform_flight_data = {Ship = {departure_tick = 5, estimated_duration_ticks = 900}}}
	ok, err = pcall(events.on_space_platform_changed_state, {platform = {valid = true, name = "Ship", state = state, surface = {index = 7}, force = {name = "player"}}})
	assert(ok and sent[1] == "surface_platform_state_changed", "a platform state change failed on a save holding old flight data: " .. tostring(err))
	assert(env.storage.platform_flight_data.Ship.departure_tick == 5, "a platform state change rewrote an old save's flight data")
end

reset({"RouteAlerts.connect_from_gps"})
ok, err = pcall(events.on_player_clicked_gps_tag, {player_index = 1, surface = "surfexp-server-2"})
assert(ok, "a throwing route alert connect prompt escaped the gps handler: " .. tostring(err))
assert(logged("RouteAlerts.connect_from_gps"), "the connect prompt failure was not logged")

local GameUtils = modules["modules/surface_export/utils/game-utils"]
local function count_logs(text)
	local count = 0
	for _, message in ipairs(logs) do
		if message:find(text, 1, true) then count = count + 1 end
	end
	return count
end

reset({"InstancePanel.refresh_position"})
env.storage = {}
for step = 1, 1000 do
	env.game.tick = step * 10 + 1
	ok, err = pcall(events.on_tick)
	assert(ok, "a repeating display failure escaped on_tick: " .. tostring(err))
end
assert(calls["InstancePanel.refresh_position"] == 1000 and calls["AsyncProcessor.process_tick"] == 1000, "a repeating display failure stopped later tick work")
local repeated = count_logs("InstancePanel.refresh_position failed")
assert(repeated >= 1 and repeated <= 3, "a display failure on 1000 consecutive ticks wrote " .. repeated .. " log lines")
throwing = {["AsyncProcessor.process_tick"] = true}
ok, err = pcall(events.on_tick)
assert(not ok and tostring(err):find("AsyncProcessor.process_tick failed", 1, true), "the transfer queue failure no longer stops on_tick")

reset({"RouteAlerts.connect_from_gps"})
for _ = 1, 5 do assert(pcall(events.on_player_clicked_gps_tag, {player_index = 1, surface = "surfexp-server-2"})) end
assert(count_logs("RouteAlerts.connect_from_gps failed") == 5, "an event-driven display failure was rate limited")

reset()
for _ = 1, 1000 do GameUtils.pcall_warn("[test] shared", function() error("same", 0) end) end
assert(#logs == 1000, "the shared pcall_warn must log every failure; it logged " .. #logs .. " of 1000")

reset()
GameUtils.pcall_warn_limited("[test] repeat", function() error("same", 0) end)
assert(#logs == 1 and logs[1] == "[test] repeat: same", "the first limited failure was not logged")
for _ = 2, 1000 do GameUtils.pcall_warn_limited("[test] repeat", function() error("same", 0) end) end
assert(#logs == 2 and logs[2]:find("1000 failures so far", 1, true), "1000 repeats of one failure wrote " .. #logs .. " log lines")

reset()
for i = 1, 1000 do GameUtils.pcall_warn_limited("[test] varying", function() error("distinct " .. i, 0) end) end
assert(#logs > 1 and #logs <= 11, "1000 distinct messages from one context wrote " .. #logs .. " log lines")

reset()
for _ = 1, 150 do GameUtils.pcall_warn_limited("[test] change", function() error("first", 0) end) end
assert(#logs == 1, "a steady failure logged more than once in 150 failures")
GameUtils.pcall_warn_limited("[test] change", function() error("second", 0) end)
assert(#logs == 2 and logs[2]:find("second", 1, true), "a changed message after a quiet stretch was not logged at once")
for _ = 1, 99 do GameUtils.pcall_warn_limited("[test] change", function() error("third", 0) end) end
assert(#logs == 2, "a changed message right after a logged one was not held back")
GameUtils.pcall_warn_limited("[test] change", function() error("third", 0) end)
assert(#logs == 3 and logs[3]:find("third", 1, true), "a persisting changed message was never logged")

for _, warn in ipairs({GameUtils.pcall_warn, GameUtils.pcall_warn_limited}) do
	assert(select("#", warn("[test] success", function() return 1 end)) == 0, "a warn wrapper returned a value on success")
	assert(select("#", warn("[test] failure", function() error("boom") end)) == 0, "a warn wrapper returned a value on failure")
end

events.on_player_removed({player_index = 4})
assert(#forgotten == 1 and forgotten[1] == 4, "a removed player's hidden Cluster route panel was not forgotten")

print("PASS control.lua display refreshes log their failures while transfer, lock and relocation failures still stop the handler")
print("PASS a removed player's hidden Cluster route panel is forgotten")
print("PASS per-tick display failures are rate limited by context; event-driven sites and the shared pcall_warn log every failure")
print("PASS platform departures and arrivals store no flight data and leave an old save's flight data alone; only an arrival runs the arrival routing")
