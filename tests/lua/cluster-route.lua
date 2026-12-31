local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local FRAME = "surfexp_cluster_route"

local function gui(parent, values)
	local element = values or {}
	element.valid, element.parent, element.style = true, parent, {name = element.style}
	element.tags = element.tags or {}
	element.name = element.name or ""
	element.children = {}
	element.add = function(spec)
		local child = gui(element, spec)
		element.children[#element.children + 1] = child
		if spec.name then element[spec.name] = child end
		return child
	end
	element.clear = function()
		for _, child in ipairs(element.children) do if child.name ~= "" then element[child.name] = nil end end
		element.children = {}
	end
	element.destroy = function()
		element.valid = false
		if parent and element.name ~= "" then parent[element.name] = nil end
	end
	return element
end
local function find(element, predicate)
	for _, child in ipairs(element.children) do
		if predicate(child) then return child end
		local nested = find(child, predicate)
		if nested then return nested end
	end
end
local function flat(caption)
	if type(caption) ~= "table" then return tostring(caption or "") end
	local parts = {}
	for _, part in ipairs(caption) do parts[#parts + 1] = flat(part) end
	return table.concat(parts)
end
local function captioned(element, text) return find(element, function(child) return flat(child.caption):find(text, 1, true) ~= nil end) end
local ADD = "surfexp_cluster_route_add_"
local function add_button(element, planet, server)
	return find(element, function(child)
		return child.name:sub(1, #ADD) == ADD and child.tags.planet == planet and (not server or child.name == ADD .. server .. "_" .. planet)
	end)
end

local locations ={[HUB] = {localised_name = {"", "Gateway"}}, nauvis = {localised_name = {"", "Nauvis"}}, vulcanus = {localised_name = {"", "Vulcanus"}},
	fulgora = {localised_name = {"", "Fulgora"}}, gleba = {localised_name = {"", "Gleba"}}, aquilo = {localised_name = {"", "Aquilo"}}, maraxsis = {localised_name = {"", "Maraxsis"}}}
local disabled = {vulcanus = true, fulgora = true, gleba = true, aquilo = true, trench = true}
local researched = {vulcanus = true, fulgora = true, gleba = true}
local locked_index, held_platform
local players = {}
local env = setmetatable({
	defines = {input_action = {add_train_station = "add-station", remove_train_station = "remove-station"}, gui_type = {entity = 1, none = 0}, relative_gui_type = {space_platform_hub_gui = "hub-gui"}, relative_gui_position = {right = "right"},
		space_platform_state = {waiting_at_station = 7, no_path = 6}},
	prototypes = {space_location = locations}, storage = {}, log = function() end,
	helpers = {is_valid_sprite_path = function(path) return path ~= "space-location/aquilo" end},
	game = {planets = {nauvis = {prototype = {}}, vulcanus = {prototype = {}}, fulgora = {prototype = {}}, gleba = {prototype = {}}, aquilo = {prototype = {}},
		maraxsis = {prototype = {}}, trench = {prototype = {hidden = true}}}, forces = {},
		get_player = function(index) return players[index] end},
}, {__index = _G})
env.require = function(name)
	if name:find("core/gateway", 1, true) then return env.Gateway end
	if name:find("planet-policy", 1, true) then
		return {is_disabled = function(planet) return disabled[planet] == true end,
			available_elsewhere = function(_, planet) return researched[planet] == true end}
	end
	if name:find("planet-route", 1, true) then return env.PlanetRoute end
	if name:find("platform-identity", 1, true) then return function(p) return p.uid end end
	if name:find("gui/gateway-transfer", 1, true) then return env.TransferGui end
	if name:find("planet-directory", 1, true) then return env.PlanetDirectory end
	if name:find("route-alerts", 1, true) then return {raise = function() end, clear = function() end, held_icon = function() end} end
	if name:find("platform-schedule", 1, true) then return assert(loadfile(root .. "utils/platform-schedule.lua", "t", env))() end
	if name:find("surface-lock", 1, true) then
		local lock_env
		lock_env = setmetatable({require = function(sub)
			if sub:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", lock_env))() end
			if sub:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", lock_env))() end
			return {}
		end}, {__index = env})
		local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", lock_env))()
		lock.is_locked = function(index) return index == locked_index end
		lock.destination_hold_owns_surface = function(_, platform) return platform == held_platform end
		return lock
	end
	return {}
end
env.TransferGui = {open = function() return true end}
env.Gateway = assert(loadfile(root .. "core/gateway.lua", "t", env))()
env.PlanetRoute = assert(loadfile(root .. "core/planet-route.lua", "t", env))()
env.PlanetDirectory = assert(loadfile(root .. "core/planet-directory.lua", "t", env))()
local Route = assert(loadfile(root .. "interfaces/gui/cluster-route.lua", "t", env))()

local function server(id, name, online, planets)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online, planets = planets}
end
local function configure(targets)
	env.storage.surface_export_config = {gateways = {[HUB] = {targets = targets}}}
end
local function default_targets()
	return {server(2, "Sigma", true, {"vulcanus"}), server(3, "Theta", false, {"fulgora"}), server(4, "Omega", true, {"gleba", "aquilo"}),
		server(5, "Kappa", true, {"gleba", "nauvis"}), {instanceId = 6, instanceName = "Old", targetGateway = HUB, online = true}}
end
configure(default_targets())

local unlocked = {nauvis = true, [HUB] = true}
local force = {name = "player", index = 1, valid = true, is_space_location_unlocked = function(name) return unlocked[name] == true end}
local other_force = {name = "enemy", index = 2}
local function platform(stations, current)
	local p = {valid = true, name = "Hauler", index = 4, uid = "hauler-uid", paused = true, force = force, surface = {}}
	p.records, p.calls = {}, {}
	for i, station in ipairs(stations) do p.records[i] = type(station) == "table" and station or {station = station} end
	p.schedule = {current = current or 1,
		get_records = function() return p.records end,
		add_record = function(data) p.records[#p.records + 1] = data p.calls[#p.calls + 1] = "add" return #p.records end,
		go_to_station = function() p.calls[#p.calls + 1] = "go" end}
	p.get_schedule = function() return p.schedule end
	p.surface.platform = p
	p.hub = {valid = true, type = "space-platform-hub", surface = p.surface}
	return p
end
local function player(opened)
	local printed = {}
	local it = {valid = true, index = 1, name = "tester", force = force, opened = opened, opened_gui_type = opened and 1 or 0,
		gui = {relative = gui(nil, {})}, printed = printed, print = function(message) printed[#printed + 1] = flat(message) end}
	players[1] = it
	return it
end

local function described(p)
	local parts = {}
	for _, row in ipairs(Route.rows(p)) do parts[#parts + 1] = row.kind .. "|" .. row.text end
	return table.concat(parts, ";")
end
local ship = platform({"nauvis", "vulcanus", "fulgora", HUB, {station = "maraxsis", temporary = true}, {station = "vulcanus", temporary = true},
	{station = HUB, temporary = true}, "vulcanus"}, 1)
assert(described(ship) == table.concat({"here|", "routed|(Sigma)", "waiting|Theta is offline", "location|", "waiting|it is not researched on this server",
	"waiting|", "detour|-> Sigma", "routed|(Sigma)"}, ";"),
	"each stop is described as the route will treat it, a temporary stop as a plain stop at its planet and a detour by the stop after it: " .. described(ship))
unlocked[HUB] = false
local gated = Route.rows(platform({"vulcanus", {station = HUB, temporary = true}, "vulcanus"}, 1))
assert(gated[1].text == "the Gateway is not available on this server" and gated[2].text == "-> Sigma",
	"with the Gateway locked a planet stop waits as the route does, and a detour is named by where its arrival sends the platform")
unlocked[HUB] = true
print("PASS each stop is described as the route will treat it")

local function offered(list)
	local parts = {}
	for _, choice in ipairs(list) do
		local names = {}
		for _, owner in ipairs(choice.servers) do names[#names + 1] = owner.name end
		parts[#parts + 1] = table.concat({choice.planet, table.concat(names, ","), choice.kind, choice.text}, "|")
	end
	return table.concat(parts, ";")
end
assert(offered(Route.choices(force)) == table.concat({"aquilo|Omega|waiting|it is not researched", "fulgora|Theta|waiting|Theta is offline",
	"gleba|Omega,Kappa|waiting|more than one server has this planet; stop at the Gateway and choose one", "nauvis|Kappa|here|", "vulcanus|Sigma|routed|(Sigma)"}, ";"),
	"every planet another server has is offered with the route's verdict: " .. offered(Route.choices(force)))
configure({server(8, "Deep", true, {"trench", "nauvis"}), server(2, "Sigma", true, {"vulcanus"})})
assert(offered(Route.choices(force)) == "nauvis|Deep|here|;vulcanus|Sigma|routed|(Sigma)", "a hidden planet another server lists is not offered")
configure(default_targets())
print("PASS the panel offers every planet another server has, with the route's verdict")

ship = platform({"nauvis"}, 1)
local who = player(ship.hub)
ship.force = other_force
local ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "open a platform hub first" and #ship.records == 1, "another force's platform cannot be edited")
ship.force = force
locked_index = ship.index
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "this platform is being transferred" and #ship.records == 1, "a locked platform's schedule is not edited")
locked_index = nil
held_platform = ship
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "this platform is being transferred" and #ship.records == 1, "a platform owned by a destination hold is not edited")
held_platform = nil
ok, reason = Route.add(who, "gleba")
assert(not ok and reason == "no server offers that planet" and #ship.records == 1, "a planet two servers have needs the server that was clicked")
ok = Route.add(who, "vulcanus")
assert(ok and #ship.records == 2 and ship.records[2].station == "vulcanus" and ship.records[2].temporary == nil and ship.records[2].index == nil
	and table.concat(ship.calls, ",") == "add" and ship.paused == true, "the stop is appended as a plain record and the platform is neither unpaused nor redirected")
ok = Route.add(who, "gleba", "4")
assert(ok and ship.records[3].station == "gleba" and env.PlanetRoute.picked(ship, "gleba") == "4", "the clicked server is kept for the platform and planet")
ok = Route.add(who, "nauvis", "5")
assert(ok and ship.records[4].station == HUB and ship.records[4].temporary == nil and ship.records[5].station == "nauvis" and
	env.PlanetRoute.picked(ship, "nauvis") == "5", "a planet this server also has is added behind a Gateway stop")
local picked_rows = Route.rows(ship)
assert(picked_rows[4].kind == "detour" and picked_rows[4].text == "-> Kappa" and picked_rows[5].kind == "routed" and picked_rows[5].text == "(Kappa)",
	"the Gateway stop and the planet behind it name the clicked server: " .. picked_rows[4].text .. " " .. picked_rows[5].text)
ship.uid = nil
ok, reason = Route.add(who, "nauvis", "5")
assert(not ok and reason == "this platform cannot keep a server choice yet" and #ship.records == 5, "a platform without an identity keeps no choice and gets no stop")
ship.uid = "hauler-uid"
env.storage.surface_export_route_picks = nil

local denied_actions = {}
who.permission_group = {allows_action = function(action) return not denied_actions[action] end}
denied_actions["remove-station"] = true
assert(Route.may_edit(who), "a group that allows adding a station may add a stop")
denied_actions["add-station"] = true
local before = #ship.records
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "your permission group cannot edit schedules" and #ship.records == before, "a group that denies adding a station cannot add a stop")
who.permission_group = nil
assert(Route.may_edit(who), "a player in no group may add a stop")
print("PASS a stop is added on the clicked server only to the player's own platform, never to one a transfer owns or for a group that may not edit schedules")

ship = platform({"nauvis", "vulcanus"}, 1)
who = player(ship.hub)
Route.refresh(who)
Route.on_gui_click{player_index = 1, element = {valid = true, name = "something_else", tags = {planet = "vulcanus"}}}
assert(#ship.records == 2, "another element's click adds nothing")
Route.on_gui_click{player_index = 1, element = add_button(who.gui.relative[FRAME], "fulgora")}
assert(#ship.records == 3 and ship.records[3].station == "fulgora", "a planet's button adds that planet")
local button = add_button(who.gui.relative[FRAME], "vulcanus")
locked_index = ship.index
Route.on_gui_click{player_index = 1, element = button}
assert(#ship.records == 3 and who.printed[1] == "Cluster route: this platform is being transferred.", "a refused add is explained to the player")
locked_index = nil

ship = platform({"nauvis", {station = HUB, temporary = true}, "vulcanus"}, 2)
who = player(ship.hub)
Route.refresh(who)
assert(captioned(who.gui.relative[FRAME], "Gateway -> Sigma") and captioned(who.gui.relative[FRAME], "Vulcanus (Sigma)"), "the panel names the server of each stop")
local broken = player(platform({"nauvis", "vulcanus"}, 1).hub)
broken.gui.relative.add = function() error("style member missing") end
assert(pcall(Route.refresh, broken), "a rendering error does not reach the event loop")
configure({})
local plain = platform({"nauvis", "vulcanus"}, 1)
who = player(plain.hub)
Route.refresh(who)
assert(who.gui.relative[FRAME] and captioned(who.gui.relative[FRAME], "no server has this planet"), "a stop that cannot be routed is still explained")
print("PASS the panel's buttons add their planet, a refused add is explained, and the panel shows where each stop goes or why it waits")

local function choose_button(element) return find(element, function(child) return child.name == "surfexp_cluster_route_choose" end) end
local opens = {}
env.TransferGui.open = function(opener, parked_platform, gateway_name) opens[#opens + 1] = {opener, parked_platform, gateway_name} return true end
configure({server(5, "Kappa", true, {})})
ship = platform({"nauvis"}, 1)
who = player(ship.hub)
ship.state, ship.space_location = 7, {name = HUB}
Route.refresh(who)
local frame = who.gui.relative[FRAME]
assert(frame and choose_button(frame), "a platform parked at the Gateway is offered the server chooser with no planet to add")
Route.on_gui_click{player_index = 1, element = choose_button(frame)}
assert(#opens == 1 and opens[1][1] == who and opens[1][2] == ship and opens[1][3] == HUB, "the button opens the Gateway's transfer window for that platform")
who.permission_group = {allows_action = function() return false end}
ok, reason = Route.choose(who)
assert(not ok and reason == "your permission group cannot choose a server" and #opens == 1, "a group that cannot edit schedules cannot open the chooser")
who.permission_group = nil
locked_index = ship.index
ok, reason = Route.choose(who)
assert(not ok and reason == "this platform is not parked at the Gateway" and #opens == 1, "a platform a transfer owns is not offered the chooser")
locked_index = nil
ship.space_location = {name = "nauvis"}
Route.on_gui_click{player_index = 1, element = {valid = true, name = "surfexp_cluster_route_choose", tags = {}}}
assert(#opens == 1 and who.printed[#who.printed] == "Cluster route: this platform is not parked at the Gateway.", "a refused choice is explained to the player")
ship.space_location = {name = HUB}
configure({})
assert(not Route.choose(who) and #opens == 1, "with no linked server there is nothing to choose")
configure({server(5, "Kappa", true, {"nauvis"})})
env.TransferGui.open = function() return false end
ok, reason = Route.choose(who)
assert(not ok and reason == "no linked server is available")
env.TransferGui.open = function() return true end
configure(default_targets())
ship = platform({"nauvis", "vulcanus"}, 1)
who = player(ship.hub)
Route.refresh(who)
frame = who.gui.relative[FRAME]
assert(not choose_button(frame))
ship.state, ship.space_location = 7, {name = HUB}
Route.refresh(who)
assert(choose_button(frame), "arriving at the Gateway redraws the panel with the chooser")
print("PASS a platform parked at the Gateway opens the server chooser from the hub screen")

local function toggle_button(element) return find(element, function(child) return child.name == "surfexp_cluster_route_toggle" end) end
ship = platform({"nauvis", "vulcanus"}, 1)
who = player(ship.hub)
Route.refresh(who)
Route.on_gui_click{player_index = 1, element = toggle_button(who.gui.relative[FRAME])}
local icon = who.gui.relative[FRAME]
assert(Route.hidden(who) and icon.tags.layout == "collapsed" and #icon.children == 1 and not captioned(icon, "(Sigma)") and not add_button(icon, "vulcanus"),
	"hiding the panel leaves only its icon")
assert(toggle_button(icon).style.name == "slot_button", "a hidden panel with nothing waiting is not marked")
local offline = default_targets()
offline[1].online = false
configure(offline)
Route.refresh(who)
assert(toggle_button(icon).style.name == "yellow_slot_button" and flat(toggle_button(icon).tooltip) == "Show the Cluster route panel.\nVulcanus is waiting: Sigma is offline.",
	"a waiting stop turns the hidden icon amber and says which stop waits and why: " .. flat(toggle_button(icon).tooltip))
configure(default_targets())

local first, second = who, player(ship.hub)
second.index, second.name = 2, "second"
players[1], players[2] = first, second
Route.refresh(second)
assert(not Route.hidden(second) and second.gui.relative[FRAME].tags.layout == "expanded", "one player's choice does not hide another player's panel")
Route.on_gui_click{player_index = 2, element = toggle_button(second.gui.relative[FRAME])}
assert(Route.hidden(second) and Route.hidden(first), "a click hides the panel for the player who clicked")
Route.on_gui_click{player_index = 2, element = toggle_button(second.gui.relative[FRAME])}
assert(not Route.hidden(second) and Route.hidden(first) and second.gui.relative[FRAME].tags.layout == "expanded", "a second click shows it again, for that player only")
players[2] = nil
print("PASS the Cluster route panel hides to the Gateway's icon and shows again, for each player on their own")

print("PASS cluster-route")
