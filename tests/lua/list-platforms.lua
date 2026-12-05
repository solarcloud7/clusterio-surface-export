local root = "docker/seed-data/external_plugins/surface_export/module/"

local modules = {
	["modules/surface_export/utils/surface-lock"] = {get_lock_data = function() return nil end, is_locked = function() return false end},
	["modules/surface_export/utils/game-utils"] = {platform_has_hub = function() return true end},
	["modules/surface_export/core/source-recovery"] = {platform_uid = function() return "uid-1" end},
	["modules/surface_export/utils/platform-lineage"] = {get = function() return "lineage-1", 1 end},
}
local platform = {
	valid = true, index = 3, name = "Ship", speed = 1.5, state = 1, space_location = nil,
	surface = {valid = true, index = 9, name = "platform-3", find_entities_filtered = function() return {} end},
	schedule = {current = 1, records = {{station = "vulcanus"}}},
}
local env = setmetatable({
	storage = {platform_flight_data = {Ship = {departure_tick = 5, estimated_duration_ticks = 900}}},
	defines = {space_platform_state = {on_the_path = 1, waiting_at_station = 2, waiting_for_departure = 3, no_path = 4, no_schedule = 5, paused = 6}},
	game = {forces = {player = {name = "player", platforms = {platform}}}},
	log = function() end,
	require = function(name) return assert(modules[name], name) end,
}, {__index = _G})
local list_platforms = assert(loadfile(root .. "interfaces/remote/list-platforms.lua", "t", env))()

local rows = list_platforms("player")
assert(#rows == 1, "the in-flight platform was not listed")
local row = rows[1]
for key in pairs(row) do
	assert(not key:find("estimate", 1, true), "the listing still carries a flight-time estimate field: " .. key)
	assert(not key:find("departure", 1, true), "the listing still carries a departure field: " .. key)
end
assert(row.current_target == "vulcanus" and row.state == "on_the_path" and row.speed == 1.5, "the in-flight listing fields changed")

print("PASS a platform listing carries no flight-time estimate or departure tick, even when an older save stored them")
