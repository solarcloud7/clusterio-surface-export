local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local names = {"vulcanus", "nauvis", "trench", "pelagos", "aquilo", "gleba", "fulgora"}
local hidden_planets = {trench = true}
local real = {["core/gateway"] = true, ["core/planet-policy"] = true, ["core/planet-route"] = true, ["core/planet-directory"] = true,
	["core/json"] = true, ["interfaces/remote/base"] = true, ["interfaces/remote/get-planet-directory"] = true,
	["interfaces/remote-interface"] = true}

local function stub()
	return setmetatable({}, {__index = function() return stub() end, __call = function() return stub() end})
end

local function server(id, name, online, planets)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online, planets = planets}
end

local function fixture()
	local planets, locations, changes, logs = {}, {[HUB] = {localised_name = "Gateway"}}, {count = 0}, {}
	for index, name in ipairs(names) do
		local surface = {valid = true, index = index, name = name}
		surface.find_non_colliding_position = function() return {0, 0} end
		surface.request_to_generate_chunks = function() end
		surface.force_generate_chunk_requests = function() end
		planets[name] = {name = name, surface = surface, prototype = {hidden = hidden_planets[name] == true}}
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
	local player = new_force("player", 1, {nauvis = true, [HUB] = true}, {"vulcanus", "fulgora"})
	local enemy = new_force("enemy", 2, {[HUB] = true}, {})
	local env = setmetatable({storage = {source_recovery_epoch = "boot"}, log = function(message) logs[#logs + 1] = message end,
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
	return env, directory, policy, player, enemy, changes, logs
end

local function apply_policy(env, policy, planets)
	assert(policy.apply({version = 2, epoch = "boot", instanceName = "Alpha", planets = planets or {"nauvis", "gleba"}}).success)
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
assert(result.force == "player" and result.policy_applied == true and result.directory_present == true and result.error == nil)
assert(result.instance_name == "Alpha", "the instance name the applied policy recorded is reported")
assert(table.concat(result.applied_planets, ",") == "nauvis,gleba" and table.concat(result.requested_planets, ",") == "nauvis,gleba",
	"the directory reports the applied list and the list it was applied from")
result.requested_planets[1] = "changed"
assert(env.storage.surface_export_planet_policy.requested[1] == "nauvis", "the directory hands out a copy of the requested list")
result = directory.list(player)
local function targets(listing)
	local parts = {}
	for _, target in ipairs(listing.gateway_targets) do
		parts[#parts + 1] = table.concat({tostring(target.id), target.name, tostring(target.online), target.planets and table.concat(target.planets, "+") or "none"}, ":")
	end
	return table.concat(parts, ",")
end
assert(targets(result) == "2:Beta:true:vulcanus,3:Gamma:true:fulgora+gleba,4:Delta:false:fulgora,5:Omega:true:aquilo", targets(result))
env.storage.surface_export_config.gateways[HUB].targets[5] = {instanceId = 6, instanceName = "Bare", targetGateway = HUB, online = false}
env.storage.surface_export_config.gateways[HUB].targets[6] = server(7, "Empty", true, {})
local raw = directory.list(player)
plain(raw, "raw")
assert(targets(raw) == "2:Beta:true:vulcanus,3:Gamma:true:fulgora+gleba,4:Delta:false:fulgora,5:Omega:true:aquilo,6:Bare:false:none,7:Empty:true:",
	"every Gateway target is reported as received, with or without a planet list: " .. targets(raw))
configure(env, true)
print("PASS the directory reports the applied policy's instance name and every Gateway target as received")
local order = {}
for index, entry in ipairs(result.planets) do order[index] = entry.planet end
assert(table.concat(order, ",") == "aquilo,fulgora,gleba,nauvis,pelagos,trench,vulcanus", "planets are sorted by name: " .. table.concat(order, ","))
print("PASS the directory lists every planet once, sorted by name, without changing state, and serialises as plain data")

local planets = by_planet(result)
local nauvis = planets.nauvis
assert(nauvis.here == true and nauvis.hidden == false and nauvis.unlocked == true and nauvis.default == true and nauvis.status == "here")
assert(#nauvis.other_servers == 0 and nauvis.target == nil and nauvis.reason == nil)
print("PASS a researched planet this server has is here and is the default")

local gleba = planets.gleba
assert(gleba.here == true and gleba.unlocked == false and gleba.default == false and gleba.status == "here_not_researched")
assert(gleba.target == nil and gleba.reason == "it is not researched on this server")
assert(#gleba.other_servers == 1 and gleba.other_servers[1].name == "Gamma" and gleba.other_servers[1].id == 3,
	"a planet here still lists the other servers that have it")
print("PASS a planet this server has but has not researched says so with the route's reason")

local vulcanus = planets.vulcanus
assert(vulcanus.here == false and vulcanus.hidden == false and vulcanus.unlocked == false and vulcanus.default == false)
assert(vulcanus.status == "routed" and vulcanus.target == "Beta" and vulcanus.reason == nil)
assert(#vulcanus.other_servers == 1 and vulcanus.other_servers[1].id == 2 and vulcanus.other_servers[1].name == "Beta"
	and vulcanus.other_servers[1].online == true)
vulcanus.other_servers[1].name = "changed"
assert(env.storage.surface_export_config.gateways[HUB].targets[1].instanceName == "Beta", "the directory hands out the stored server records")
print("PASS a researched planet on exactly one online server is routed to it")

local fulgora = planets.fulgora
assert(fulgora.here == false and fulgora.status == "waiting" and fulgora.reason == "more than one server has this planet; stop at the Gateway and choose one" and fulgora.target == nil)
assert(#fulgora.other_servers == 2 and fulgora.other_servers[1].name == "Gamma" and fulgora.other_servers[1].online == true
	and fulgora.other_servers[2].name == "Delta" and fulgora.other_servers[2].online == false)
print("PASS a planet on two servers is listed with both and waits")

local aquilo = planets.aquilo
assert(aquilo.here == false and aquilo.status == "waiting" and aquilo.reason == "it is not researched" and aquilo.target == nil)
assert(#aquilo.other_servers == 1 and aquilo.other_servers[1].name == "Omega")
print("PASS a planet on another server that this force has not researched waits")

local pelagos = planets.pelagos
assert(pelagos.here == false and #pelagos.other_servers == 0 and pelagos.status == "nowhere" and pelagos.reason == "no server has this planet")
print("PASS a planet no server has is nowhere")

local trench = planets.trench
assert(trench.hidden == true and trench.here == true and trench.status == "here_not_researched", "a hidden planet the list omits stays here")
print("PASS a hidden planet is listed and flagged")

configure(env, false)
vulcanus = by_planet(directory.list(player)).vulcanus
assert(vulcanus.status == "waiting" and vulcanus.reason == "Beta is offline" and vulcanus.target == nil)
assert(#vulcanus.other_servers == 1 and vulcanus.other_servers[1].online == false)
configure(env, true)
print("PASS a planet whose server is offline waits and says which server")

player.lock_space_location(HUB)
vulcanus = by_planet(directory.list(player)).vulcanus
assert(vulcanus.status == "waiting" and vulcanus.target == nil and vulcanus.reason == "the Gateway is not available on this server")
player.unlock_space_location(HUB)
assert(by_planet(directory.list(player)).vulcanus.status == "routed")
print("PASS a planet on another server waits while the Gateway is locked for the force")

local route = env.require("modules/surface_export/core/planet-route")
for _, case in ipairs(names) do
	local _, target, reason = route.detour(player, {station = case})
	local entry = by_planet(directory.list(player))[case]
	assert(entry.reason == reason and (target and target.instanceName or nil) == entry.target, case .. " differs from the route's verdict")
end
print("PASS every verdict and reason is the route's own")

local enemy_result = directory.list(enemy)
local enemy_planets = by_planet(enemy_result)
assert(enemy_result.force == "enemy" and enemy_planets.vulcanus.status == "waiting" and enemy_planets.vulcanus.reason == "it is not researched")
assert(enemy_planets.nauvis.status == "here", "the default planet is unlocked for every force")
print("PASS research is read for the force asked about")

assert(directory.list(nil).error == "no valid force" and directory.list({valid = false}).error == "no valid force")
print("PASS a missing or invalid force is refused without throwing")

env.storage.surface_export_config = {gateways = {[HUB] = {targets = {}}}}
result = directory.list(player)
assert(result.directory_present == true and #by_planet(result).vulcanus.other_servers == 0 and by_planet(result).vulcanus.status == "nowhere")
assert(by_planet(result).vulcanus.reason == "no server has this planet")
env.storage.surface_export_config = {gateways = {[HUB] = {targets = {}, unlinkedPlanets = {"vulcanus"}}}}
result = directory.list(player)
assert(by_planet(result).vulcanus.status == "nowhere" and by_planet(result).vulcanus.reason == "no linked server has this planet"
	and #by_planet(result).vulcanus.other_servers == 0, "a planet only an unlinked server has is nowhere and says no linked server has it")
assert(#result.gateway_targets == 0, "an unlinked server is not a Gateway target")
print("PASS a planet only an unlinked server has says no linked server has it")
env.storage.surface_export_config = nil
result = directory.list(player)
plain(result, "result")
assert(result.policy_applied == true and result.directory_present == false and #result.planets == #names and #result.gateway_targets == 0)
for _, entry in ipairs(result.planets) do assert(#entry.other_servers == 0, entry.planet .. " lists servers without a directory") end
planets = by_planet(result)
assert(planets.vulcanus.status == "unknown" and planets.vulcanus.reason == "the Gateway has not received its server list yet" and planets.vulcanus.target == nil)
assert(planets.pelagos.status == "unknown" and planets.nauvis.status == "here" and planets.gleba.status == "here_not_researched")
print("PASS without a Gateway directory a planet this server lacks is unknown and the result says so")

env, directory, policy, player = fixture()
apply_policy(env, policy, {})
configure(env, true)
result = directory.list(player)
planets = by_planet(result)
for _, entry in ipairs(result.planets) do assert(entry.here == true, entry.planet .. " is unavailable under an empty list") end
assert(planets.nauvis.default == true and table.concat(result.applied_planets, ",") == "nauvis,aquilo,fulgora,gleba,pelagos,vulcanus",
	"an empty list applies every visible planet, Nauvis first: " .. table.concat(result.applied_planets, ","))
assert(next(result.requested_planets) == nil)
env.storage.surface_export_planet_policy.requested = nil
result = directory.list(player)
assert(result.requested_planets == nil and result.applied_planets[1] == "nauvis", "a policy saved by an older build reports no requested list")
print("PASS an empty list applies every visible planet with Nauvis the default, and an older policy reports no requested list")

env, directory, policy, player = fixture()
configure(env, true)
result = directory.list(player)
plain(result, "result")
assert(result.policy_applied == false and result.directory_present == true and #result.planets == #names)
assert(result.instance_name == nil, "no instance name is reported before a policy is applied")
assert(result.applied_planets == nil and result.requested_planets == nil, "no applied list is reported before a policy is applied")
planets = by_planet(result)
for _, entry in ipairs(result.planets) do
	assert(entry.here == true and entry.default == false and entry.target == nil, entry.planet .. " without a policy")
end
assert(planets.nauvis.status == "here" and planets.vulcanus.status == "here_not_researched" and planets.vulcanus.unlocked == false)
assert(#planets.vulcanus.other_servers == 1 and planets.vulcanus.other_servers[1].name == "Beta")
env.storage.surface_export_config = nil
result = directory.list(player)
assert(result.policy_applied == false and result.directory_present == false and #result.planets == #names)
print("PASS without a planet policy every planet is here and none is called the default")

local registered, logs
env, directory, policy, player, _, _, logs = fixture()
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
result = registered.get_planet_directory(1)
assert(result.error == "the force name must be a string" and result.planets == nil)
print("PASS remote get_planet_directory lists the player force by default, a named force on request, and refuses an unknown or non-string force")

local encoded = registered.get_planet_directory_json()
assert(type(encoded) == "string" and encoded:find("\"other_servers\":[]", 1, true) and not encoded:find("\"other_servers\":{}", 1, true),
	"an empty server list must encode as a JSON array")
assert(encoded:find("\"planet\":\"vulcanus\"", 1, true) and encoded:find("\"status\":\"routed\"", 1, true))
print("PASS remote get_planet_directory_json encodes an empty server list as []")

env.storage.surface_export_config = {gateways = {[HUB] = {targets = "malformed"}}}
local before_logs = #logs
local ok, refused = pcall(registered.get_planet_directory)
assert(ok and type(refused.error) == "string" and refused.planets == nil, "a malformed Gateway directory must be refused, not thrown")
assert(#logs == before_logs + 1 and logs[#logs]:find("Planet directory failed", 1, true), "the refusal is logged")
print("PASS a malformed Gateway directory is refused with an error and logged")
