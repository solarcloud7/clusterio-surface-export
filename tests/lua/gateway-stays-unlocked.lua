-- The game locks every place that only a script had unlocked when it resets a force, and a new force starts with
-- none. Measured in Factorio 2.1.25. Runs the real event handlers, Gateway and planet policy.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB, OTHER = "surfexp_gateway_hub", "surfexp_gateway_old"

local function force_named(name, index)
	local open = {}
	return {name = name, index = index, technologies = {}, open = open,
		is_space_location_unlocked = function(place) return open[place] == true end,
		unlock_space_location = function(place) open[place] = true end,
		lock_space_location = function(place) open[place] = nil end}
end
local player, fresh = force_named("player", 1), force_named("fresh", 2)
local forces = {player = player}

local env = setmetatable({
	storage = {},
	defines = {events = setmetatable({}, {__index = function(_, name) return name end}), space_platform_state = {}},
	prototypes = {custom_input = {}, space_location = {[HUB] = {}, [OTHER] = {}, nauvis = {}}},
	game = {tick = 1, forces = forces, players = {}, connected_players = {}, planets = {}},
	log = function() end,
}, {__index = _G})
local loaded = {["modules/clusterio/api"] = {events = {on_server_startup = "startup", on_instance_updated = "updated"}}}
function env.require(name)
	if not loaded[name] then
		local real = name:match("/(core/gateway)$") or name:match("/(core/planet%-policy)$")
		loaded[name] = real and assert(loadfile(root .. real .. ".lua", "t", env))()
			or setmetatable({}, {__index = function() return function() end end})
	end
	return loaded[name]
end
local events = assert(loadfile(root .. "control.lua", "t", env))().events

local function reset(force) for place in pairs(force.open) do force.open[place] = nil end end

events.startup()
assert(player.open[HUB], "the Gateway is not unlocked when the server starts")

for _, name in ipairs({"on_technology_effects_reset", "on_force_reset"}) do
	reset(player)
	assert(events[name], "nothing answers " .. name)
	events[name]({name = name, force = player})
	assert(player.open[HUB], "the Gateway stays locked after " .. name)
	assert(not player.open[OTHER], "a gateway that is not in use was unlocked after " .. name)
	assert(not player.open.nauvis, "a planet was unlocked after " .. name)
end

forces.fresh = fresh
events.on_force_created({name = "on_force_created", force = fresh})
assert(fresh.open[HUB], "the Gateway stays locked for a new force")

print("PASS the Gateway stays unlocked after a reset of a force and for a new force")
