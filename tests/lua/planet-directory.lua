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

local env, directory, policy, player, _, changes = fixture()
apply_policy(env, policy)
configure(env, true)
local before_storage, before_changes = dump(env.storage), changes.count
local result = directory.list(player)
assert(dump(env.storage) == before_storage and changes.count == before_changes, "listing the planets changed game state")
plain(result, "result")
assert(result.force == "player" and result.policy_applied == true and result.directory_present == true and result.instance_name == "Alpha"
	and table.concat(result.applied_planets, ",") == "nauvis,gleba" and table.concat(result.requested_planets, ",") == "nauvis,gleba",
	"the directory reports the applied policy, its instance name and the list it was applied from")
local function targets(listing)
	local parts = {}
	for _, target in ipairs(listing.gateway_targets) do
		parts[#parts + 1] = table.concat({tostring(target.id), target.name, tostring(target.online), target.planets and table.concat(target.planets, "+") or "none"}, ":")
	end
	return table.concat(parts, ",")
end
env.storage.surface_export_config.gateways[HUB].targets[5] = {instanceId = 6, instanceName = "Bare", targetGateway = HUB, online = false}
env.storage.surface_export_config.gateways[HUB].targets[6] = server(7, "Empty", true, {})
local raw = directory.list(player)
plain(raw, "raw")
assert(targets(raw) == "2:Beta:true:vulcanus,3:Gamma:true:fulgora+gleba,4:Delta:false:fulgora,5:Omega:true:aquilo,6:Bare:false:none,7:Empty:true:",
	"every Gateway target is reported as received, with or without a planet list: " .. targets(raw))
configure(env, true)
print("PASS the directory reports the applied policy and every Gateway target as received, without changing state, as plain data")

local planets = by_planet(result)
local nauvis, gleba, vulcanus, fulgora = planets.nauvis, planets.gleba, planets.vulcanus, planets.fulgora
assert(nauvis.here == true and nauvis.unlocked == true and nauvis.default == true and nauvis.status == "here" and #nauvis.other_servers == 0,
	"a researched planet this server has is here and is the default")
assert(gleba.here == true and gleba.unlocked == false and gleba.default == false and gleba.status == "here_not_researched"
	and gleba.reason == "it is not researched on this server" and #gleba.other_servers == 1 and gleba.other_servers[1].id == 3,
	"a planet this server has but has not researched says so, and still lists the other servers that have it")
assert(vulcanus.here == false and vulcanus.status == "routed" and vulcanus.target == "Beta" and #vulcanus.other_servers == 1
	and vulcanus.other_servers[1].online == true, "a researched planet on exactly one online server is routed to it")
assert(fulgora.status == "waiting" and fulgora.reason == "more than one server has this planet; stop at the Gateway and choose one"
	and #fulgora.other_servers == 2 and fulgora.other_servers[2].name == "Delta" and fulgora.other_servers[2].online == false,
	"a planet on two servers is listed with both and waits")
assert(planets.pelagos.status == "nowhere" and planets.trench.hidden == true, "a planet no server has is nowhere, and a hidden planet is flagged")
local route = env.require("modules/surface_export/core/planet-route")
for _, case in ipairs(names) do
	local _, target, reason = route.detour(player, {station = case})
	local entry = by_planet(directory.list(player))[case]
	assert(entry.reason == reason and (target and target.instanceName or nil) == entry.target, case .. " differs from the route's verdict")
end
print("PASS every planet is listed with its status, and every verdict and reason is the route's own")

env.storage.surface_export_config = nil
result = directory.list(player)
assert(result.directory_present == false and by_planet(result).vulcanus.status == "unknown"
	and by_planet(result).vulcanus.reason == "the Gateway has not received its server list yet",
	"without a Gateway directory a planet this server lacks is unknown and the result says so")
print("PASS without a Gateway directory a planet this server lacks is unknown and the result says so")

env, directory, policy, player = fixture()
configure(env, true)
result = directory.list(player)
assert(result.policy_applied == false and result.instance_name == nil and result.applied_planets == nil and result.requested_planets == nil,
	"no policy, instance name or applied list is reported before a policy is applied")
for _, entry in ipairs(result.planets) do
	assert(entry.here == true and entry.default == false, entry.planet .. " without a policy")
end
print("PASS without a planet policy every planet is here and none is called the default")

local registered
env, directory, policy, player = fixture()
env.remote = {add_interface = function(name, api) assert(name == "surface_export") registered = api end}
env.require("modules/surface_export/interfaces/remote-interface").register()
apply_policy(env, policy)
configure(env, true)
result = registered.get_planet_directory()
assert(result.force == "player" and dump(result) == dump(directory.list(player)), "remote get_planet_directory lists the player force by default")
result = registered.get_planet_directory("enemy")
assert(result.force == "enemy" and by_planet(result).vulcanus.status == "waiting" and by_planet(result).vulcanus.reason == "it is not researched",
	"a named force is listed with its own research")
assert(registered.get_planet_directory("missing").error == "no force named missing", "an unknown force is refused")
assert(registered.get_planet_directory(1).error == "the force name must be a string", "a force name that is not a string is refused")
local encoded = registered.get_planet_directory_json()
assert(type(encoded) == "string" and encoded:find("\"other_servers\":[]", 1, true) and not encoded:find("\"other_servers\":{}", 1, true),
	"an empty server list must encode as a JSON array")
env.storage.surface_export_config = {gateways = {[HUB] = {targets = "malformed"}}}
local ok, refused = pcall(registered.get_planet_directory)
assert(ok and type(refused.error) == "string" and refused.planets == nil, "a malformed Gateway directory must be refused, not thrown")
print("PASS remote get_planet_directory lists a force on request, refuses an unknown force or a malformed directory, and encodes an empty server list as []")
