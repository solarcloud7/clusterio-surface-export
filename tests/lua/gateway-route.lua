local root = "docker/seed-data/external_plugins/surface_export/module/"
local states = {waiting_at_station = 7, on_the_path = 3, paused = 8, no_path = 6}
local HUB = "surfexp_gateway_hub"
local locations = {[HUB] = {localised_name = {"", "Gateway"}}, nauvis = {}, vulcanus = {}}
local env = setmetatable({defines = {space_platform_state = states}, prototypes = {space_location = locations},
	storage = {}, log = function() end}, {__index = _G})
env.require = function() return {} end
local Gateway = assert(loadfile(root .. "core/gateway.lua", "t", env))()

local function server(id, name, online)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online}
end
env.storage.surface_export_config = {gateways = {[HUB] = {targets = {server(22, "Delta", true), server(44, "Omega", true)}}}}
assert(Gateway.find_target(44).instanceName == "Omega" and Gateway.find_target(99) == nil, "alert links find a server by instance id")

local function records(...)
	local list = {}
	for i, station in ipairs({...}) do list[i] = {station = station} end
	return list
end
local function loop() return {current = 1, records = records(HUB, "nauvis", "vulcanus"), interrupts = {{name = "refuel"}}, group = "loop"} end
local routed, arrival = Gateway.route_schedule(HUB, loop())
assert(arrival == false and #routed.records == 2 and routed.records[1].station == "nauvis" and routed.current == 1
	and routed.interrupts[1].name == "refuel" and routed.group == "loop", "a transfer that names no route stop drops its Gateway stops and keeps the rest of its schedule")
local lone = {current = 1, records = records(HUB)}
routed, arrival = Gateway.route_schedule(HUB, lone)
assert(arrival == false and routed == lone, "a Gateway-only schedule is kept")
local untouched = loop()
routed, arrival = Gateway.route_schedule(nil, untouched, "vulcanus")
assert(arrival == false and routed == untouched, "a transfer that does not park at a gateway keeps its schedule")
assert(Gateway.is_gateway(HUB) and Gateway.arrival_park(nil, HUB) == HUB and Gateway.arrival_park("vulcanus", HUB) == "vulcanus",
	"an arrival parks at the Gateway unless a park is requested")
assert(Gateway.arrival_park(nil, "nauvis") == nil, "a gateway target that is not a gateway here is ignored")
locations.surfexp_gateway_2 = {}
assert(Gateway.arrival_park(nil, "surfexp_gateway_2") == HUB, "a gateway location other than the Gateway, as gateway mod 0.7.11 still defines, arrives at the Gateway")
local hub_location = locations[HUB]
locations[HUB] = nil
assert(Gateway.arrival_park(nil, "surfexp_gateway_2") == nil, "without a Gateway there is nowhere to arrive")
locations[HUB], locations.surfexp_gateway_2 = hub_location, nil
print("PASS an arrival parks at the Gateway and a transfer without a route stop drops its Gateway stops")

local place_env = setmetatable({log = function() end,
	prototypes = {space_location = {nauvis = {type = "planet"}, vulcanus = {type = "planet"}, gleba = {type = "planet"}, [HUB] = {type = "space-location"}}},
	require = function() return {default_planet = function() return "nauvis" end, is_disabled = function(name) return name == "gleba" end} end}, {__index = _G})
local ImportTarget = assert(loadfile(root .. "core/import-target.lua", "t", place_env))()
local function resolves(requested, planet, park)
	local created, parked, err = ImportTarget.resolve(requested)
	assert(created == planet and parked == park and (err == nil) == (planet ~= nil), "wrong arrival for " .. tostring(requested))
end
resolves(nil, "nauvis")
resolves("vulcanus", "vulcanus")
resolves(HUB, "nauvis", HUB)
resolves("lost", nil)
resolves("gleba", nil)
local Schedule = assert(loadfile(root .. "utils/platform-schedule.lua", "t", place_env))()
local mixed = {records = records("nauvis", "lost", "vulcanus"), interrupts = {{name = "refuel"}}, group = "loop"}
mixed.records[4] = {temporary = true}
local kept, dropped
for current, arrives in pairs({1, 2, 2, 3}) do
	mixed.current = current
	kept, dropped = Schedule.filter_for_import(mixed)
	assert(#kept.records == 3 and kept.records[2].station == "vulcanus" and kept.records[3].temporary and kept.current == arrives
		and kept.interrupts[1].name == "refuel" and kept.group == "loop", "only the stop this server lacks may go")
	assert(#dropped.stations == 1 and dropped.stations[1] == "lost" and not dropped.skipped_empty, "a dropped stop was not reported")
end
for _, case in ipairs({{loop(), 0}, {{current = 1, records = records("lost", "gone")}, 2}}) do
	kept, dropped = Schedule.filter_for_import(case[1])
	assert(kept == case[1] and #dropped.stations == case[2] and dropped.skipped_empty == (case[2] > 0),
		"a schedule with every stop known, or none, must arrive unchanged")
end
print("PASS an unknown arrival is refused, and an arriving schedule loses only stops this server lacks")

local function copy(value)
	if type(value) ~= "table" then return value end
	local new = {}
	for key, part in pairs(value) do new[key] = copy(part) end
	return new
end
local lines = {}
local ship_env = setmetatable({log = function(line) lines[#lines + 1] = line end, require = function()
	return {encode_json_compat = function(value) return value end, json_to_table_compat = copy}
end}, {__index = _G})
local Ship = assert(loadfile(root .. "utils/platform-schedule.lua", "t", ship_env))()
local function ship(held)
	local schedule = setmetatable({get_records = function() return held.records end, get_interrupts = function() return held.interrupts end},
		{__index = function(_, key)
			if held.unread == key then error("injected " .. key .. " failure") end
			return held[key]
		end})
	return {valid = true, get_schedule = function() return schedule end}
end
local function flight()
	return {current = 2, records = {{station = "nauvis", wait_conditions = {{type = "time", ticks = 60}}}, {station = "vulcanus", wait_conditions = {}}},
		interrupts = {{name = "refuel", targets = {{station = "nauvis"}}}}}
end
assert(Ship.capture(ship(flight())).current == 2)
for _, current in ipairs({"unread", 0, "2"}) do
	local held = flight()
	if current == "unread" then held.unread = "current" else held.current = current end
	local captured, reason = Ship.capture(ship(held))
	assert(not captured and reason == "The current stop could not be read. The server log gives the reason.",
		"a stop nobody could read was sent as the first one")
	assert(current ~= "unread" or lines[#lines]:find("injected current failure", 1, true), "the reason did not reach the log")
	local sent = flight()
	sent.current = current ~= "unread" and current or nil
	assert(not Ship.validate_transfer_payload(sent), "a transfer without a current stop was accepted")
end
assert(Ship.validate_transfer_payload(flight()))
assert(not Ship.check(ship(flight()), flight()), "a schedule that arrived was refused")
local changes = {
	["current stop: original 2, copy 1"] = function(held) held.current = 1 end,
	["list of stops"] = function(held) held.records[1].wait_conditions[1].ticks = 61 end,
	["list of stops."] = function(held) held.records[3] = {station = "gleba"} end,
	["interrupts"] = function(held) held.interrupts = {} end,
	["group: original none, copy other"] = function(held) held.group = "other" end,
}
for text, change in pairs(changes) do
	local held = flight()
	change(held)
	local detail, unknown = Ship.check(ship(held), flight())
	assert(detail and detail:find("flight schedule of the copy differs in its " .. text, 1, true) and not unknown, text .. ": " .. tostring(detail))
	detail = Ship.check(ship(flight()), held)
	assert(detail, "a schedule the copy lacks was approved: " .. text)
end
lines = {}
local broken = flight()
broken.unread = "current"
local detail, unknown = Ship.check(ship(broken), flight())
assert(detail == "The flight schedule of the copy could not be read. The server log gives the reason." and unknown)
assert(lines[1]:find("injected current failure", 1, true), "the reason did not reach the log")
detail, unknown = Ship.check(ship(flight()), nil)
assert(detail and unknown, "a ship without a saved schedule was approved")
print("PASS the schedule on the copy is what the import meant to write, and a stop that cannot be read is unknown")

env.storage.surface_export_config = nil
assert(Gateway.is_active_gateway(HUB) and not Gateway.is_active_gateway("surfexp_gateway_1"), "only the Gateway is open before the first config push")
env.storage.surface_export_config = {active_gateways = {}}
assert(not Gateway.is_active_gateway(HUB), "the controller's list decides which gateway locations are open")
print("PASS gateway locations the controller does not list stay locked")

local shown, removed = {}, {}
local player = {add_custom_alert = function(entity, icon, message, on_map) shown[#shown + 1] = {entity = entity, icon = icon, message = message, on_map = on_map} end,
	remove_alert = function(filter) removed[#removed + 1] = filter end}
local hub_entity = {valid = true}
local held_platform = {valid = true, index = 5, name = "Hauler", paused = true, state = 8, hub = hub_entity}
local alert_force = {name = "player", connected_players = {player}, platforms = {[5] = held_platform}}
held_platform.force = alert_force
local alert_env = setmetatable({storage = {}, game = {forces = {player = alert_force}}, log = function() end,
	serpent = {line = function() return "" end},
	defines = {alert_type = {custom = 99}, space_platform_state = states}}, {__index = _G})
local RouteAlerts = assert(loadfile(root .. "core/route-alerts.lua", "t", alert_env))()
RouteAlerts.raise(held_platform, "held", "vulcanus", "fact2 is offline")
assert(#shown == 1 and shown[1].entity == hub_entity and shown[1].icon.name == "vulcanus", "a route hold raises an alert on the platform's hub for its planet")
held_platform.paused = false
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) == nil, "the alert clears once the platform moves again")
RouteAlerts.raise(held_platform, "no_path", "vulcanus", "cannot reach")
held_platform.state = states.no_path
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) ~= nil, "an unreachable stop keeps its alert while the platform has no path")
local without_path = held_platform.state
held_platform.state, alert_env.storage.locked_platforms = states.paused, {[held_platform.index] = {}}
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) ~= nil, "a lock pauses the ship, which does not give it a path")
held_platform.state, alert_env.storage.locked_platforms = without_path, nil
held_platform.name = "Replacement"
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) == nil, "a reused platform index does not inherit another platform's alert")
held_platform.name = "Hauler"
held_platform.paused, held_platform.state = true, states.paused
RouteAlerts.raise(held_platform, "stopped", "vulcanus", "the transfer stopped")
assert(RouteAlerts.icon(held_platform, "stopped") == "vulcanus" and RouteAlerts.icon(held_platform, "held") == nil
	and RouteAlerts.held_icon(held_platform) == nil and RouteAlerts.kind(held_platform) == "stopped", "a stopped transfer's alert is not a hold")
print("PASS route holds raise map alerts on the hub and clear when the platform moves")

local sent = {}
RouteAlerts.sender = function(payload) sent[#sent + 1] = payload end
RouteAlerts.raise(held_platform, "held", "vulcanus", "fact2 is offline")
assert(#sent == 1 and sent[1].active == true and sent[1].key == "player:5" and sent[1].platform_name == "Hauler" and sent[1].icon == "vulcanus",
	"a raised alert is relayed so every server hears about it")
held_platform.paused = false
RouteAlerts.refresh()
assert(#sent == 2 and sent[2].active == false, "a cleared alert is relayed as cleared")
RouteAlerts.sender = nil

local character = {valid = true}
player.character = character
local printed_remote = {}
alert_force.print = function(message) printed_remote[#printed_remote + 1] = message end
alert_env.prototypes = {space_location = {vulcanus = {}, surfexp_gateway_hub = {}}}
alert_env.game.tick = 100
shown = {}
RouteAlerts.receive({key = "player:9", platformName = "Barge", forceName = "player", icon = "vulcanus",
	active = true, reason = "cannot reach", sourceInstanceId = 22, sourceName = "Forge"})
assert(#shown == 1 and shown[1].entity == character and shown[1].message[4] == "Forge", "another server's alert shows natively and names that server")
assert(#printed_remote == 1 and printed_remote[1][7] == "surfexp_route_" and printed_remote[1][8] == "22", "the first sighting prints one chat line with a GPS link")
alert_env.game.tick = 100 + RouteAlerts.REMOTE_EXPIRY_TICKS + 1
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_remote_route_alerts) == nil, "an alert whose server stopped announcing it expires")
alert_env.game.tick = 200
RouteAlerts.receive({key = "player:9", platformName = "Barge", forceName = "player", icon = "vulcanus",
	active = true, reason = "cannot reach", sourceInstanceId = 22, sourceName = "Forge"})
local before = #removed
RouteAlerts.receive({key = "player:9", platformName = "Barge", forceName = "player", icon = "vulcanus",
	active = false, sourceInstanceId = 22, sourceName = "Forge"})
assert(next(alert_env.storage.surface_export_remote_route_alerts) == nil and #removed > before, "a relayed clear removes the alert everywhere")
print("PASS route alerts are relayed to every server, shown natively there with a GPS link to the platform's server, and clear or expire")

local connects, notices = {}, {}
local clicker = {name = "tester", connect_to_server = function(options) connects[#connects + 1] = options end,
	print = function(message) notices[#notices + 1] = message end}
local allowed = false
local function is_allowed() return allowed end
local function target_for(id) return id == 22 and {address = "host:22", instanceName = "Forge"} or nil end
assert(RouteAlerts.connect_from_gps(clicker, "nauvis", is_allowed, target_for) == "ignored" and #notices == 0, "ordinary GPS links are left alone")
assert(RouteAlerts.connect_from_gps(clicker, "surfexp_route_22", is_allowed, target_for) == "refused" and #connects == 0,
	"a player without Teleport permission cannot switch servers from an alert link")
allowed = true
assert(RouteAlerts.connect_from_gps(clicker, "surfexp_route_22", is_allowed, target_for) == "connected"
	and connects[1].address == "host:22" and connects[1].name == "Forge", "a permitted player gets the connect prompt for the alert's server")
print("PASS alert links open the connect prompt only for players allowed to teleport")
