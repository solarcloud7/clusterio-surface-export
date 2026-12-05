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
assert(Gateway.is_gateway(HUB) and not Gateway.is_gateway("nauvis") and not Gateway.is_gateway(nil))
assert(not Gateway.is_gateway("surfexp_gateway_1"), "a gateway name that is not a location here is not a gateway")
assert(Gateway.location_label(HUB) == locations[HUB].localised_name and Gateway.location_label("gone") == "gone")
assert(Gateway.find_target(44).instanceName == "Omega" and Gateway.find_target(99) == nil, "alert links find a server by instance id")
print("PASS the Gateway is the only gateway location and its servers are found by instance id")

local function records(...)
	local list = {}
	for i, station in ipairs({...}) do list[i] = {station = station} end
	return list
end
local function loop() return {current = 1, records = records(HUB, "nauvis", "vulcanus"), interrupts = {{name = "refuel"}}, group = "loop"} end
local routed, arrival = Gateway.route_schedule(HUB, loop())
assert(arrival == false and #routed.records == 2 and routed.records[1].station == "nauvis" and routed.current == 1,
	"a transfer that names no route stop drops its Gateway stops")
assert(routed.interrupts[1].name == "refuel" and routed.group == "loop")
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus", HUB, "nauvis")}, "gone-planet")
assert(arrival == false and #routed.records == 2 and routed.records[1].station == "vulcanus", "a route stop that is not a location here is ignored")
routed, arrival = Gateway.route_schedule(HUB, loop(), HUB)
assert(arrival == false and #routed.records == 2, "a route stop that is the Gateway is not a planet arrival")
local lone = {current = 1, records = records(HUB)}
routed, arrival = Gateway.route_schedule(HUB, lone)
assert(arrival == false and routed == lone, "a Gateway-only schedule is kept")
local untouched = loop()
routed, arrival = Gateway.route_schedule(nil, untouched, "vulcanus")
assert(arrival == false and routed == untouched, "a transfer that does not park at a gateway keeps its schedule")
routed, arrival = Gateway.route_schedule("nauvis", untouched, "vulcanus")
assert(arrival == false and routed == untouched, "a planet park keeps its schedule")
assert(Gateway.can_resume({current = 2, records = records("nauvis", "vulcanus")}), "a schedule with a current stop resumes")
assert(not Gateway.can_resume({current = 3, records = records("nauvis")}) and not Gateway.can_resume(nil), "a schedule without a current stop does not")
assert(Gateway.arrival_park(nil, HUB) == HUB)
assert(Gateway.arrival_park(nil, "nauvis") == nil and Gateway.arrival_park(nil, "surfexp_gateway_2") == nil,
	"a gateway target that is not a gateway here is ignored")
assert(Gateway.arrival_park(nil, nil) == nil)
assert(Gateway.arrival_park("vulcanus", HUB) == "vulcanus", "an explicit park request wins")
locations.surfexp_gateway_2 = {}
assert(Gateway.arrival_park(nil, "surfexp_gateway_2") == HUB and Gateway.arrival_park("surfexp_gateway_2", nil) == HUB,
	"a gateway location other than the Gateway, as gateway mod 0.7.11 still defines, arrives at the Gateway")
local hub_location = locations[HUB]
locations[HUB] = nil
assert(Gateway.arrival_park(nil, "surfexp_gateway_2") == nil, "without a Gateway there is nowhere to arrive")
locations[HUB], locations.surfexp_gateway_2 = hub_location, nil
print("PASS an arrival parks at the Gateway and a transfer without a route stop drops its Gateway stops")

env.storage.surface_export_config = nil
assert(Gateway.is_active_gateway(HUB) and not Gateway.is_active_gateway("surfexp_gateway_1"), "only the Gateway is open before the first config push")
env.storage.surface_export_config = {active_gateways = {HUB}}
assert(Gateway.is_active_gateway(HUB) and not Gateway.is_active_gateway("surfexp_gateway_1"))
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
assert(#shown == 1 and shown[1].entity == hub_entity and shown[1].icon.type == "space-location" and shown[1].icon.name == "vulcanus" and shown[1].on_map)
RouteAlerts.refresh()
assert(#shown == 2 and removed[#removed].type == 99, "a held alert is re-shown while the platform stays paused")
held_platform.paused = false
RouteAlerts.refresh()
assert(#shown == 2 and next(alert_env.storage.surface_export_route_alerts) == nil, "the alert clears once the platform moves again")
RouteAlerts.raise(held_platform, "no_path", "vulcanus", "cannot reach")
held_platform.state = states.no_path
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) ~= nil, "an unreachable stop keeps its alert while the platform has no path")
held_platform.name = "Replacement"
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) == nil, "a reused platform index does not inherit another platform's alert")
held_platform.name = "Hauler"
RouteAlerts.raise(held_platform, "no_path", "vulcanus", "cannot reach")
held_platform.scheduled_for_deletion = 5000
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) == nil, "a platform scheduled for deletion no longer holds an alert")
held_platform.scheduled_for_deletion = 0
held_platform.paused, held_platform.state = true, states.paused
RouteAlerts.raise(held_platform, "stopped", "vulcanus", "the transfer stopped")
assert(RouteAlerts.icon(held_platform, "stopped") == "vulcanus" and RouteAlerts.icon(held_platform, "held") == nil
	and RouteAlerts.held_icon(held_platform) == nil and RouteAlerts.kind(held_platform) == "stopped", "a stopped transfer's alert is not a hold")
RouteAlerts.refresh()
assert(RouteAlerts.icon(held_platform, "stopped") == "vulcanus", "a stopped transfer's alert stays while the platform is paused")
held_platform.paused = false
RouteAlerts.refresh()
assert(next(alert_env.storage.surface_export_route_alerts) == nil, "a stopped transfer's alert clears once the platform moves again")
print("PASS route holds raise map alerts on the hub, refresh while they apply and clear when the platform moves")

local sent = {}
RouteAlerts.sender = function(payload) sent[#sent + 1] = payload end
held_platform.name, held_platform.paused, held_platform.state = "Hauler", true, states.paused
RouteAlerts.raise(held_platform, "held", "vulcanus", "fact2 is offline")
assert(#sent == 1 and sent[1].active == true and sent[1].key == "player:5" and sent[1].platform_name == "Hauler" and sent[1].icon == "vulcanus",
	"a raised alert is relayed so every server hears about it")
RouteAlerts.refresh()
assert(#sent == 2 and sent[2].active == true, "an alert that still applies is re-announced as a keep-alive")
held_platform.paused = false
RouteAlerts.refresh()
assert(#sent == 3 and sent[3].active == false, "a cleared alert is relayed as cleared")
RouteAlerts.raise(held_platform, "held", "vulcanus", "offline")
held_platform.valid = false
RouteAlerts.refresh()
assert(sent[#sent].active == false, "a deleted platform's alert is relayed as cleared")
held_platform.valid = true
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
assert(#shown == 1 and shown[1].entity == character and shown[1].on_map == false and shown[1].message[4] == "Forge",
	"another server's alert shows natively, pinned to the player with no map marker")
assert(#printed_remote == 1 and printed_remote[1][7] == "surfexp_route_" and printed_remote[1][8] == "22", "the first sighting prints one chat line with a GPS link")
RouteAlerts.receive({key = "player:9", platformName = "Barge", forceName = "player", icon = "gone-planet",
	active = true, reason = "cannot reach", sourceInstanceId = 22, sourceName = "Forge"})
assert(#printed_remote == 1 and shown[#shown].icon.name == "surfexp_gateway_hub", "keep-alives do not repeat the chat line; unknown icons fall back to the hub")
assert(RouteAlerts.server_from_gps("surfexp_route_22") == 22 and RouteAlerts.server_from_gps("nauvis") == nil)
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
assert(RouteAlerts.connect_from_gps(clicker, "surfexp_route_99", is_allowed, target_for) == "unreachable" and #connects == 0)
assert(RouteAlerts.connect_from_gps(clicker, "surfexp_route_22", is_allowed, target_for) == "connected"
	and connects[1].address == "host:22" and connects[1].name == "Forge", "a permitted player gets the connect prompt for the alert's server")
print("PASS alert links open the connect prompt only for players allowed to teleport")
