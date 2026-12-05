local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local names = {"vulcanus", "nauvis", "pelagos", "aquilo", "gleba", "fulgora"}
local real = {["core/gateway"] = true, ["core/planet-policy"] = true, ["core/planet-route"] = true, ["core/planet-directory"] = true,
	["interfaces/remote/base"] = true, ["interfaces/remote/get-planet-directory"] = true, ["interfaces/remote-interface"] = true}

local function stub()
	return setmetatable({}, {__index = function() return stub() end, __call = function() return stub() end})
end

local function server(id, name, online, planets)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online, planets = planets}
end

local function fixture()
	local planets, locations, changes = {}, {[HUB] = {localised_name = "Gateway"}}, {count = 0}
	for index, name in ipairs(names) do
		local surface = {valid = true, index = index, name = name}
		surface.find_non_colliding_position = function() return {0, 0} end
		surface.request_to_generate_chunks = function() end
		surface.force_generate_chunk_requests = function() end
		planets[name] = {name = name, surface = surface, prototype = {hidden = false}}
		surface.planet = planets[name]
		locations[name] = {localised_name = name}
	end
	local function new_force(name, index, unlocked, researched)
		local force = {name = name, index = index, valid = true, technologies = {}, platforms = {}}
		local effects = {}
		for _, planet in ipairs(researched) do effects[#effects + 1] = {type = "unlock-space-location", space_location = planet} end
		force.technologies.travel = {researched = true, prototype = {effects = effects}}
		local function change(fn) return function(...) changes.count = changes.count + 1 return fn(...) end end
		force.is_space_location_unlocked = function(location) return unlocked[location] == true end
		force.unlock_space_location = change(function(location) unlocked[location] = true end)
		force.lock_space_location = change(function(location) unlocked[location] = false end)
		force.get_surface_hidden = function() return false end
		force.set_surface_hidden = change(function() end)
		force.get_script_visible = function() return true end
		force.set_script_visible = change(function() end)
		force.set_spawn_position = change(function() end)
		return force
	end
	local player = new_force("player", 1, {nauvis = true}, {"vulcanus", "fulgora"})
	local enemy = new_force("enemy", 2, {}, {})
	local env = setmetatable({storage = {source_recovery_epoch = "boot"}, log = function() end,
		prototypes = {space_location = locations}, defines = {space_platform_state = {}, controllers = {}},
		game = {planets = planets, forces = {player = player, enemy = enemy}, players = {}}}, {__index = _G})
	local loaded = {}
	env.require = function(name)
		local key = name:gsub("^modules/surface_export/", "")
		if loaded[key] then return loaded[key] end
		if real[key] then
			loaded[key] = assert(loadfile(root .. key .. ".lua", "t", env))()
		elseif key == "core/route-alerts" then
			loaded[key] = {raise = function() error("the directory raised an alert") end, clear = function() error("the directory cleared an alert") end}
		elseif key == "utils/surface-lock" then
			loaded[key] = {is_locked = function() return false end, destination_hold_owns_surface = function() return false end}
		else
			loaded[key] = stub()
		end
		return loaded[key]
	end
	local policy = env.require("modules/surface_export/core/planet-policy")
	local directory = env.require("modules/surface_export/core/planet-directory")
	return env, directory, policy, player, enemy, changes
end

local function apply_policy(env, policy)
	assert(policy.apply({version = 1, epoch = "boot", defaultPlanet = "nauvis", disabledPlanets = {"vulcanus", "fulgora", "aquilo", "pelagos"},
		instanceName = "Alpha"}).success)
end

local function configure(env, beta_online)
	env.storage.surface_export_config = {gateways = {[HUB] = {targets = {
		server(2, "Beta", beta_online, {"vulcanus"}),
		server(3, "Gamma", true, {"fulgora", "gleba"}),
		server(4, "Delta", false, {"fulgora"}),
		server(5, "Omega", true, {"aquilo"}),
	}}}}
end

local function by_planet(result)
	local found = {}
	for _, entry in ipairs(result.planets) do found[entry.planet] = entry end
	return found
end

local function dump(value)
	if type(value) ~= "table" then return type(value) .. ":" .. tostring(value) end
	local keys = {}
	for key in pairs(value) do keys[#keys + 1] = key end
	table.sort(keys, function(a, b) return tostring(a) < tostring(b) end)
	local parts = {}
	for _, key in ipairs(keys) do parts[#parts + 1] = tostring(key) .. "=" .. dump(value[key]) end
	return "{" .. table.concat(parts, ",") .. "}"
end

local function plain(value, path)
	local kind = type(value)
	assert(kind == "string" or kind == "number" or kind == "boolean" or kind == "table", path .. " is a " .. kind)
	if kind ~= "table" then return end
	assert(getmetatable(value) == nil, path .. " has a metatable")
	local count, strings = 0, 0
	for key, member in pairs(value) do
		count = count + 1
		if type(key) == "string" then strings = strings + 1 else assert(type(key) == "number", path .. " has a " .. type(key) .. " key") end
		plain(member, path .. "." .. tostring(key))
	end
	assert(strings == 0 or strings == count, path .. " mixes array and object keys")
	if strings == 0 then
		for index = 1, count do assert(value[index] ~= nil, path .. " is not a dense array") end
	end
end

local env, directory, policy, player, enemy, changes = fixture()
apply_policy(env, policy)
configure(env, true)
local before_storage, before_changes = dump(env.storage), changes.count
local result = directory.list(player)
assert(dump(env.storage) == before_storage and changes.count == before_changes, "listing the planets changed game state")
assert(dump(directory.list(player)) == dump(result), "two listings of the same state differ")
plain(result, "result")
assert(result.force == "player" and result.policy_applied == true and result.directory_received == true)
local order = {}
for index, entry in ipairs(result.planets) do order[index] = entry.planet end
assert(table.concat(order, ",") == "aquilo,fulgora,gleba,nauvis,pelagos,vulcanus", "planets are sorted by name: " .. table.concat(order, ","))
print("PASS the directory lists every planet once, sorted by name, without changing state, and serialises as plain data")

local planets = by_planet(result)
local nauvis = planets.nauvis
assert(nauvis.here == true and nauvis.unlocked == true and nauvis.default == true and nauvis.status == "here")
assert(#nauvis.servers == 0 and nauvis.target == nil and nauvis.reason == nil)
print("PASS a researched planet this server has is here and is the default")

local gleba = planets.gleba
assert(gleba.here == true and gleba.unlocked == false and gleba.default == false and gleba.status == "here_not_researched")
assert(gleba.target == nil and gleba.reason == nil)
assert(#gleba.servers == 1 and gleba.servers[1].name == "Gamma" and gleba.servers[1].id == 3, "a planet here still lists the other servers that have it")
print("PASS a planet this server has but has not researched says so")

local vulcanus = planets.vulcanus
assert(vulcanus.here == false and vulcanus.unlocked == false and vulcanus.default == false)
assert(vulcanus.status == "routed" and vulcanus.target == "Beta" and vulcanus.reason == nil)
assert(#vulcanus.servers == 1 and vulcanus.servers[1].id == 2 and vulcanus.servers[1].name == "Beta" and vulcanus.servers[1].online == true)
vulcanus.servers[1].name = "changed"
assert(env.storage.surface_export_config.gateways[HUB].targets[1].instanceName == "Beta", "the directory hands out the stored server records")
print("PASS a researched planet on exactly one online server is routed to it")

local fulgora = planets.fulgora
assert(fulgora.here == false and fulgora.status == "waiting" and fulgora.reason == "more than one server has this planet" and fulgora.target == nil)
assert(#fulgora.servers == 2 and fulgora.servers[1].name == "Gamma" and fulgora.servers[1].online == true
	and fulgora.servers[2].name == "Delta" and fulgora.servers[2].online == false)
print("PASS a planet on two servers is listed with both and waits")

local aquilo = planets.aquilo
assert(aquilo.here == false and aquilo.status == "waiting" and aquilo.reason == "it is not researched" and aquilo.target == nil)
assert(#aquilo.servers == 1 and aquilo.servers[1].name == "Omega")
print("PASS a planet on another server that this force has not researched waits")

local pelagos = planets.pelagos
assert(pelagos.here == false and #pelagos.servers == 0 and pelagos.status == "nowhere" and pelagos.reason == "no server has this planet")
print("PASS a planet no server has is nowhere")

configure(env, false)
vulcanus = by_planet(directory.list(player)).vulcanus
assert(vulcanus.status == "waiting" and vulcanus.reason == "Beta is offline" and vulcanus.target == nil)
assert(#vulcanus.servers == 1 and vulcanus.servers[1].online == false)
configure(env, true)
print("PASS a planet whose server is offline waits and says which server")

for _, case in ipairs({"vulcanus", "fulgora", "aquilo", "pelagos", "nauvis", "gleba"}) do
	local _, target, reason = env.require("modules/surface_export/core/planet-route").resolve(player, {station = case})
	local entry = by_planet(directory.list(player))[case]
	assert(entry.reason == reason and (target and target.instanceName or nil) == entry.target, case .. " differs from the route's verdict")
end
print("PASS every verdict and reason is the route's own")

local enemy_result = directory.list(enemy)
local enemy_planets = by_planet(enemy_result)
assert(enemy_result.force == "enemy" and enemy_planets.vulcanus.status == "waiting" and enemy_planets.vulcanus.reason == "it is not researched")
assert(enemy_planets.nauvis.status == "here", "the default planet is unlocked for every force")
print("PASS research is read for the force asked about")

env.storage.surface_export_config = {gateways = {[HUB] = {targets = {}}}}
result = directory.list(player)
assert(result.directory_received == true and #by_planet(result).vulcanus.servers == 0 and by_planet(result).vulcanus.status == "nowhere")
env.storage.surface_export_config = nil
result = directory.list(player)
plain(result, "result")
assert(result.policy_applied == true and result.directory_received == false and #result.planets == #names)
for _, entry in ipairs(result.planets) do assert(#entry.servers == 0, entry.planet .. " lists servers without a directory") end
assert(by_planet(result).vulcanus.status == "nowhere" and by_planet(result).nauvis.status == "here")
print("PASS without a Gateway directory every planet is listed with no servers and the result says so")

env, directory, policy, player = fixture()
configure(env, true)
result = directory.list(player)
plain(result, "result")
assert(result.policy_applied == false and result.directory_received == true and #result.planets == #names)
planets = by_planet(result)
for _, entry in ipairs(result.planets) do
	assert(entry.here == true and entry.default == false and entry.target == nil and entry.reason == nil, entry.planet .. " without a policy")
end
assert(planets.nauvis.status == "here" and planets.vulcanus.status == "here_not_researched" and planets.vulcanus.unlocked == false)
assert(#planets.vulcanus.servers == 1 and planets.vulcanus.servers[1].name == "Beta")
env.storage.surface_export_config = nil
result = directory.list(player)
assert(result.policy_applied == false and result.directory_received == false and #result.planets == #names)
print("PASS without a planet policy every planet is here and none is called the default")

local registered
env, directory, policy, player = fixture()
env.remote = {add_interface = function(name, api) assert(name == "surface_export") registered = api end}
env.require("modules/surface_export/interfaces/remote-interface").register()
apply_policy(env, policy)
configure(env, true)
assert(type(registered.get_planet_directory) == "function", "the planet directory is not on the remote interface")
result = registered.get_planet_directory()
plain(result, "result")
assert(result.force == "player" and by_planet(result).vulcanus.status == "routed" and dump(result) == dump(directory.list(player)))
result = registered.get_planet_directory("enemy")
assert(result.force == "enemy" and by_planet(result).vulcanus.status == "waiting")
result = registered.get_planet_directory("missing")
assert(result.error == "no force named missing" and result.planets == nil)
print("PASS remote get_planet_directory lists the player force by default, a named force on request, and refuses an unknown force")
