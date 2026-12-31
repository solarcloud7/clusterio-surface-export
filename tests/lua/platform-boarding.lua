local root = "docker/seed-data/external_plugins/surface_export/module/"
local force = {name = "player", platforms = {}}
local function platform(index)
	local p = {valid = true, index = index, name = "same name", uid = "uid:" .. index, force = force, scheduled_for_deletion = 0,
		hub = {valid = true}, surface = {valid = true, index = index}, space_location = {name = "nauvis"}, paused = false}
	p.surface.platform = p
	force.platforms[index] = p
	return p
end
local source, target = platform(1), platform(2)
local env = setmetatable({storage = {source_recovery_ready = true}, settings = {global = {["surfexp-platform-boarding"] = {value = true}}},
	game = {forces = {player = force}, get_surface = function(index) return force.platforms[index].surface end}}, {__index = _G})
env.require = function(name)
	if name:find("platform-identity", 1, true) then return function(p) return p.uid end end
	assert(name:find("surface-lock", 1, true))
	local lock_env
	lock_env = setmetatable({require = function(sub)
		if sub:find("surface-lock-freeze", 1, true) then return assert(loadfile(root .. "utils/surface-lock-freeze.lua", "t", lock_env))() end
		if sub:find("surface-lock-quarantine", 1, true) then return assert(loadfile(root .. "utils/surface-lock-quarantine.lua", "t", lock_env))() end
		return {}
	end}, {__index = env})
	local lock = assert(loadfile(root .. "utils/surface-lock.lua", "t", lock_env))()
	lock.is_locked = function(index) return force.platforms[index].locked end
	lock.destination_hold_owns_surface = function(_, p) return p.held end
	return lock
end
local boarding = assert(loadfile(root .. "core/platform-boarding.lua", "t", env))()
local calls = 0
local player = {force = force, physical_surface_index = 1, enter_space_platform = function(p)
	assert(p == target); calls = calls + 1; return true
end}
local choice = boarding.targets(player)[1]
assert(choice and choice.uid == target.uid and boarding.board(player, choice))
assert(calls == 1)
print("PASS the listed platform is the one boarded")

local seat_exits = 0
local seated_player = {force = force, physical_surface_index = source.index, hub = source.hub}
seated_player.leave_space_platform = function()
	seat_exits = seat_exits + 1
	seated_player.hub = nil
end
seated_player.enter_space_platform = function(p)
	if seated_player.hub then return false end
	seated_player.hub = p.hub
	seated_player.physical_surface_index = p.index
	return true
end
local function assert_seated_refusal()
	assert(not boarding.board(seated_player, choice))
	assert(seat_exits == 0 and seated_player.hub == source.hub, "refusal ejected the passenger")
end
for _, p in ipairs({source, target}) do
	for _, field in ipairs({"paused", "hidden", "locked", "held", "space_connection"}) do
		p[field] = true
		assert_seated_refusal()
		p[field] = nil
	end
	local uid = p.uid
	p.uid = "replacement"
	assert_seated_refusal()
	p.uid = uid
end
target.space_location.name = "fulgora"
assert_seated_refusal()
target.space_location.name = "nauvis"
seated_player.force = {name = "different force"}
assert_seated_refusal()
seated_player.force = force
env.storage.source_recovery_ready = false
assert_seated_refusal()
env.storage.source_recovery_ready = true
env.settings.global["surfexp-platform-boarding"].value = false
assert_seated_refusal()
env.settings.global["surfexp-platform-boarding"].value = true
assert(boarding.board(seated_player, choice), "seated passenger cannot board another platform")
assert(seat_exits == 1 and seated_player.physical_surface_index == target.index and seated_player.hub == target.hub)
seated_player.physical_surface_index, seated_player.hub = source.index, source.hub
seated_player.enter_space_platform = function() return false end
assert(not boarding.board(seated_player, choice))
assert(seated_player.physical_surface_index == source.index)
print("PASS a refused boarding (paused, hidden, in-flight or transfer-owned platform, replaced identity, location, force, recovery gate, map setting) never ejects the passenger, and an engine refusal keeps the source location")

local counter = 0
local function gui(parent, values)
	local element = values or {}
	counter = counter + 1
	element.valid, element.index, element.style = true, counter, {}
	element.tags = element.tags or {}
	element.children = {}
	element.add = function(spec)
		local child = gui(element, spec)
		element.children[#element.children + 1] = child
		if spec.name then element[spec.name] = child end
		return child
	end
	element.destroy = function()
		element.valid = false
		if parent and element.name then parent[element.name] = nil end
	end
	return element
end
local ui_player = {index = 1, gui = {top = gui(), left = gui(), screen = gui()},
	display_scale = 1, display_resolution = {width = 1600, height = 1000}, force = force, controller_type = 2}
ui_player.set_controller = function() end
local ui_calls = 0
local second_choice = {name = choice.name, uid = "another-target", source_uid = choice.source_uid, force = "player", index = target.index}
local ui_targets = {choice, second_choice}
local ui_env = setmetatable({storage = {surface_export_planet_policy = {default_planet = "nauvis", disabled = {}, instance_name = "One"}},
	prototypes = {space_location = {nauvis = {localised_name = "Nauvis"}}},
	defines = {controllers = {remote = 2}},
	game = {tick = 100, planets = {}, forces = {player = force}, get_player = function() return ui_player end},
	require = function()
		return {source = function() return source end, enabled = function() return true end, targets = function() return ui_targets end, board = function(_, selected)
			assert(selected.uid == second_choice.uid and selected.source_uid == choice.source_uid)
			ui_calls = ui_calls + 1
			return true
		end}
	end}, {__index = _G})
local boarding_require = ui_env.require
ui_env.require = function(name)
	if name == "modules/surface_export/interfaces/gui/instance-label" then
		return assert(loadfile(root .. "interfaces/gui/instance-label.lua", "t", ui_env))()
	end
	return boarding_require(name)
end
local panel_path = root .. "interfaces/gui/instance-panel.lua"
local panel = assert(loadfile(panel_path, "t", ui_env))()
panel.refresh_planets(ui_player)
local joined_panel = assert(loadfile(panel_path, "t", ui_env))()
joined_panel.on_gui_click{player_index = 1, element = {valid = true, name = "surfexp_instance_board", tags = {choice = 2}}}
assert(ui_calls == 1, "panel reload lost the selected persistent identity")
print("PASS boarding rows preserve distinct identities across module reload")
