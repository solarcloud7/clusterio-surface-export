local root = "docker/seed-data/external_plugins/surface_export/module/"
local states = {waiting_at_station = 7, on_the_path = 3, paused = 8, no_path = 6}
local HUB = "surfexp_gateway_hub"
local locations = {[HUB] = {localised_name = "Gateway"}, nauvis = {localised_name = "Nauvis"}, vulcanus = {localised_name = "Vulcanus"},
	fulgora = {localised_name = "Fulgora"}, gleba = {localised_name = "Gleba"}, aquilo = {localised_name = "Aquilo"},
	surfexp_gateway_1 = {}}
local disabled = {vulcanus = true, fulgora = true, gleba = true, aquilo = true}
local researched = {vulcanus = true, fulgora = true, gleba = true}
local alerts, cleared, held_icons = {}, {}, {}
local env = setmetatable({defines = {space_platform_state = states}, prototypes = {space_location = locations},
	storage = {}, log = function() end,
	game = {planets = {nauvis = {}, vulcanus = {}, fulgora = {}, gleba = {}, aquilo = {}}, forces = {}}}, {__index = _G})
env.require = function(name)
	if name:find("core/gateway", 1, true) then return env.Gateway end
	if name:find("planet-policy", 1, true) then
		return {is_disabled = function(planet) return disabled[planet] == true end,
			available_elsewhere = function(_, planet) return researched[planet] == true end}
	end
	if name:find("route-alerts", 1, true) then
		return {
			raise = function(p, kind, icon, reason)
				alerts[#alerts + 1] = {platform = p, kind = kind, icon = icon, reason = reason}
				if kind == "held" then held_icons[p] = icon end
			end,
			clear = function(p) cleared[#cleared + 1] = p held_icons[p] = nil end,
			held_icon = function(p) return held_icons[p] end,
		}
	end
	if name:find("surface-lock", 1, true) then
		return {destination_hold_owns_surface = function(_, p) return p.held == true end, is_locked = function(index) return index == 99 end}
	end
	return {}
end
env.Gateway = assert(loadfile(root .. "core/gateway.lua", "t", env))()
local Gateway = env.Gateway
local Route = assert(loadfile(root .. "core/planet-route.lua", "t", env))()

local function server(id, name, online, planets)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online, planets = planets}
end
local function configure(beta_online, extra)
	local targets = {server(2, "Beta", beta_online, {"vulcanus"}), server(3, "Gamma", true, {"fulgora", "gleba"}), server(5, "Omega", true, {"aquilo"})}
	if extra then targets[#targets + 1] = extra end
	env.storage.surface_export_config = {gateways = {[HUB] = {targets = targets}}}
end
configure(true)

local hub_unlocked, locked_here = true, {}
local force = {name = "player", index = 1, is_space_location_unlocked = function(name) return not locked_here[name] and (name ~= HUB or hub_unlocked) end, platforms = {}}
env.game.forces = {force}
local function platform(location, stations, current, state)
	local p = {valid = true, name = "Hauler", index = 1, paused = false, state = state or states.no_path, space_location = location and {name = location}, force = force}
	p.records = {}
	for i, station in ipairs(stations) do p.records[i] = type(station) == "table" and station or {station = station} end
	p.schedule = {current = current, calls = {}}
	p.schedule.get_record = function(position) return p.records[position.schedule_index] end
	p.schedule.add_record = function(data)
		table.insert(p.records, data.index.schedule_index, {station = data.station, temporary = data.temporary})
		p.schedule.current = p.schedule.current + 1
		p.schedule.calls[#p.schedule.calls + 1] = "add"
	end
	p.schedule.go_to_station = function(index)
		p.schedule.current = index
		p.schedule.calls[#p.schedule.calls + 1] = "go " .. index
	end
	p.get_schedule = function() return p.schedule end
	return p
end

assert(#Route.owners("vulcanus") == 1 and Route.owners("vulcanus")[1].instanceName == "Beta")
assert(#Route.owners("gleba") == 1 and #Route.owners("nauvis") == 0 and #Route.owners("missing") == 0)
env.storage.surface_export_config = nil
assert(#Route.owners("vulcanus") == 0, "no configuration means no known owners")
configure(true)
print("PASS a planet's owners come from the Gateway's server list")

local planet, target, reason = Route.resolve(force, {station = "vulcanus"})
assert(planet == "vulcanus" and target.instanceId == 2 and reason == nil)
assert(Route.resolve(force, {station = "nauvis"}) == nil, "a planet this server has is not routed")
assert(Route.resolve(force, {station = "vulcanus", temporary = true}) == nil, "a temporary stop is not routed")
assert(Route.resolve(force, {station = HUB}) == nil and Route.resolve(force, nil) == nil and Route.resolve(force, {station = "surfexp_gateway_1"}) == nil)
planet, target, reason = Route.resolve(force, {station = "aquilo"})
assert(planet == "aquilo" and target == nil and reason == "it is not researched")
configure(false)
planet, target, reason = Route.resolve(force, {station = "vulcanus"})
assert(planet == "vulcanus" and target == nil and reason == "Beta is offline")
configure(true, server(4, "Delta", true, {"vulcanus"}))
planet, target, reason = Route.resolve(force, {station = "vulcanus"})
assert(target == nil and reason == "more than one server has this planet")
disabled.nauvis = true
planet, target, reason = Route.resolve(force, {station = "nauvis"})
assert(planet == "nauvis" and target == nil and reason == "no server has this planet")
disabled.nauvis = nil
configure(true)
print("PASS a stop resolves to one online server that has a researched planet, or says why not")

local waiting = platform("nauvis", {"nauvis", "vulcanus", "gleba"}, 2)
assert(Route.on_no_path(waiting) == true)
assert(#waiting.records == 4 and waiting.records[2].station == HUB and waiting.records[2].temporary == true and waiting.records[3].station == "vulcanus",
	"the Gateway stop is inserted directly before the planet")
assert(waiting.schedule.current == 2 and table.concat(waiting.schedule.calls, ",") == "add,go 2", "the platform is pointed at the inserted stop")
assert(#alerts == 0)
assert(Route.on_no_path(waiting) == false and #waiting.records == 4, "a platform with no path to the inserted Gateway stop is not given another")

local own = platform("nauvis", {"nauvis"}, 1)
assert(Route.on_no_path(own) == false and #own.records == 1 and #alerts == 0, "a stop this server has keeps the engine's own handling")
local owned = platform("nauvis", {"vulcanus"}, 1)
owned.held = true
assert(Route.on_no_path(owned) == false and #owned.records == 1, "a platform owned by a destination hold is left alone")
local exporting = platform("nauvis", {"vulcanus"}, 1)
exporting.index = 99
assert(Route.on_no_path(exporting) == false and #exporting.records == 1, "a platform locked for a transfer is left alone")

local unresearched = platform("nauvis", {"aquilo"}, 1)
assert(Route.on_no_path(unresearched) == true and #unresearched.records == 1)
assert(#alerts == 1 and alerts[1].kind == "no_path" and alerts[1].icon == "aquilo" and alerts[1].reason[3] == "Aquilo" and alerts[1].reason[5] == "it is not researched")
configure(false)
local offline = platform("nauvis", {"vulcanus"}, 1)
assert(Route.on_no_path(offline) == true and #offline.records == 1 and alerts[2].reason[5] == "Beta is offline", "an offline server keeps the platform where it is")
configure(true)
hub_unlocked = false
local no_gateway = platform("nauvis", {"vulcanus"}, 1)
assert(Route.on_no_path(no_gateway) == true and #no_gateway.records == 1 and alerts[3].reason[5] == "the Gateway is not available on this server")
hub_unlocked = true
local local_stop = platform(HUB, {"nauvis"}, 1)
assert(Route.on_no_path(local_stop) == false and #alerts == 3, "no path to an unlocked planet on this server is not this route's to explain")
locked_here.nauvis = true
assert(Route.on_no_path(local_stop) == true and #local_stop.records == 1 and alerts[4].icon == "nauvis" and alerts[4].reason[5] == "it is not researched on this server",
	"a planet this server has but has not unlocked is explained")
locked_here.nauvis = nil
print("PASS no path to another server's planet detours through the Gateway; unresearched, offline and no Gateway stay put with a reason")

local calls = {}
local function start(result)
	return function(p, force_name, gateway_name, to, initiator, route_stop)
		calls[#calls + 1] = {paused = p.paused, force_name = force_name, gateway_name = gateway_name, target = to, initiator = initiator, route_stop = route_stop}
		return result
	end
end
local arriving = platform(HUB, {"nauvis", {station = HUB, temporary = true}, "vulcanus"}, 2, states.waiting_at_station)
assert(Route.reached_gateway(arriving).station == "vulcanus")
assert(Route.on_arrival(arriving, start({started = true})) == true)
assert(#calls == 1 and calls[1].paused == true, "the platform is paused before the transfer starts")
assert(calls[1].target.instanceId == 2 and calls[1].gateway_name == HUB and calls[1].force_name == "player" and calls[1].initiator == nil)
assert(calls[1].route_stop == "vulcanus", "the transfer carries the planet the platform is heading for")
assert(cleared[#cleared] == arriving)

for _, case in ipairs({
	platform(HUB, {{station = HUB}, "vulcanus"}, 1, states.waiting_at_station),
	platform(HUB, {{station = HUB, temporary = true}, "nauvis"}, 1, states.waiting_at_station),
	platform(HUB, {{station = HUB, temporary = true}}, 1, states.waiting_at_station),
	platform("nauvis", {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station),
	platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.on_the_path),
	platform(HUB, {"vulcanus", {station = HUB, temporary = true}}, 1, states.waiting_at_station),
}) do
	assert(Route.on_arrival(case, start({started = true})) == false and case.paused == false and #calls == 1,
		"only a temporary Gateway stop, reached, followed by another server's planet starts a transfer")
end
local held = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station)
held.held = true
assert(Route.on_arrival(held, start({started = true})) == false and held.paused == false and #calls == 1)
local locked = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station)
locked.index = 99
assert(Route.on_arrival(locked, start({started = true})) == false and locked.paused == false and #calls == 1,
	"a platform locked for a transfer is not paused or started again")

configure(false)
local late = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station)
local before = #alerts
assert(Route.on_arrival(late, start({started = true})) == true and late.paused == true and #calls == 1, "a server that went offline in flight holds the platform")
assert(#alerts == before + 1 and alerts[#alerts].kind == "held" and alerts[#alerts].icon == "vulcanus" and alerts[#alerts].reason[5] == "Beta is offline")
configure(true)
local refused = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station)
assert(Route.on_arrival(refused, start({started = false, start_err = "locked"})) == true and refused.paused == true and #calls == 2)
assert(alerts[#alerts].kind == "held" and alerts[#alerts].reason[5] == "locked", "a refused start holds and says why")
print("PASS arriving at the inserted Gateway stop pauses and starts one transfer to the planet's server; offline and refused hold visibly")

local stuck = platform("nauvis", {"vulcanus"}, 1)
local elsewhere = platform("nauvis", {"nauvis"}, 1, states.waiting_at_station)
local manual = platform(HUB, {"nauvis", "vulcanus"}, 1, states.paused)
manual.paused = true
local consumed = platform(HUB, {"vulcanus"}, 1, states.paused)
consumed.paused = true
held_icons[consumed] = "vulcanus"
local locked_waiting = platform("nauvis", {"vulcanus"}, 1)
locked_waiting.index = 99
local locked_held = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.paused)
locked_held.index, locked_held.paused = 99, true
held_icons[locked_held] = "vulcanus"
force.platforms = {stuck, elsewhere, late, manual, consumed, locked_waiting, locked_held}
configure(false)
Route.recheck()
assert(#stuck.records == 1 and late.paused == true, "nothing moves while the server is still offline")
configure(true)
Route.recheck()
assert(#stuck.records == 2 and stuck.records[1].station == HUB, "a waiting platform leaves when its server is back")
assert(late.paused == false, "a platform held at the Gateway is released when its server is back")
assert(consumed.paused == false, "a held platform is released by the planet it was held for, with or without the inserted stop")
assert(#locked_waiting.records == 1 and locked_held.paused == true, "a recheck leaves platforms locked for a transfer alone")
assert(manual.paused == true and elsewhere.paused == false and #elsewhere.records == 1, "platforms the route did not hold are left alone")
print("PASS a recheck releases platforms that were waiting on a server")

local function records(...)
	local list = {}
	for i, station in ipairs({...}) do list[i] = {station = station} end
	return list
end
local routed, arrival
do
	local unavailable, heading, blocked = Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus", "gleba")}, "vulcanus")
	assert(heading == true and blocked == "vulcanus" and unavailable.current == 1, "a server whose running policy does not have the planet names it so the arrival is held")
end
disabled.vulcanus = nil
routed, arrival = Gateway.route_schedule(HUB, {current = 2, records = records("nauvis", HUB, "vulcanus", "gleba"), interrupts = {{name = "refuel"}}, group = "loop"}, "vulcanus")
assert(arrival == true and select(3, Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus")}, "vulcanus")) == nil, "a planet this server has is not held")
assert(arrival == true and #routed.records == 3 and routed.current == 2 and routed.records[2].station == "vulcanus", "the arriving platform continues at the planet it was heading for")
assert(routed.interrupts[1].name == "refuel" and routed.group == "loop" and Gateway.can_resume(routed))
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus", "gleba")}, "vulcanus")
assert(arrival == true and routed.current == 1 and #routed.records == 2, "a schedule exported after the Gateway stop was removed still continues")
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records("gleba", "vulcanus")}, "vulcanus")
assert(arrival == false and routed.current == 1, "a platform not heading for the named planet does not resume")
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records(HUB)}, "vulcanus")
assert(arrival == false and #routed.records == 1, "a schedule with only the Gateway is kept")
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records(HUB, "nauvis")}, nil)
assert(arrival == false and #routed.records == 1 and routed.records[1].station == "nauvis", "a manual transfer keeps its handling")
print("PASS a planet-route arrival drops the Gateway stop and resumes at the planet")
