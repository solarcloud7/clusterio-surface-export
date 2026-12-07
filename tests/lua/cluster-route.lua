local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local FRAME = "surfexp_cluster_route"

local function gui(parent, values)
	local element = values or {}
	element.valid, element.parent, element.style = true, parent, {name = element.style}
	element.tags = element.tags or {}
	element.name = element.name or ""
	element.children = {}
	element.clears = 0
	element.add = function(spec)
		local child = gui(element, spec)
		element.children[#element.children + 1] = child
		if spec.name then element[spec.name] = child end
		return child
	end
	element.clear = function()
		for _, child in ipairs(element.children) do if child.name ~= "" then element[child.name] = nil end end
		element.children = {}
		element.clears = element.clears + 1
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
local function labelled(element, text) return find(element, function(child) return child.type == "label" and child.caption == text end) end
local function row_of(button) return button.parent.parent end

local locations = {[HUB] = {localised_name = {"", "Gateway"}}, nauvis = {localised_name = {"", "Nauvis"}}, vulcanus = {localised_name = {"", "Vulcanus"}},
	fulgora = {localised_name = {"", "Fulgora"}}, gleba = {localised_name = {"", "Gleba"}}, aquilo = {localised_name = {"", "Aquilo"}}, maraxsis = {localised_name = {"", "Maraxsis"}}}
local disabled = {vulcanus = true, fulgora = true, gleba = true, aquilo = true, trench = true}
local researched = {vulcanus = true, fulgora = true, gleba = true}
local locked_index, held_platform
local players, logged = {}, {}
local env = setmetatable({
	defines = {input_action = {add_train_station = "add-station", remove_train_station = "remove-station"}, gui_type = {entity = 1, none = 0}, relative_gui_type = {space_platform_hub_gui = "hub-gui"}, relative_gui_position = {right = "right"},
		space_platform_state = {waiting_at_station = 7, no_path = 6}},
	prototypes = {space_location = locations}, storage = {}, log = function(text) logged[#logged + 1] = text end,
	helpers = {is_valid_sprite_path = function(path) return path ~= "space-location/aquilo" end},
	game = {planets = {nauvis = {prototype = {}}, vulcanus = {prototype = {}}, fulgora = {prototype = {}}, gleba = {prototype = {}}, aquilo = {prototype = {}},
		maraxsis = {prototype = {}}, trench = {prototype = {hidden = true}}}, forces = {},
		get_player = function(index) return players[index] end},
}, {__index = _G})
env.require = function(name)
	if name:find("core/gateway", 1, true) then return env.Gateway end
	if name:find("planet-policy", 1, true) then
		return {is_disabled = function(planet) return disabled[planet] == true end,
			available_elsewhere = function(_, planet) return researched[planet] == true end,
			applied_planets = function() return nil end}
	end
	if name:find("planet-route", 1, true) then return env.PlanetRoute end
	if name:find("platform-identity", 1, true) then return function(p) return p.uid end end
	if name:find("gui/gateway-transfer", 1, true) then return env.TransferGui end
	if name:find("planet-directory", 1, true) then return env.PlanetDirectory end
	if name:find("route-alerts", 1, true) then return {raise = function() end, clear = function() end, held_icon = function() end} end
	if name:find("platform-schedule", 1, true) then return assert(loadfile(root .. "utils/platform-schedule.lua", "t", env))() end
	if name:find("surface-lock", 1, true) then
		local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", setmetatable({require = function() return {} end}, {__index = env})))()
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

local function kind(record) local d = Route.describe(force, record) return d.kind, d.text end
local k, text = kind({station = "nauvis"})
assert(k == "here" and text == "")
env.storage.surface_export_planet_policy = {instance_name = "Home"}
k, text = kind({station = "nauvis"})
assert(k == "here" and text == "(Home)", "a planet here names this server once its name is known")
env.storage.surface_export_planet_policy = nil
k, text = kind({station = "maraxsis"})
assert(k == "waiting" and text == "it is not researched on this server", "a planet this server has but has not unlocked says so")
k, text = kind({station = "vulcanus"})
assert(k == "routed" and text == "(Sigma)", "a planet one online server has names that server")
k, text = kind({station = "fulgora"})
assert(k == "waiting" and text == "Theta is offline")
k, text = kind({station = "gleba"})
assert(k == "waiting" and text == "more than one server has this planet; stop at the Gateway and choose one")
k, text = kind({station = "aquilo"})
assert(k == "waiting" and text == "it is not researched")
k = kind({station = HUB, temporary = true})
assert(k == "detour")
k, text = kind({station = HUB})
assert(k == "location" and text == "", "a Gateway stop the player added is not a detour")
assert(kind({}) == "none" and kind(nil) == "none")

local GOOD, WAIT, PLAIN = "0.55,0.9,0.55", "1,0.75,0.3", "0.8,0.8,0.8"
local function shown(record)
	local d = Route.describe(force, record)
	return table.concat({d.kind, d.text, table.concat(d.color, ",")}, "|")
end
assert(shown({station = "nauvis"}) == "here||" .. PLAIN)
assert(shown({station = "maraxsis"}) == "waiting|it is not researched on this server|" .. WAIT)
assert(shown({station = "vulcanus"}) == "routed|(Sigma)|" .. GOOD)
assert(shown({station = "fulgora"}) == "waiting|Theta is offline|" .. WAIT)
assert(shown({station = "gleba"}) == "waiting|more than one server has this planet; stop at the Gateway and choose one|" .. WAIT)
assert(shown({station = "aquilo"}) == "waiting|it is not researched|" .. WAIT)
assert(shown({station = HUB, temporary = true}) == "detour||" .. PLAIN)
assert(shown({station = HUB}) == "location||" .. PLAIN)
assert(shown({station = "nowhere"}) == "location||" .. PLAIN, "a station that is no planet is a location")
assert(shown({}) == "none||" .. PLAIN and shown(nil) == "none||" .. PLAIN)
assert(shown({station = "nauvis", temporary = true}) == "here||" .. PLAIN, "a temporary stop at a planet here is described like a plain one")
assert(shown({station = "maraxsis", temporary = true}) == "waiting|it is not researched on this server|" .. WAIT)
assert(shown({station = "vulcanus", temporary = true}) == "waiting||" .. WAIT, "a temporary stop at a planet this server lacks waits without a reason")
unlocked[HUB] = false
assert(shown({station = "vulcanus"}) == "waiting|the Gateway is not available on this server|" .. WAIT, "a locked Gateway holds the stop as the route does")
unlocked[HUB] = true

local function detour(following)
	local d = Route.describe(force, {station = HUB, temporary = true}, following)
	return table.concat({d.kind, d.text, table.concat(d.color, ",")}, "|")
end
local plain_detour = "detour||" .. PLAIN
assert(detour({station = "vulcanus"}) == "detour|-> Sigma|" .. GOOD,
	"a detour names the server it leads to: " .. detour({station = "vulcanus"}))
assert(detour(nil) == plain_detour, "a detour with no stop after it names no server")
assert(detour({station = "fulgora"}) == plain_detour, "a detour for a planet whose server is offline names no server")
assert(detour({station = "gleba"}) == plain_detour, "a detour for a planet more than one server has names no server")
assert(detour({station = "aquilo"}) == plain_detour and detour({station = "nauvis"}) == plain_detour and detour({station = "nowhere"}) == plain_detour)
assert(detour({station = "vulcanus", temporary = true}) == plain_detour and detour({station = HUB, temporary = true}) == plain_detour and detour({rail = {}}) == plain_detour)
unlocked[HUB] = false
assert(detour({station = "vulcanus"}) == "detour|-> Sigma|" .. GOOD,
	"a detour is named by where its arrival would send the platform")
unlocked[HUB] = true
assert(shown({station = HUB}) == "location||" .. PLAIN and Route.describe(force, {station = HUB}, {station = "vulcanus"}).kind == "location")
assert(Route.describe(force, {station = "nauvis"}, {station = "vulcanus"}).kind == "here" and Route.describe(force, {station = "nauvis"}, {station = "vulcanus"}).text == "")

local ship = platform({"nauvis", {station = HUB, temporary = true}, "vulcanus"}, 3)
local rows = Route.rows(ship)
assert(#rows == 3 and rows[1].station == "nauvis" and rows[2].kind == "detour" and rows[3].kind == "routed")
assert(rows[2].text == "-> Sigma", "a detour is described by the stop after it")
assert(Route.rows(platform({"vulcanus", {station = HUB, temporary = true}}, 1))[2].text == "", "a detour at the end of the schedule does not wrap to the first stop")
assert(Route.rows(platform({{station = HUB, temporary = true}, "nauvis", "vulcanus"}, 1))[1].text == "", "a detour is not described by a later stop")
assert(rows[3].current and not rows[1].current and rows[3].index == 3)
ship.records[4] = {rail = {}}
ship.records[5] = {station = "fulgora"}
rows = Route.rows(ship)
assert(#rows == 4 and rows[4].station == "fulgora" and rows[4].index == 5, "a record without a station is left out and the numbering follows the schedule")
ship.records[4], ship.records[5] = nil, nil

local choices = Route.choices(force)
assert(#choices == 5, "every planet another server has is offered, a target without planets is tolerated")
assert(choices[1].planet == "aquilo" and choices[2].planet == "fulgora" and choices[3].planet == "gleba" and choices[4].planet == "nauvis" and choices[5].planet == "vulcanus", "choices are sorted")
assert(choices[3].kind == "waiting" and choices[4].kind == "here" and choices[4].here and choices[5].kind == "routed" and choices[5].text == "(Sigma)")
local function offered(list)
	local parts = {}
	for _, choice in ipairs(list) do
		local names = {}
		for _, owner in ipairs(choice.servers) do names[#names + 1] = owner.name end
		parts[#parts + 1] = table.concat({choice.planet, table.concat(names, ","), choice.kind, choice.text}, "|")
	end
	return table.concat(parts, ";")
end
assert(offered(choices) == table.concat({"aquilo|Omega|waiting|it is not researched", "fulgora|Theta|waiting|Theta is offline",
	"gleba|Omega,Kappa|waiting|more than one server has this planet; stop at the Gateway and choose one", "nauvis|Kappa|here|", "vulcanus|Sigma|routed|(Sigma)"}, ";"), offered(choices))
local function grouped(list)
	local parts = {}
	for _, group in ipairs(Route.servers(list)) do
		local planets = {}
		for _, choice in ipairs(group.planets) do planets[#planets + 1] = choice.planet .. ":" .. choice.kind end
		parts[#parts + 1] = table.concat({group.id, group.name, group.online and "online" or "offline", table.concat(planets, ",")}, "|")
	end
	return table.concat(parts, ";")
end
assert(grouped(choices) == "5|Kappa|online|gleba:waiting,nauvis:here;4|Omega|online|aquilo:waiting,gleba:waiting;2|Sigma|online|vulcanus:routed;3|Theta|offline|fulgora:waiting",
	"each server that has an offered planet is listed once, by name, with its planets: " .. grouped(choices))
assert(Route.servers(choices)[1].planets[1] == choices[3] and Route.servers(choices)[2].planets[2] == choices[3], "a planet two servers have is the same choice under each")
assert(#Route.servers({}) == 0)
configure({server(8, "Deep", true, {"trench", "nauvis"}), server(2, "Sigma", true, {"vulcanus"})})
assert(offered(Route.choices(force)) == "nauvis|Deep|here|;vulcanus|Sigma|routed|(Sigma)", "a hidden planet another server lists is not offered")
assert(grouped(Route.choices(force)) == "8|Deep|online|nauvis:here;2|Sigma|online|vulcanus:routed", "a server is listed with only the planets it can be offered for")
assert(shown({station = "trench"}) == "waiting|it is not researched|" .. WAIT, "a stop at a hidden planet is still described")
unlocked[HUB] = false
assert(offered(Route.choices(force)) == "nauvis|Deep|here|;vulcanus|Sigma|waiting|the Gateway is not available on this server", "a choice waits while the Gateway is locked")
unlocked[HUB] = true
configure({server(12, "twin", true, {"fulgora"}), server(7, "search", true, {"aquilo"}), server(2, "Sigma", true, {"gleba"}), server(11, "Twin", true, {"vulcanus"})})
assert(grouped(Route.choices(force)) == "7|search|online|aquilo:waiting;2|Sigma|online|gleba:routed;11|Twin|online|vulcanus:routed;12|twin|online|fulgora:routed",
	"servers are ordered by name whatever its case, then by id: " .. grouped(Route.choices(force)))
configure({server(11, "Twin", true, {"fulgora"}), server(7, "search", true, {"aquilo"}), server(2, "Sigma", true, {"gleba"}), server(12, "twin", true, {"vulcanus"})})
assert(grouped(Route.choices(force)) == "7|search|online|aquilo:waiting;2|Sigma|online|gleba:routed;11|Twin|online|fulgora:routed;12|twin|online|vulcanus:routed",
	"servers with one name keep their order by id: " .. grouped(Route.choices(force)))
configure({server(9, "Echo", true, {"vulcanus"}), server(9, "Echo", true, {"vulcanus"}), {instanceName = "Nameless", targetGateway = HUB, online = true, planets = {"fulgora"}}})
assert(grouped(Route.choices(force)) == "9|Echo|online|vulcanus:waiting;nil|Nameless|online|fulgora:routed",
	"a server listed twice shows a planet once and a server without an id is still listed: " .. grouped(Route.choices(force)))
configure(default_targets())
configure(nil)
env.storage.surface_export_config = nil
assert(#Route.choices(force) == 0, "no Gateway configuration offers nothing")
configure(default_targets())
assert(#Route.choices({valid = false}) == 0, "a directory that refuses the force offers nothing")

assert(Route.platform_for(player(nil)) == nil)
local who = player(ship.hub)
assert(Route.platform_for(who) == ship)
who.opened_gui_type = 0
assert(Route.platform_for(who) == nil, "an opened frame is not a hub")
who.opened_gui_type = 1
ship.hub.type = "container"
assert(Route.platform_for(who) == nil, "another entity is not a hub")
ship.hub.type = "space-platform-hub"
ship.force = other_force
assert(Route.platform_for(who) == nil, "another force's platform is not offered")
ship.force = force
ship.hub.valid = false
assert(Route.platform_for(who) == nil)
ship.hub.valid = true

local ok, reason = Route.add(player(nil), "vulcanus")
assert(not ok and reason == "open a platform hub first")
who = player(ship.hub)
locked_index = ship.index
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "this platform is being transferred" and #ship.records == 3, "a locked platform's schedule is not edited")
locked_index = nil
held_platform = ship
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "this platform is being transferred" and #ship.records == 3, "a platform owned by a destination hold is not edited")
held_platform = nil
for _, name in ipairs({"nauvis", "maraxsis", "nowhere", HUB}) do
	ok, reason = Route.add(who, name)
	assert(not ok and reason == "no server offers that planet" and #ship.records == 3, name .. " is not offered")
end
configure({server(8, "Deep", true, {"trench"})})
ok, reason = Route.add(who, "trench")
assert(not ok and reason == "no server offers that planet" and #ship.records == 3, "a hidden planet cannot be added")
configure(default_targets())
ok = Route.add(who, "vulcanus")
assert(ok and #ship.records == 4 and ship.records[4].station == "vulcanus" and ship.records[4].temporary == nil and ship.records[4].index == nil,
	"the stop is appended as a plain record")
assert(table.concat(ship.calls, ",") == "add" and ship.paused == true, "adding a stop neither unpauses nor redirects the platform")
assert(logged[#logged]:find("tester", 1, true) and logged[#logged]:find("vulcanus", 1, true))
ok = Route.add(who, "aquilo")
assert(ok and ship.records[5].station == "aquilo", "a planet that would wait can still be added")
ok, reason = Route.add(who, "gleba")
assert(not ok and reason == "no server offers that planet" and #ship.records == 5, "a planet two servers have needs the server that was clicked")
ok, reason = Route.add(who, "gleba", "2")
assert(not ok and reason == "no server offers that planet" and #ship.records == 5, "a server that lacks the planet is refused")
ok = Route.add(who, "gleba", "4")
assert(ok and ship.records[6].station == "gleba" and env.PlanetRoute.picked(ship, "gleba") == "4", "the clicked server is kept for the platform and planet")
ok = Route.add(who, "nauvis", "5")
assert(ok and ship.records[7].station == HUB and ship.records[7].temporary == nil and ship.records[8].station == "nauvis" and
	env.PlanetRoute.picked(ship, "nauvis") == "5", "a planet this server also has is added behind a Gateway stop")
local picked_rows = Route.rows(ship)
assert(picked_rows[7].kind == "detour" and picked_rows[7].text == "-> Kappa" and picked_rows[8].kind == "routed" and picked_rows[8].text == "(Kappa)",
	"the Gateway stop and the planet behind it name the clicked server: " .. picked_rows[7].text .. " " .. picked_rows[8].text)
ship.uid = nil
ok, reason = Route.add(who, "nauvis", "5")
assert(not ok and reason == "this platform cannot keep a server choice yet" and #ship.records == 8, "a platform without an identity keeps no choice and gets no stop")
ship.uid = "hauler-uid"
env.storage.surface_export_route_picks = nil

ship = platform({"nauvis", "vulcanus"}, 1)
who = player(ship.hub)
Route.refresh(who)
local frame = who.gui.relative[FRAME]
assert(frame and frame.anchor.gui == "hub-gui" and frame.anchor.position == "right", "the panel is attached to the right of the hub screen")
assert(captioned(frame, "(Sigma)") and captioned(frame, "Add a stop on another server") and add_button(frame, "vulcanus") and add_button(frame, "aquilo"))
assert(add_button(frame, "aquilo").tags.planet == "aquilo" and add_button(frame, "aquilo").type == "sprite-button")
assert(add_button(frame, "vulcanus").sprite == "space-location/vulcanus" and add_button(frame, "aquilo").sprite == "utility/questionmark", "an invalid sprite falls back")
assert(add_button(frame, "nauvis", "5") and labelled(row_of(add_button(frame, "nauvis")), "Kappa"), "a planet this server also has is offered under the other server")
local omega, kappa = add_button(frame, "gleba", "4"), add_button(frame, "gleba", "5")
assert(omega and kappa and omega.name ~= kappa.name and omega.tags.planet == "gleba" and kappa.tags.planet == "gleba",
	"a planet two servers have has a button under each, and each has its own name")
assert(labelled(row_of(omega), "Omega") and labelled(row_of(kappa), "Kappa") and row_of(omega) ~= row_of(kappa), "each button sits in its server's row")
assert(row_of(add_button(frame, "aquilo")) == row_of(omega) and labelled(row_of(add_button(frame, "vulcanus")), "Sigma"), "a server's planets share its row")
assert(omega.parent.type == "table" and omega.parent.column_count > 0 and row_of(omega).direction == "horizontal", "a server's planets wrap beside its name")
assert(add_button(frame, "vulcanus").style.name == "slot_button", "a planet the platform can reach has a plain slot")
for _, planet in ipairs({"aquilo", "fulgora"}) do
	assert(add_button(frame, planet).style.name == "yellow_slot_button", planet .. " would wait and is marked")
end
assert(omega.style.name == "slot_button" and kappa.style.name == "slot_button", "a planet two servers have is reachable under each online server")
assert(omega.tags.server == "4" and kappa.tags.server == "5", "each button carries its server")
assert(flat(add_button(frame, "vulcanus").tooltip) == "Adds Vulcanus to the end of the schedule. The platform goes there through the Gateway.")
assert(flat(add_button(frame, "aquilo").tooltip) == "Adds Aquilo to the end of the schedule. The platform waits: it is not researched.")
assert(flat(add_button(frame, "fulgora").tooltip) == "Adds Fulgora to the end of the schedule. The platform waits: Theta is offline.")
assert(flat(kappa.tooltip) == "Adds Gleba on Kappa to the end of the schedule. The platform goes there through the Gateway.")
assert(not captioned(frame, "it is not researched") and not captioned(frame, "more than one server") and not captioned(frame, "Theta is offline"),
	"a waiting planet has no text line of its own")
assert(labelled(row_of(add_button(frame, "fulgora")), "Theta") and labelled(row_of(add_button(frame, "fulgora")), "offline"), "an offline server is marked beside its name")
assert(not labelled(row_of(omega), "offline") and not labelled(row_of(kappa), "offline") and not labelled(row_of(add_button(frame, "vulcanus")), "offline"))
local clears = frame.clears
Route.refresh(who)
assert(frame.clears == clears and who.gui.relative[FRAME] == frame, "an unchanged panel is not rebuilt")
ship.schedule.current = 2
Route.refresh(who)
assert(frame.clears == clears + 1, "a changed schedule rebuilds the panel")
configure({server(2, "Sigma", false, {"vulcanus"})})
Route.refresh(who)
assert(frame.clears == clears + 2 and captioned(frame, "Sigma is offline") and labelled(row_of(add_button(frame, "vulcanus")), "offline"), "a server going offline updates the panel")
configure(default_targets())
Route.refresh(who)
clears = frame.clears
local changed = default_targets()
changed[4].online = false
configure(changed)
Route.refresh(who)
assert(frame.clears == clears + 1 and labelled(row_of(add_button(frame, "gleba", "5")), "offline") and not labelled(row_of(add_button(frame, "gleba", "4")), "offline"),
	"a server going offline is marked when no planet's reason changes")
changed[4].instanceName = "Kappa Prime"
Route.refresh(who)
assert(frame.clears == clears + 2 and labelled(frame, "Kappa Prime") and not labelled(frame, "Kappa"), "a renamed server is redrawn")
changed[4].instanceId = 55
Route.refresh(who)
assert(frame.clears == clears + 3 and add_button(frame, "gleba", "55") and not add_button(frame, "gleba", "5"), "a server whose id changed is redrawn")
researched.aquilo = true
Route.refresh(who)
assert(frame.clears == clears + 4 and add_button(frame, "aquilo").style.name == "slot_button", "a planet that became reachable is redrawn")
researched.aquilo = nil
configure(default_targets())
Route.refresh(who)
assert(frame.clears == clears + 5 and add_button(frame, "aquilo").style.name == "yellow_slot_button")

local denied_actions = {}
who.permission_group = {allows_action = function(action) return not denied_actions[action] end}
denied_actions["remove-station"] = true
Route.refresh(who)
assert(add_button(frame, "vulcanus") and Route.may_edit(who), "a group that allows adding a station may add a stop")
denied_actions["add-station"] = true
Route.refresh(who)
assert(captioned(frame, "Your permission group cannot edit schedules.") and not add_button(frame, "vulcanus"), "a group that denies adding a station sees no add buttons")
assert(captioned(frame, "(Sigma)"), "the stops are still listed")
local before = #ship.records
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "your permission group cannot edit schedules" and #ship.records == before, "a group that denies adding a station cannot add a stop")
who.permission_group = nil
Route.refresh(who)
assert(add_button(frame, "vulcanus") and Route.may_edit(who), "a player in no group may add a stop")

locked_index = ship.index
Route.refresh(who)
assert(captioned(frame, "This platform is being transferred.") and not add_button(frame, "vulcanus"), "an owned platform offers no add buttons")
locked_index = nil
Route.refresh(who)
assert(add_button(frame, "vulcanus"))

Route.on_gui_click{player_index = 1, element = {valid = true, name = "something_else", tags = {planet = "vulcanus"}}}
Route.on_gui_click{player_index = 1, element = nil}
assert(#ship.records == 2, "another element's click adds nothing")
Route.on_gui_click{player_index = 1, element = add_button(frame, "fulgora")}
assert(#ship.records == 3 and ship.records[3].station == "fulgora" and captioned(who.gui.relative[FRAME], "Theta is offline"))
Route.on_gui_click{player_index = 1, element = add_button(frame, "gleba", "5")}
Route.on_gui_click{player_index = 1, element = add_button(frame, "gleba", "4")}
assert(#ship.records == 5 and ship.records[4].station == "gleba" and ship.records[5].station == "gleba" and ship.records[5].temporary == nil,
	"a planet's button adds the same plain stop under either server")
ship.records[4], ship.records[5] = nil, nil
Route.refresh(who)
local button = add_button(frame, "vulcanus")
locked_index = ship.index
Route.on_gui_click{player_index = 1, element = button}
assert(#ship.records == 3 and who.printed[1] == "Cluster route: this platform is being transferred.", "a refused add is explained to the player")
locked_index = nil

who.opened, who.opened_gui_type = nil, 0
Route.on_gui_closed{player_index = 1}
assert(who.gui.relative[FRAME] == nil, "closing the hub removes the panel")
who.opened, who.opened_gui_type = ship.hub, 1
Route.on_gui_opened{player_index = 1}
assert(who.gui.relative[FRAME] ~= nil, "opening the hub shows the panel")
Route.on_gui_opened{player_index = 9}
Route.on_gui_closed{player_index = 9}

local function choose_button(element) return find(element, function(child) return child.name == "surfexp_cluster_route_choose" end) end
local opens = {}
env.TransferGui.open = function(opener, parked_platform, gateway_name) opens[#opens + 1] = {opener, parked_platform, gateway_name} return true end
configure({server(5, "Kappa", true, {})})
ship = platform({"nauvis"}, 1)
who = player(ship.hub)
Route.refresh(who)
assert(who.gui.relative[FRAME] == nil, "a platform away from the Gateway with nothing to route shows no panel")
ship.state, ship.space_location = 7, {name = HUB}
Route.refresh(who)
frame = who.gui.relative[FRAME]
assert(frame and captioned(frame, "Parked at the Gateway") and choose_button(frame), "a platform parked at the Gateway is offered the server chooser with no planet to add")
Route.on_gui_click{player_index = 1, element = choose_button(frame)}
assert(#opens == 1 and opens[1][1] == who and opens[1][2] == ship and opens[1][3] == HUB, "the button opens the Gateway's transfer window for that platform")
ship.state = 6
assert(Route.choose(who) and #opens == 2, "a platform with no path that sits at the Gateway can still choose")
who.permission_group = {allows_action = function() return false end}
Route.refresh(who)
assert(captioned(frame, "Your permission group cannot choose a server.") and not choose_button(frame), "a group that cannot edit schedules sees no chooser button")
ok, reason = Route.choose(who)
assert(not ok and reason == "your permission group cannot choose a server" and #opens == 2, "and cannot open the chooser")
who.permission_group = nil
locked_index = ship.index
Route.refresh(who)
assert(who.gui.relative[FRAME] == nil, "a platform a transfer owns is not offered the chooser")
ok, reason = Route.choose(who)
assert(not ok and reason == "this platform is not parked at the Gateway" and #opens == 2)
locked_index = nil
ship.space_location = {name = "nauvis"}
Route.on_gui_click{player_index = 1, element = {valid = true, name = "surfexp_cluster_route_choose", tags = {}}}
assert(#opens == 2 and who.printed[#who.printed] == "Cluster route: this platform is not parked at the Gateway.", "a refused choice is explained to the player")
ship.space_location = {name = HUB}
configure({})
assert(not Route.choose(who) and #opens == 2, "with no linked server there is nothing to choose")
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
clears = frame.clears
assert(not choose_button(frame) and add_button(frame, "vulcanus"))
ship.state, ship.space_location = 7, {name = HUB}
Route.refresh(who)
assert(frame.clears == clears + 1 and choose_button(frame) and add_button(frame, "vulcanus"), "arriving at the Gateway rebuilds the panel with the chooser and the planet list")
print("PASS a platform parked at the Gateway opens the server chooser from the hub screen")

configure(default_targets())
env.storage.surface_export_route_picks = nil
ship = platform({"nauvis", {station = HUB, temporary = true}, "vulcanus"}, 2)
who = player(ship.hub)
Route.refresh(who)
frame = who.gui.relative[FRAME]
assert(captioned(frame, "Gateway -> Sigma") and captioned(frame, "Vulcanus (Sigma)") and not captioned(frame, "via the Gateway"), "the detour row and the planet row each name the server on one line")
assert(table.concat(captioned(frame, "Gateway -> Sigma").style.font_color, ",") == GOOD and table.concat(captioned(frame, "Vulcanus (Sigma)").style.font_color, ",") == GOOD and
	captioned(frame, "Nauvis").style.font_color == nil, "a stop's colour is its status")
clears = frame.clears
ship.records[3] = {station = "gleba"}
Route.refresh(who)
assert(frame.clears == clears + 1 and not captioned(frame, "->"), "a detour that no longer resolves names no server")
assert(captioned(frame, "Gleba") and table.concat(captioned(frame, "Gleba").style.font_color or {}, ",") == WAIT, "a waiting stop's name is amber")
assert(captioned(frame, "more than one server has this planet"), "a waiting stop keeps its reason on a second line")
local broken = player(platform({"nauvis", "vulcanus"}, 1).hub)
broken.gui.relative.add = function() error("style member missing") end
Route.refresh(broken)
assert(logged[#logged]:find("Cluster route panel", 1, true) and logged[#logged]:find("style member missing", 1, true), "a rendering error is logged, not raised")

configure(default_targets())
local torn_ship = platform({"nauvis", "vulcanus"}, 1)
local torn = player(torn_ship.hub)
Route.refresh(torn)
local torn_frame = torn.gui.relative[FRAME]
local real_add = torn_frame.add
torn_ship.schedule.current = 2
torn_frame.add = function() error("torn render") end
Route.refresh(torn)
assert(logged[#logged]:find("torn render", 1, true))
torn_frame.add = real_add
torn_ship.schedule.current = 1
Route.refresh(torn)
assert(captioned(torn_frame, "(Sigma)") and add_button(torn_frame, "vulcanus"), "a panel left half-built by an error is rebuilt when its earlier content returns")

configure({})
local plain = platform({"nauvis"}, 1)
who = player(plain.hub)
Route.refresh(who)
assert(who.gui.relative[FRAME] == nil, "a server with nothing to route shows no panel")
plain.records[2] = {station = "vulcanus"}
Route.refresh(who)
assert(who.gui.relative[FRAME] and captioned(who.gui.relative[FRAME], "no server has this planet") and
	not captioned(who.gui.relative[FRAME], "Add a stop on another server"), "a stop that cannot be routed is still explained")

local function traced(p)
	local trace, inner = {}, p.schedule
	local proxy = setmetatable({}, {__index = function(_, key)
		local value = inner[key]
		if type(value) ~= "function" then
			trace[#trace + 1] = key .. "=" .. tostring(value)
			return value
		end
		return function(data)
			local keys, parts = {}, {}
			for name in pairs(data) do keys[#keys + 1] = name end
			table.sort(keys)
			for _, name in ipairs(keys) do parts[#parts + 1] = name .. "=" .. tostring(data[name]) end
			trace[#trace + 1] = key .. "({" .. table.concat(parts, ",") .. "})"
			return value(data)
		end
	end})
	p.get_schedule = function() trace[#trace + 1] = "get_schedule" return proxy end
	return function() return table.concat(trace, " ") end
end
configure(default_targets())
local traced_ship = platform({"nauvis"}, 1)
who = player(traced_ship.hub)
local trace = traced(traced_ship)
locked_index = traced_ship.index
assert(not Route.add(who, "vulcanus") and trace() == "", "a locked platform's schedule is not read")
locked_index, held_platform = nil, traced_ship
assert(not Route.add(who, "vulcanus") and trace() == "", "a held platform's schedule is not read")
held_platform = nil
assert(Route.add(who, "vulcanus") and trace() == "get_schedule add_record({station=vulcanus})", "a stop is appended with one plain record: " .. trace())
traced_ship.get_schedule = function() return nil end
ok, reason = Route.add(who, "vulcanus")
assert(not ok and reason == "this platform has no schedule" and #traced_ship.records == 2)
print("PASS adding a stop is one engine call, and none for an owned or unscheduled platform")

local function toggle_button(element) return find(element, function(child) return child.name == "surfexp_cluster_route_toggle" end) end
local GATEWAY_ICON = "space-location/" .. HUB
configure(default_targets())
ship = platform({"nauvis", "vulcanus"}, 1)
who = player(ship.hub)
Route.refresh(who)
frame = who.gui.relative[FRAME]
local hide = toggle_button(frame)
assert(frame.caption == nil and labelled(frame, "Cluster route").style.name == "frame_title", "the panel's title is a label in its own header")
assert(hide and hide.type == "sprite-button" and hide.parent.parent == frame and hide.parent == frame.children[1] and hide.parent.direction == "horizontal" and
	hide.parent.children[1].caption == "Cluster route" and hide.parent.children[#hide.parent.children] == hide, "the hide button ends the header that starts with the title")
assert(hide.sprite == GATEWAY_ICON and hide.style.name == "frame_action_button" and hide.tooltip == "Hide the Cluster route panel.", "the hide button carries the Gateway's icon")
assert(frame.style.width == 300 and frame.tags.layout == "expanded" and not Route.hidden(who) and env.storage.surface_export_cluster_route_hidden == nil,
	"a player who never hid the panel sees it expanded")
local stops_before = #ship.records
Route.on_gui_click{player_index = 1, element = hide}
local icon = who.gui.relative[FRAME]
assert(Route.hidden(who) and env.storage.surface_export_cluster_route_hidden[1] == true, "hiding is recorded for the player")
assert(icon and icon ~= frame and frame.valid == false, "hiding replaces the wide frame")
assert(icon.anchor.gui == "hub-gui" and icon.anchor.position == "right" and icon.style.width == nil and icon.caption == nil and icon.tags.layout == "collapsed",
	"the collapsed panel stays beside the hub screen and takes its own width")
local show = toggle_button(icon)
assert(#icon.children == 1 and icon.children[1] == show, "a collapsed panel holds only its icon")
assert(show.type == "sprite-button" and show.sprite == GATEWAY_ICON and show.style.name == "slot_button" and show.style.size == 32 and
	show.tooltip == "Show the Cluster route panel.", "the collapsed panel is the Gateway's icon in a slot")
assert(not labelled(icon, "Cluster route") and not captioned(icon, "(Sigma)") and not captioned(icon, "Add a stop on another server") and not add_button(icon, "vulcanus"))
assert(#ship.records == stops_before and #who.printed == 0, "hiding the panel neither edits the schedule nor prints")
clears = icon.clears
Route.refresh(who)
ship.schedule.current = 2
Route.refresh(who)
local renamed = default_targets()
renamed[1].instanceName = "Sigma Prime"
configure(renamed)
Route.refresh(who)
assert(who.gui.relative[FRAME] == icon and icon.clears == clears, "a collapsed panel is not rebuilt when the schedule or a server's name changes")
local SHOW = "Show the Cluster route panel."
local function hint() return flat(toggle_button(icon).tooltip) end
renamed[1].online = false
Route.refresh(who)
show = toggle_button(icon)
assert(icon.clears == clears + 1 and who.gui.relative[FRAME] == icon and #icon.children == 1 and show.style.name == "yellow_slot_button" and show.style.size == 32,
	"a waiting stop turns the hidden icon amber without replacing the frame")
assert(hint() == SHOW .. "\nVulcanus is waiting: Sigma Prime is offline.", "the amber icon says which stop waits and why: " .. hint())
renamed[1].instanceName = "Sigma"
Route.refresh(who)
assert(icon.clears == clears + 2 and hint() == SHOW .. "\nVulcanus is waiting: Sigma is offline.", "the reason on the hidden icon follows the stop: " .. hint())
ship.records[3] = {station = "fulgora"}
Route.refresh(who)
assert(icon.clears == clears + 2 and hint() == SHOW .. "\nVulcanus is waiting: Sigma is offline.", "the hidden icon names the first stop that waits")
ship.records[3] = nil
ship.state, ship.space_location = 7, {name = HUB}
Route.refresh(who)
assert(icon.clears == clears + 3 and hint() == SHOW .. "\nThis platform is parked at the Gateway.\nVulcanus is waiting: Sigma is offline.", "parking at the Gateway is added to the reason: " .. hint())
configure(default_targets())
Route.refresh(who)
assert(toggle_button(icon).style.name == "yellow_slot_button" and hint() == SHOW .. "\nThis platform is parked at the Gateway.", "a platform parked at the Gateway keeps the hidden icon amber: " .. hint())
ship.state, ship.space_location = nil, nil
Route.refresh(who)
show = toggle_button(icon)
assert(icon.clears == clears + 5 and show.style.name == "slot_button" and show.tooltip == SHOW, "the amber mark goes when nothing waits and the platform has left the Gateway")
local with_deep = default_targets()
with_deep[#with_deep + 1] = server(8, "Deep", true, {"trench"})
configure(with_deep)
ship.records[2] = {station = "aquilo"}
Route.refresh(who)
assert(hint() == SHOW .. "\nAquilo is waiting: it is not researched.", hint())
ship.records[2] = {station = "trench"}
Route.refresh(who)
assert(hint() == SHOW .. "\ntrench is waiting: it is not researched.", "the hidden icon follows the stop that waits when the reason is the same: " .. hint())
ship.records[2] = {station = "fulgora", temporary = true}
Route.refresh(who)
assert(toggle_button(icon).style.name == "yellow_slot_button" and hint() == SHOW .. "\nFulgora is waiting.", "a stop that waits without a reason is still named: " .. hint())
ship.records[2] = {station = "vulcanus"}
configure(default_targets())
Route.refresh(who)
assert(toggle_button(icon).style.name == "slot_button" and toggle_button(icon).tooltip == SHOW)

who.opened, who.opened_gui_type = nil, 0
Route.on_gui_closed{player_index = 1}
assert(who.gui.relative[FRAME] == nil and Route.hidden(who), "closing the hub removes the icon and keeps the choice")
local second_ship = platform({"nauvis", "fulgora"}, 1)
who.opened, who.opened_gui_type = second_ship.hub, 1
Route.on_gui_opened{player_index = 1}
icon = who.gui.relative[FRAME]
assert(icon and #icon.children == 1 and icon.tags.layout == "collapsed" and not labelled(icon, "Theta is offline"), "the choice holds for every platform the player opens")
assert(toggle_button(icon).style.name == "yellow_slot_button" and hint() == SHOW .. "\nFulgora is waiting: Theta is offline.", "and the icon is marked for that platform's own stops: " .. hint())
configure({})
who.opened = platform({"nauvis"}, 1).hub
Route.refresh(who)
assert(who.gui.relative[FRAME] == nil and Route.hidden(who), "a hidden panel shows no icon where the panel itself would not be shown")
configure(default_targets())
who.opened = ship.hub
Route.refresh(who)
icon = who.gui.relative[FRAME]
assert(icon and icon.tags.layout == "collapsed")

local first, second = who, player(ship.hub)
second.index, second.name = 2, "second"
players[1], players[2] = first, second
Route.refresh(second)
assert(not Route.hidden(second) and captioned(second.gui.relative[FRAME], "(Sigma)") and toggle_button(second.gui.relative[FRAME]).style.name == "frame_action_button",
	"one player's choice does not hide another player's panel")
Route.on_gui_click{player_index = 2, element = toggle_button(second.gui.relative[FRAME])}
assert(Route.hidden(second) and Route.hidden(first) and second.gui.relative[FRAME].tags.layout == "collapsed" and first.gui.relative[FRAME] == icon)
Route.on_gui_click{player_index = 2, element = toggle_button(second.gui.relative[FRAME])}
assert(not Route.hidden(second) and Route.hidden(first) and env.storage.surface_export_cluster_route_hidden[2] == nil and env.storage.surface_export_cluster_route_hidden[1] == true,
	"showing the panel again clears only that player's choice")
assert(second.gui.relative[FRAME].tags.layout == "expanded" and first.gui.relative[FRAME] == icon and icon.valid, "and redraws only that player's panel")

Route.on_gui_click{player_index = 1, element = toggle_button(icon)}
local again = first.gui.relative[FRAME]
assert(not Route.hidden(first) and again ~= icon and icon.valid == false and again.style.width == 300 and again.tags.layout == "expanded", "showing the panel replaces the icon")
assert(captioned(again, "(Sigma)") and captioned(again, "Add a stop on another server") and add_button(again, "vulcanus") and toggle_button(again).style.name == "frame_action_button",
	"showing the panel brings back its stops and its list")
assert(#ship.records == stops_before)
configure({server(2, "Sigma", false, {"vulcanus"})})
Route.refresh(first)
assert(first.gui.relative[FRAME] == again and captioned(again, "Sigma is offline") and toggle_button(again).style.name == "frame_action_button" and
	toggle_button(again).tooltip == "Hide the Cluster route panel.", "the hide button of a shown panel is not marked")
configure(default_targets())
Route.refresh(first)

again.tags = {signature = again.tags.signature}
again.caption = "Cluster route"
Route.refresh(first)
local redrawn = first.gui.relative[FRAME]
assert(redrawn ~= again and again.valid == false and redrawn.caption == nil and toggle_button(redrawn) and add_button(redrawn, "vulcanus"),
	"a frame drawn before the panel had a hide button is replaced, not reused")

Route.on_gui_click{player_index = 9, element = {valid = true, name = "surfexp_cluster_route_toggle", tags = {}}}
Route.on_gui_click{player_index = 1, element = {valid = false, name = "surfexp_cluster_route_toggle", tags = {}}}
assert(not Route.hidden(first) and first.gui.relative[FRAME] == redrawn, "a click from an unknown player or on a dead element hides nothing")
first.permission_group = {allows_action = function() return false end}
Route.refresh(first)
Route.on_gui_click{player_index = 1, element = toggle_button(first.gui.relative[FRAME])}
assert(Route.hidden(first) and first.gui.relative[FRAME].tags.layout == "collapsed", "a player who cannot edit schedules can still hide the panel")
Route.on_gui_click{player_index = 1, element = toggle_button(first.gui.relative[FRAME])}
assert(not Route.hidden(first) and captioned(first.gui.relative[FRAME], "Your permission group cannot edit schedules."), "and show it again")
first.permission_group = nil

local valid_sprite = env.helpers.is_valid_sprite_path
env.helpers.is_valid_sprite_path = function(path) return path ~= GATEWAY_ICON end
Route.on_gui_click{player_index = 1, element = toggle_button(first.gui.relative[FRAME])}
assert(toggle_button(first.gui.relative[FRAME]).sprite == "entity/space-platform-hub", "without the Gateway's icon the collapsed panel shows the hub's")
Route.on_gui_click{player_index = 1, element = toggle_button(first.gui.relative[FRAME])}
assert(toggle_button(first.gui.relative[FRAME]).sprite == "entity/space-platform-hub", "and so does the hide button")
env.helpers.is_valid_sprite_path = valid_sprite

Route.toggle(first)
Route.toggle(second)
Route.forget(2)
assert(Route.hidden(first) and not Route.hidden(second), "forgetting one player leaves the other's choice")
Route.forget(1)
assert(not Route.hidden(first) and next(env.storage.surface_export_cluster_route_hidden) == nil, "a removed player's choice is forgotten")
env.storage.surface_export_cluster_route_hidden = nil
Route.forget(1)
assert(env.storage.surface_export_cluster_route_hidden == nil and not Route.hidden(first), "forgetting with nothing stored stores nothing")
players[2] = nil
print("PASS the Cluster route panel hides to the Gateway's icon and shows again, for each player on their own")

print("PASS cluster-route")
