local root = "docker/seed-data/external_plugins/surface_export/module/"

local modules = {
	["modules/surface_export/utils/surface-lock"] = {get_lock_data = function() return nil end, is_locked = function() return false end},
	["modules/surface_export/utils/game-utils"] = {platform_has_hub = function() return true end},
	["modules/surface_export/core/source-recovery"] = {platform_uid = function() return "uid-1" end},
	["modules/surface_export/utils/platform-lineage"] = {get = function() return "lineage-1", 1 end},
	["modules/surface_export/core/transfer-refusal"] = assert(loadfile(root .. "core/transfer-refusal.lua", "t", setmetatable({storage = {source_recovery_ready = true}}, {__index = _G})))(),
}
local platform = {
	valid = true, index = 3, name = "Ship", force = {name = "player"}, speed = 1.5, state = 1, space_location = nil,
	surface = {valid = true, index = 9, name = "platform-3", find_entities_filtered = function() return {} end},
	schedule = {current = 1, records = {{station = "vulcanus"}}},
}
local env = setmetatable({
	defines = {space_platform_state = {on_the_path = 1, waiting_at_station = 2, waiting_for_departure = 3, no_path = 4, no_schedule = 5, paused = 6}},
	game = {forces = {player = {name = "player", platforms = {platform}}}},
	log = function() end,
	require = function(name) return assert(modules[name], name) end,
}, {__index = _G})
local list_platforms = assert(loadfile(root .. "interfaces/remote/list-platforms.lua", "t", env))()

local rows = list_platforms("player")
assert(#rows == 1 and rows[1].current_target == "vulcanus" and rows[1].state == "on_the_path" and rows[1].speed == 1.5,
	"an in-flight platform is listed with where it is going, its state and its speed")

assert(rows[1].transfer_refusal:find("flying", 1, true), "the list does not say that this platform cannot be sent now")
platform.space_location = {valid = true, name = "vulcanus"}
assert(list_platforms("player")[1].transfer_refusal == nil, "a parked platform was listed as one that cannot be sent")
print("PASS a platform listing shows an in-flight platform's destination, state and speed, and why it cannot be sent")
