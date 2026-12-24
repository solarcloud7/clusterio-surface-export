local root = "docker/seed-data/external_plugins/surface_export/module/"
local FRAME = "surfexp_gateway_frame"

local counter = 0
local function gui(parent, values)
	local element = values or {}
	counter = counter + 1
	element.valid, element.index, element.style = true, counter, {}
	element.tags = element.tags or {}
	element.children = {}
	element.enabled = element.enabled ~= false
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
local function find(element, predicate)
	for _, child in ipairs(element.children) do
		if predicate(child) then return child end
		local nested = find(child, predicate)
		if nested then return nested end
	end
end
local function named(element, name) return find(element, function(child) return child.name == name end) end
local function captioned(element, text)
	return find(element, function(child)
		if type(child.caption) == "string" then return child.caption:find(text, 1, true) ~= nil end
		if type(child.caption) == "table" then return table.concat(child.caption, ""):find(text, 1, true) ~= nil end
		return false
	end)
end

local parked, locked, releasing = "surfexp_gateway_hub", false, false
local gateway_targets = {{instanceId = 2, instanceName = "Two", targetGateway = "surfexp_gateway_hub", online = true}}
local platform = {valid = true, index = 7, name = "Ship", force = {name = "player"}, space_location = {name = "surfexp_gateway_hub"}}
local transfer_refusal = assert(loadfile(root .. "core/transfer-refusal.lua", "t", setmetatable({storage = {source_recovery_ready = true}}, {__index = _G})))()
local force = {name = "player", platforms = {[7] = platform}}
platform.surface = {platform = platform}
local started = {}
local passenger_calls, start_error = {}, nil
local lock_state, released_locks = nil, 0
local player = {index = 1, valid = true, connected = true, physical_surface_index = 70, gui = {screen = gui()}, printed = {}}
player.print = function(message) player.printed[#player.printed + 1] = message end

local env = setmetatable({
	storage = {},
	game = {tick = 1000, forces = {player = force}, get_player = function() return player end,
		get_surface = function(index) return index == 70 and platform.surface or nil end},
	prototypes = {space_location = {surfexp_gateway_hub = {localised_name = "Gateway Hub"}, fulgora = {localised_name = "Fulgora"}, gleba = {localised_name = "Gleba"}}},
	helpers = {is_valid_sprite_path = function() return true end},
	log = function() end,
}, {__index = _G})
env.require = function(name)
	if name:find("platform-identity", 1, true) then return function(p) return "uid:" .. p.index end end
	if name:find("transfer-refusal", 1, true) then return transfer_refusal end
	if name:find("gateway-guard", 1, true) then return assert(loadfile(root .. "core/gateway-guard.lua", "t", env))() end
	if name:find("transfer-trigger", 1, true) then
		return {start = function(_, index, instance, gateway, route_stop)
			started[#started + 1] = {index, instance, gateway, parked_before = #passenger_calls, route_stop = route_stop}
			if start_error == "throw" then
				lock_state = {kind = "transfer"}
				error("injected start exception")
			end
			if start_error then return nil, start_error end
			return "job-" .. #started
		end}
	end
	if name:find("passenger-transit", 1, true) then
		return {
			park = function(p, target, gateway, players)
				passenger_calls[#passenger_calls + 1] = {"park", p.index, target.instanceId, gateway, #players}
				return {players[1].index}
			end,
			assign_job = function(parked_list, job) passenger_calls[#passenger_calls + 1] = {"assign", parked_list[1], job} end,
			return_parked = function(parked_list) passenger_calls[#passenger_calls + 1] = {"return", parked_list[1]} end,
		}
	end
	if name:find("surface-lock", 1, true) then
		return {is_locked = function() return locked end, is_releasing = function() return releasing end, get_lock_data = function() return lock_state end,
			unlock_current_lock = function(_, observed)
				assert(observed == lock_state, "the observed lock should be released")
				lock_state, released_locks = nil, released_locks + 1
				return true
			end}
	end
	return {
		get_gateway_config = function() return {targets = gateway_targets} end,
		parked_at_gateway = function() return parked end,
		location_label = function(name) return name end,
		collect_passengers = function() return {player}, 0 end,
		passenger_count = function(players, characters) return math.max(#players, characters) end,
	}
end
local dialog = assert(loadfile(root .. "interfaces/gui/gateway-transfer.lua", "t", env))()

gateway_targets = {
	{instanceId = 2, instanceName = "Two", targetGateway = "surfexp_gateway_hub", online = false},
	{instanceId = 3, instanceName = "Three", targetGateway = "surfexp_gateway_hub", online = true},
}
assert(dialog.open(player, platform, "surfexp_gateway_hub"))
local frame = player.gui.screen[FRAME]
assert(not named(frame, "surfexp_gw_target_1").enabled and captioned(frame, "Offline"), "offline destinations should be disabled")
gateway_targets[1].online = true
dialog.refresh_open()
frame = player.gui.screen[FRAME]
dialog.on_gui_click{player_index = 1, element = named(frame, "surfexp_gw_target_1")}
frame = player.gui.screen[FRAME]
dialog.on_gui_click{player_index = 1, element = named(frame, "surfexp_gw_transfer")}
assert(#started == 1 and started[1][1] == 7 and started[1][2] == 2 and not player.gui.screen[FRAME], "Transfer should start the chosen destination and close")
assert(started[1].route_stop == nil, "a transfer chosen in the Gateway window names no route stop")
assert(started[1].parked_before == 1 and passenger_calls[1][1] == "park" and passenger_calls[1][3] == 2 and passenger_calls[1][5] == 1,
	"passengers should be parked before the transfer starts")
assert(passenger_calls[2][1] == "assign" and passenger_calls[2][2] == 1 and passenger_calls[2][3] == "job-1",
	"the started job should be recorded on the parked passengers")
print("PASS an offline destination cannot be chosen, and pressing Transfer parks the passengers and starts the chosen transfer")

assert(dialog.open(player, platform, "surfexp_gateway_hub"))
parked = nil
dialog.platform_state_changed(platform)
frame = player.gui.screen[FRAME]
assert(not named(frame, "surfexp_gw_transfer").enabled and captioned(frame, "left the gateway"), "a departed platform should not offer Transfer")
parked = "surfexp_gateway_hub"
dialog.close(player)
gateway_targets = {}
assert(not dialog.open(player, platform, "surfexp_gateway_hub") and not player.gui.screen[FRAME],
	"a gateway without destinations should not open the dialog")
assert(player.printed[#player.printed] == "No linked server is available; an administrator links servers on the Gateways page.",
	"a Gateway without an available linked server says so and names where servers are linked")
print("PASS a departed platform or a Gateway without a linked server offers no transfer and says why")

gateway_targets = {{instanceId = 2, instanceName = "Two", targetGateway = "surfexp_gateway_hub", online = true}}
platform.force = {name = "enemy"}
env.game.forces.enemy = {name = "enemy", platforms = {[7] = platform}}
passenger_calls = {}
assert(dialog.open(player, platform, "surfexp_gateway_hub"))
frame = player.gui.screen[FRAME]
assert(captioned(frame, "belongs to the force 'enemy'") and not named(frame, "surfexp_gw_transfer").enabled,
	"the window offers to send a platform of another force, or does not say why it cannot")
dialog.on_gui_click{player_index = 1, element = named(frame, "surfexp_gw_transfer")}
assert(#started == 1, "a platform that may not be sent started a transfer")
for _, call in ipairs(passenger_calls) do assert(call[1] ~= "park" and call[2] == nil, "a platform that may not be sent moved its passengers") end
assert(table.concat(player.printed[#player.printed]):find("belongs to the force 'enemy'", 1, true), "the player was not told why nothing happened")
dialog.close(player)
platform.force = {name = "player"}
print("PASS a platform of another force cannot be sent from the window, its passengers stay aboard and the window says why")

gateway_targets = {{instanceId = 2, instanceName = "Two", targetGateway = "surfexp_gateway_hub", online = true}}
releasing = true
assert(not dialog.open(player, platform, "surfexp_gateway_hub") and not player.gui.screen[FRAME],
	"unlocking a platform at the Gateway must not look like an arrival and open the window")
releasing = false
print("PASS the window does not open by itself when a platform at the Gateway is unlocked")

passenger_calls, start_error = {}, "injected start failure"
assert(dialog.open(player, platform, "surfexp_gateway_hub"))
dialog.on_gui_click{player_index = 1, element = named(player.gui.screen[FRAME], "surfexp_gw_transfer")}
assert(passenger_calls[1][1] == "park" and passenger_calls[2][1] == "return" and passenger_calls[2][2] == 1 and #passenger_calls == 2,
	"a transfer that fails to start should return the parked passengers and record no job")
passenger_calls, start_error = {}, nil
locked = true
dialog.on_gui_click{player_index = 1, element = named(player.gui.screen[FRAME], "surfexp_gw_transfer")}
for _, call in ipairs(passenger_calls) do assert(call[1] ~= "park" and call[2] == nil, "a refused transfer should not park anyone") end
locked = false
print("PASS passengers are parked only for an allowed transfer and returned when it fails to start")

passenger_calls, start_error = {}, "throw"
if not player.gui.screen[FRAME] then assert(dialog.open(player, platform, "surfexp_gateway_hub")) end
local threw = not pcall(dialog.on_gui_click, {player_index = 1, element = named(player.gui.screen[FRAME], "surfexp_gw_transfer")})
assert(not threw and passenger_calls[1][1] == "park" and passenger_calls[2] and passenger_calls[2][1] == "return",
	"a transfer start that raises should still return the parked passengers")
assert(released_locks == 1 and lock_state == nil, "the lock taken by a start that raised should be released")
start_error = nil
print("PASS a transfer start that raises returns the parked passengers and releases its lock")

if player.gui.screen[FRAME] then dialog.close(player) end
local route_result = dialog.start_transfer(platform, "player", "surfexp_gateway_hub", gateway_targets[1], nil, "vulcanus")
assert(route_result.started and started[#started][3] == "surfexp_gateway_hub" and started[#started].route_stop == "vulcanus",
	"a planet route arrives at the Gateway and carries the planet the platform is heading for")
assert(route_result.job_id == "job-" .. #started, "a started transfer reports its job so the route can watch it")
print("PASS a planet route's transfer carries its planet so the destination can continue the route")

local queued
local trigger_env = setmetatable({game = {tick = 5}, log = function() end}, {__index = _G})
trigger_env.require = function(name)
	if name:find("async-processor", 1, true) then
		return {queue_export = function(...) queued = table.pack(...); return "job-route" end}
	end
	if name:find("surface-lock", 1, true) then
		return {is_locked = function() return false end, lock_platform = function() return true end,
			get_lock_data = function() return {} end, DEFAULT_TRANSFER_LOCK_TTL_TICKS = 1}
	end
	if name:find("transfer-refusal", 1, true) then return transfer_refusal end
	if name:find("core/gateway", 1, true) then return {collect_passengers = function() return {}, 0 end} end
	return {send_json = function() end}
end
local Trigger = assert(loadfile(root .. "core/transfer-trigger.lua", "t", trigger_env))()
local trigger_force = {name = "player", platforms = {[7] = platform}}
assert(Trigger.start(trigger_force, 7, 22, "surfexp_gateway_hub", "vulcanus") == "job-route")
assert(queued[4] == 22 and queued[5] == "surfexp_gateway_hub" and queued[9] == "vulcanus",
	"the transfer trigger hands the route stop to the export")
print("PASS the transfer trigger carries the route stop into the export")
