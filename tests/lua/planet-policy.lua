local root = "docker/seed-data/external_plugins/surface_export/module/"
local function fixture()
	local unlocked, hidden, visible = {nauvis = true}, {}, {}
	local planets = {}
	for index, name in ipairs({"nauvis", "fulgora", "gleba"}) do
		local surface = {valid = true, index = index, name = name}
		surface.find_non_colliding_position = function() return {1, 1} end
		surface.request_to_generate_chunks = function() end
		surface.force_generate_chunk_requests = function() end
		planets[name] = {name = name, surface = surface, prototype = {localised_name = name}}
		surface.planet = planets[name]
	end
	local force = {index = 1, technologies = {}}
	force.is_space_location_unlocked = function(name) return unlocked[name] == true end
	force.unlock_space_location = function(name) unlocked[name] = true end
	force.lock_space_location = function(name) unlocked[name] = false end
	force.get_surface_hidden = function(surface) return hidden[surface.name] == true end
	force.set_surface_hidden = function(surface, value) hidden[surface.name] = value end
	force.set_script_visible = function(id, value) visible[id.name] = value end
	force.get_script_visible = function(id) return visible[id.name] end
	force.set_spawn_position = function(_, surface) force.spawn = surface.name end
	local env = setmetatable({storage = {source_recovery_epoch = "boot"}, game = {planets = planets, forces = {force}, players = {}},
		defines = {controllers = {remote = 7, cutscene = 9}}, log = function() end}, {__index = _G})
	env.game.get_surface = function(index)
		for _, planet in pairs(planets) do if planet.surface.index == index then return planet.surface end end
	end
	local policy = assert(loadfile(root .. "core/planet-policy.lua", "t", env))()
	return env, policy, force, unlocked, hidden, visible
end
local function request(planets)
	return {version = 2, epoch = "boot", planets = planets or {"fulgora"}, instanceName = "One"}
end
local env, policy, force, unlocked, hidden = fixture()
local reply = policy.apply(request())
assert(reply.success and reply.version == 2 and reply.epoch == "boot" and reply.instanceName == "One")
assert(table.concat(reply.planets, ",") == "fulgora" and table.concat(reply.applied, ",") == "fulgora", "the reply echoes the request and names what was applied")
assert(not unlocked.nauvis and not unlocked.gleba and unlocked.fulgora)
assert(hidden.nauvis and hidden.gleba and not hidden.fulgora and force.spawn == "fulgora")
local checkpoint = env.storage.surface_export_planet_policy
for _, invalid in ipairs({request({"missing"}), request({"fulgora", "missing"}), request({"fulgora", "fulgora"}), request({[1] = "fulgora", [3] = "gleba"}),
	request({fulgora = "fulgora"}), request("fulgora"), {version = 2, epoch = "boot", instanceName = "One"}, {version = 2, epoch = "boot", planets = {"fulgora"}},
	{version = 1, epoch = "boot", planets = {"fulgora"}, instanceName = "One"}, {version = 2, epoch = "old", planets = {"fulgora"}, instanceName = "One"}}) do
	assert(not pcall(policy.apply, invalid))
	assert(env.storage.surface_export_planet_policy == checkpoint)
end
unlocked.nauvis, unlocked.gleba, unlocked.fulgora = true, true, false
policy.enforce(force)
assert(not unlocked.nauvis and not unlocked.gleba and unlocked.fulgora)
force.technologies.discovery = {researched = true, prototype = {effects = {{type = "unlock-space-location", space_location = "gleba"}}}}
assert(policy.apply(request({"fulgora", "nauvis", "gleba"})).success)
assert(unlocked.nauvis and unlocked.gleba and not hidden.nauvis)
assert(policy.apply(request()).success)
local body = {valid = true, name = "character"}
local player = {valid = true, index = 1, name = "Player", character = body, physical_surface_index = 1, controller_type = 7, print = function() end}
player.exit_remote_view = function() player.controller_type = 1 end
player.teleport = function(_, surface) player.physical_surface_index = surface.index; return true end
assert(policy.rescue(player) and player.physical_surface_index == 2)
assert(player.character == body)
player.physical_surface_index = 1
env.game.planets.nauvis.surface.platform = {valid = true}
assert(policy.rescue(player) and player.physical_surface_index == 1)
env.game.planets.nauvis.surface.platform = nil
player.teleport = function() return false end
assert(not policy.rescue(player))
assert(not policy.ensure_player(player))
assert(env.storage.surface_export_pending_arrivals[1])
player.teleport = function(_, surface) player.physical_surface_index = surface.index; return true end
assert(policy.ensure_player(player) and not env.storage.surface_export_pending_arrivals[1])
assert(policy.apply(request({"fulgora", "nauvis", "gleba"})).success)
player.physical_surface_index = 1
assert(policy.ensure_player(player) and player.physical_surface_index == 1)
player.controller_type = 9
assert(not policy.ensure_player(player, true))
player.controller_type = 1
assert(policy.ensure_player(player) and player.physical_surface_index == 2)
assert(policy.apply(request({})).success)
assert(not unlocked.fulgora, "former default bypassed ordinary research after changing default")
local env2, policy2, force2, _, _, visible2 = fixture()
force2.set_script_visible({name = "nauvis"}, false)
assert(policy2.apply(request()).success)
assert(policy2.apply(request({"fulgora", "nauvis", "gleba"})).success)
assert(visible2.nauvis == false, "re-enabling erased a pre-existing script visibility override")
local env3, policy3, _, unlocked3, hidden3 = fixture()
local trench_surface = {valid = true, index = 4, name = "trench"}
trench_surface.find_non_colliding_position = function() return {1, 1} end
trench_surface.request_to_generate_chunks = function() end
trench_surface.force_generate_chunk_requests = function() end
env3.game.planets.trench = {name = "trench", surface = trench_surface, prototype = {localised_name = "trench", hidden = true}}
trench_surface.planet = env3.game.planets.trench
local function listed(planets)
	return request(planets)
end
reply = policy3.apply(listed({"fulgora"}))
assert(reply.success and reply.planets[1] == "fulgora" and #reply.planets == 1)
local applied = env3.storage.surface_export_planet_policy
assert(applied.default_planet == "fulgora" and applied.disabled.nauvis and applied.disabled.gleba, "every unlisted planet is unavailable")
assert(not applied.disabled.fulgora and not applied.disabled.trench, "a hidden planet is left as it is")
assert(not unlocked3.nauvis and not unlocked3.gleba and unlocked3.fulgora and hidden3.nauvis and not hidden3.trench)
for _, invalid in ipairs({listed({"missing"}), listed({"fulgora", "missing"}), listed("fulgora")}) do
	assert(not pcall(policy3.apply, invalid))
	assert(env3.storage.surface_export_planet_policy == applied)
end
reply = policy3.apply(listed({"gleba", "nauvis"}))
assert(table.concat(reply.applied, ",") == "gleba,nauvis", "the applied list starts with the default, then the rest by name")
applied = env3.storage.surface_export_planet_policy
assert(applied.default_planet == "gleba" and applied.disabled.fulgora and not applied.disabled.nauvis and not applied.disabled.gleba)
reply = policy3.apply(listed({}))
applied = env3.storage.surface_export_planet_policy
assert(applied.default_planet == "nauvis" and next(applied.disabled) == nil, "an empty list makes every planet available with Nauvis the default")
assert(next(reply.planets) == nil and table.concat(reply.applied, ",") == "nauvis,fulgora,gleba", "an empty list applies every visible planet, Nauvis first")
assert(next(applied.requested) == nil and table.concat(policy3.applied_planets(), ",") == "nauvis,fulgora,gleba")
reply = policy3.apply(listed({"trench", "gleba"}))
assert(env3.storage.surface_export_planet_policy.default_planet == "trench" and table.concat(reply.applied, ",") == "trench,gleba",
	"a listed hidden planet leads the applied list only as the default")
reply = policy3.apply(listed({"gleba", "trench"}))
assert(table.concat(reply.applied, ",") == "gleba", "a listed hidden planet that is not the default is not in the applied list")
assert(table.concat(env3.storage.surface_export_planet_policy.requested, ",") == "gleba,trench", "the request is kept as sent")
env3.storage.surface_export_planet_policy.requested = nil
assert(table.concat(policy3.applied_planets(), ",") == "gleba", "a policy saved by an older build still yields its applied list")
env3.storage.surface_export_planet_policy = nil
assert(policy3.applied_planets() == nil, "no policy applies no list")
print("PASS planet policy rejection, research reconciliation, re-enable, player relocation and listed-planet decisions")

local SPACE_AGE = {"nauvis", "vulcanus", "fulgora", "gleba", "aquilo", "maraxsis", "maraxsis-trench"}
local function space_age()
	local env4, policy4 = fixture()
	for _, name in ipairs(SPACE_AGE) do
		if not env4.game.planets[name] then
			local surface = {valid = true, index = #SPACE_AGE + 10, name = name}
			surface.find_non_colliding_position = function() return {1, 1} end
			surface.request_to_generate_chunks = function() end
			surface.force_generate_chunk_requests = function() end
			env4.game.planets[name] = {name = name, surface = surface, prototype = {localised_name = name, hidden = name == "maraxsis-trench"}}
			surface.planet = env4.game.planets[name]
		end
	end
	return env4, policy4
end
local function available(env4)
	local names = {}
	for _, name in ipairs(SPACE_AGE) do
		if not env4.storage.surface_export_planet_policy.disabled[name] and not env4.game.planets[name].prototype.hidden then names[#names + 1] = name end
	end
	return table.concat(names, ",")
end
local DESIRED = {{"nauvis", "maraxsis"}, {"vulcanus"}, {"fulgora"}, {"gleba", "aquilo"}}
local offered = {}
for _, list in ipairs(DESIRED) do
	local env4, policy4 = space_age()
	reply = policy4.apply(listed(list))
	assert(reply.success and table.concat(reply.applied, ",") == table.concat(list, ","), "the applied list is the desired list: " .. table.concat(reply.applied, ","))
	local sorted = {}
	for index, name in ipairs(list) do sorted[index] = name end
	table.sort(sorted, function(a, b)
		local position = {}
		for index, name in ipairs(SPACE_AGE) do position[name] = index end
		return position[a] < position[b]
	end)
	assert(available(env4) == table.concat(sorted, ","), "a desired list makes exactly its planets available: " .. available(env4))
	assert(env4.storage.surface_export_planet_policy.default_planet == list[1])
	for _, name in ipairs(list) do
		assert(not offered[name], name .. " is offered by two desired servers")
		offered[name] = true
	end
end
print("PASS each desired server list makes exactly its planets available and no planet is on two servers")
