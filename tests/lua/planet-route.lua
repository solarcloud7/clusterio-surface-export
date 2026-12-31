local root = "docker/seed-data/external_plugins/surface_export/module/"
local states = {waiting_at_station = 7, on_the_path = 3, paused = 8, no_path = 6}
local HUB = "surfexp_gateway_hub"
local locations = {[HUB] = {localised_name = "Gateway"}, nauvis = {localised_name = "Nauvis"}, vulcanus = {localised_name = "Vulcanus"},
	fulgora = {localised_name = "Fulgora"}, gleba = {localised_name = "Gleba"}, aquilo = {localised_name = "Aquilo"},
	surfexp_gateway_1 = {}}
local disabled = {vulcanus = true, fulgora = true, gleba = true, aquilo = true}
local researched = {vulcanus = true, fulgora = true, gleba = true}
local alerts, cleared, held_icons, stopped_icons = {}, {}, {}, {}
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
				if kind == "held" then held_icons[p], stopped_icons[p] = icon, nil end
				if kind == "stopped" then held_icons[p], stopped_icons[p] = nil, icon end
			end,
			clear = function(p) cleared[#cleared + 1] = p held_icons[p] = nil stopped_icons[p] = nil end,
			held_icon = function(p) return held_icons[p] end,
			icon = function(p, kind) return (kind == "held" and held_icons or kind == "stopped" and stopped_icons or {})[p] end,
			kind = function(p) return held_icons[p] and "held" or stopped_icons[p] and "stopped" or nil end,
		}
	end
	if name:find("game-utils", 1, true) then
		local function pcall_warn(context, fn)
			local ok, err = pcall(fn)
			if not ok then env.warnings[#env.warnings + 1] = context .. ": " .. tostring(err) end
		end
		return {pcall_warn = pcall_warn, pcall_warn_limited = pcall_warn}
	end
	if name:find("platform-schedule", 1, true) then return assert(loadfile(root .. "utils/platform-schedule.lua", "t", env))() end
	if name:find("surface-lock", 1, true) then
		local lock_env
		lock_env = setmetatable({require = function(sub)
			if sub:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", lock_env))() end
			if sub:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", lock_env))() end
			return {}
		end}, {__index = env})
		local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", lock_env))()
		lock.destination_hold_owns_surface = function(_, p) return p.held == true end
		lock.is_locked = function(index) return index == 99 or env.locked_now[index] == true end
		return lock
	end
	if name:find("platform-identity", 1, true) then return function(p) return p.uid end end
	if name:find("transfer-receipts", 1, true) then
		return {get = function(kind, id) return kind == "source_deleted" and env.receipts[id] or nil end}
	end
	return {}
end
env.locked_now, env.receipts, env.warnings = {}, {}, {}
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

assert(Route.resolve(force, {station = "vulcanus", temporary = true}) == nil, "a temporary stop is not routed")
configure(true, server(4, "Delta", true, {"vulcanus"}))
local planet, target, reason = Route.resolve(force, {station = "vulcanus"})
assert(target == nil and reason == "more than one server has this planet; stop at the Gateway and choose one")
local picker = platform("nauvis", {"vulcanus"}, 1)
picker.uid = "pick-uid"
assert(Route.pick(picker, "vulcanus", 4) == true)
planet, target, reason = Route.resolve(force, {station = "vulcanus"}, picker)
assert(planet == "vulcanus" and target and target.instanceId == 4 and reason == nil, "a stop with a pick resolves to the picked server")
assert(Route.pick(picker, "vulcanus", 9) == true)
planet, target, reason = Route.resolve(force, {station = "vulcanus"}, picker)
assert(target == nil and reason == "the server chosen for this stop is not linked", "a pick that is not linked is refused")
env.storage.surface_export_route_picks = nil
disabled.nauvis = true
planet, target, reason = Route.resolve(force, {station = "nauvis"})
assert(planet == "nauvis" and target == nil and reason == "no server has this planet")
env.storage.surface_export_config = nil
planet, target, reason = Route.resolve(force, {station = "nauvis"})
assert(planet == "nauvis" and target == nil and reason == "the Gateway has not received its server list yet", "before any server list arrives the reason says so")
disabled.nauvis = nil
configure(true)
print("PASS a stop on several servers, a picked server and a planet no server has resolve as the route says")

local waiting = platform("nauvis", {"nauvis", "vulcanus", "gleba"}, 2)
assert(Route.on_no_path(waiting) == true)
assert(#waiting.records == 4 and waiting.records[2].station == HUB and waiting.records[2].temporary == true and waiting.records[3].station == "vulcanus",
	"the Gateway stop is inserted directly before the planet")
assert(waiting.schedule.current == 2, "the platform is pointed at the inserted stop")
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
env.storage.surface_export_config = {gateways = {[HUB] = {targets = {server(3, "Gamma", true, {"fulgora", "gleba"}), server(5, "Omega", true, {"aquilo"})}, unlinkedPlanets = {"vulcanus"}}}}
local cut_off = platform("nauvis", {"vulcanus"}, 1)
assert(Route.on_no_path(cut_off) == true and #cut_off.records == 1 and alerts[5].kind == "no_path" and alerts[5].reason[5] == "no linked server has this planet",
	"a planet only an unlinked server has says so")
configure(true)
print("PASS no path to another server's planet detours through the Gateway; unresearched, offline, unlinked and no Gateway stay put with a reason")

local calls = {}
local function start(result)
	return function(p, force_name, gateway_name, to, initiator, route_stop)
		calls[#calls + 1] = {paused = p.paused, force_name = force_name, gateway_name = gateway_name, target = to, initiator = initiator, route_stop = route_stop}
		return result
	end
end
local arriving = platform(HUB, {"nauvis", {station = HUB, temporary = true}, "vulcanus"}, 2, states.waiting_at_station)
assert(Route.on_arrival(arriving, start({started = true})) == true)
assert(#calls == 1 and calls[1].paused == true, "the platform is paused before the transfer starts")
assert(calls[1].target.instanceId == 2 and calls[1].gateway_name == HUB and calls[1].force_name == "player" and calls[1].initiator == nil)
assert(calls[1].route_stop == "vulcanus" and cleared[#cleared] == arriving, "the transfer carries the planet the platform is heading for")

for _, case in ipairs({
	platform(HUB, {{station = HUB}, "vulcanus"}, 1, states.waiting_at_station),
	platform("nauvis", {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station),
	platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.on_the_path),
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
local locked_waiting = platform("nauvis", {"vulcanus"}, 1)
locked_waiting.index = 99
local locked_held = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.paused)
locked_held.index, locked_held.paused = 99, true
held_icons[locked_held] = "vulcanus"
force.platforms = {stuck, elsewhere, late, manual, locked_waiting, locked_held}
configure(false)
Route.recheck()
assert(#stuck.records == 1 and late.paused == true, "nothing moves while the server is still offline")
configure(true)
Route.recheck()
assert(#stuck.records == 2 and stuck.records[1].station == HUB, "a waiting platform leaves when its server is back")
assert(late.paused == false, "a platform held at the Gateway is released when its server is back")
assert(#locked_waiting.records == 1 and locked_held.paused == true, "a recheck leaves platforms locked for a transfer alone")
assert(manual.paused == true and elsewhere.paused == false and #elsewhere.records == 1, "platforms the route did not hold are left alone")
print("PASS a recheck releases platforms that were waiting on a server")

local function records(...)
	local list = {}
	for i, station in ipairs({...}) do list[i] = {station = station} end
	return list
end
do
	local unavailable, heading, blocked = Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus", "gleba")}, "vulcanus")
	assert(heading == true and blocked == "vulcanus" and unavailable.current == 1, "a server whose running policy does not have the planet names it so the arrival is held")
end
disabled.vulcanus = nil
local routed, arrival = Gateway.route_schedule(HUB, {current = 2, records = records("nauvis", HUB, "vulcanus", "gleba")}, "vulcanus")
assert(arrival == true and select(3, Gateway.route_schedule(HUB, {current = 1, records = records("vulcanus")}, "vulcanus")) == nil, "a planet this server has is not held")
assert(arrival == true and #routed.records == 3 and routed.current == 2 and routed.records[2].station == "vulcanus", "the arriving platform continues at the planet it was heading for")
routed, arrival = Gateway.route_schedule(HUB, {current = 1, records = records("gleba", "vulcanus")}, "vulcanus")
assert(arrival == false and routed.current == 1, "a platform not heading for the named planet does not resume")
print("PASS a planet-route arrival drops the Gateway stop and resumes at the planet")

disabled.vulcanus = true
configure(true)
env.game.forces = {player = force}
env.storage.surface_export_route_transfers = nil
local function at_gateway(index)
	local p = platform(HUB, {{station = HUB, temporary = true}, "vulcanus"}, 1, states.waiting_at_station)
	p.index, p.uid = index, "uid:" .. index
	force.platforms[index] = p
	return p
end
local function last_reason() return table.concat(alerts[#alerts].reason, "", 2) end
force.platforms = {}

local ship = at_gateway(7)
assert(Route.on_arrival(ship, start({started = true, job_id = "job-7"})) == true)
env.locked_now[7] = true
before = #alerts
Route.watch_transfers()
assert(#alerts == before, "a platform still locked for its transfer raises nothing")
env.locked_now[7] = nil
ship.held = true
Route.watch_transfers()
assert(#alerts == before, "a platform owned by a destination hold raises nothing")
ship.held = nil
Route.watch_transfers()
assert(#alerts == before + 1 and alerts[#alerts].kind == "stopped" and alerts[#alerts].icon == "vulcanus" and alerts[#alerts].platform == ship,
	"a released route transfer holds the platform with an alert for its planet")
assert(last_reason() == "holding at the Gateway for Vulcanus: the transfer stopped and the platform was put back; unpause it to try again")
local reply = Route.transfer_failed("job-7", "Instance is reconciling its loaded save; retry after recovery completes")
assert(reply.success and reply.tracked and #alerts == before + 2 and alerts[#alerts].kind == "stopped" and alerts[#alerts].icon == "vulcanus")
assert(last_reason() == "holding at the Gateway for Vulcanus: the transfer stopped and the platform was put back (Instance is reconciling its loaded save; retry after recovery completes); unpause it to try again",
	"the failure text that arrives after the release is added to the alert")
local starts = #calls
Route.recheck()
assert(ship.paused == true and #calls == starts and stopped_icons[ship] == "vulcanus",
	"a recheck leaves a platform whose transfer stopped paused and starts nothing, even with its server online")
print("PASS a route transfer that stops after it started holds the platform with an alert naming the planet and the failure, until the player unpauses it")

local overtaken = at_gateway(16)
Route.on_arrival(overtaken, start({started = true, job_id = "job-16"}))
env.require("route-alerts").raise(overtaken, "held", "vulcanus", {"", "holding"})
before = #alerts
Route.watch_transfers()
assert(#alerts == before and held_icons[overtaken] == "vulcanus", "a watched transfer does not overwrite another kind of alert on the platform")
print("PASS a stopped transfer never replaces a hold raised after it")

local throwing = at_gateway(17)
Route.on_arrival(throwing, start({started = true, job_id = "job-17"}))
setmetatable(throwing, {__index = function(_, field) if field == "scheduled_for_deletion" then error("injected read failure") end end})
local healthy = at_gateway(18)
Route.on_arrival(healthy, start({started = true, job_id = "job-18"}))
before = #alerts
Route.watch_transfers()
assert(#alerts == before + 1 and alerts[#alerts].platform == healthy, "one failing record does not stop the others")
setmetatable(throwing, nil)
env.storage.surface_export_route_transfers["player:17"] = nil
env.storage.surface_export_route_transfers["player:18"] = nil
print("PASS each watched transfer is settled on its own")

local early = at_gateway(8)
Route.on_arrival(early, start({started = true, job_id = "job-8"}))
env.locked_now[8] = true
before = #alerts
reply = Route.transfer_failed("job-8", "refused by the destination")
assert(reply.success and reply.tracked and #alerts == before, "failure text for a platform that is still locked raises nothing yet")
reply = Route.transfer_failed("job-unknown", "refused")
assert(reply.success and reply.tracked == false, "failure text for a transfer the route did not start changes nothing")
env.locked_now[8] = nil
Route.watch_transfers()
assert(#alerts == before + 1 and last_reason():find("(refused by the destination)", 1, true), "the failure text is shown when the platform is put back")
print("PASS failure text that arrives before the release is shown when the platform is put back")

local census = at_gateway(9)
Route.on_arrival(census, start({started = true, job_id = "job-9"}))
env.storage.async_job_results = {["job-9"] = {status = "failed", error = "source_census_mismatch"}}
Route.watch_transfers()
assert(last_reason():find("(source_census_mismatch)", 1, true), "the job's own failure is shown when no other text arrived")
env.storage.async_job_results = nil
print("PASS a failure recorded by the export job is shown")

before = #alerts
local delivered = at_gateway(10)
Route.on_arrival(delivered, start({started = true, job_id = "job-10"}))
env.receipts["job-10"] = {platform_index = 10}
local scheduled = at_gateway(11)
Route.on_arrival(scheduled, start({started = true, job_id = "job-11"}))
scheduled.scheduled_for_deletion = 600
local replaced = at_gateway(12)
Route.on_arrival(replaced, start({started = true, job_id = "job-12"}))
replaced.uid = "uid:other"
local moving = at_gateway(13)
Route.on_arrival(moving, start({started = true, job_id = "job-13"}))
moving.paused = false
Route.watch_transfers()
assert(#alerts == before, "a delivered, deleted, replaced or moving platform raises nothing")
print("PASS a transfer that completed, or a platform that changed, is not reported as stopped")
