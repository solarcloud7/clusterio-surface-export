local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"
local PORTAL = "surfexp_gateway_2"

local handler
local parked
local started = {}
local printed = {}

local env = setmetatable({log = function() end}, {__index = _G})
env.require = function(name)
	if name:find("commands/base", 1, true) then
		return {
			admin_command = function(_, _, fn) handler = fn end,
			parse_params = function(text)
				local out = {}
				for word in string.gmatch(text or "", "%S+") do out[#out + 1] = word end
				return out
			end,
		}
	end
	if name:find("core/gateway", 1, true) then
		return {
			HUB = HUB,
			parked_at_gateway = function() return parked end,
			is_portal = function(gateway) return gateway == PORTAL end,
		}
	end
	if name:find("core/transfer-trigger", 1, true) then
		return {start = function(force, index, destination, arrival, route_portal)
			started[#started + 1] = {force = force, index = index, destination = destination, arrival = arrival, route_portal = route_portal}
			return "job-" .. #started
		end}
	end
	error("unexpected require " .. name)
end
assert(loadfile(root .. "interfaces/commands/gateway-transfer.lua", "t", env))()
assert(type(handler) == "function", "the command registers a handler")

local force = {platforms = {[7] = {valid = true, name = "Ship"}}}
local function run(param)
	handler({}, {param = param, force = force, print = function(line) printed[#printed + 1] = line end})
end

parked = PORTAL
run("7 42")
assert(#started == 1, "a platform parked at a coloured portal starts one transfer")
assert(started[1].index == 7 and started[1].destination == 42, "the command passes the platform and destination")
assert(started[1].arrival == HUB, "a portal transfer arrives at the destination's Gateway")
assert(started[1].route_portal == PORTAL, "a platform parked at a coloured portal names that portal, as the Gateway window does")
print("PASS /gateway-transfer at a coloured portal names the portal it is parked at")

parked = HUB
run("7 42")
assert(#started == 2, "a platform parked at the Gateway starts one transfer")
assert(started[2].arrival == HUB, "a Gateway transfer arrives at the destination's Gateway")
assert(started[2].route_portal == nil, "a platform parked at the Gateway names no portal, so the controller needs a link")
print("PASS /gateway-transfer at the Gateway names no portal")

parked = nil
run("7 42")
assert(#started == 2, "a platform not parked at a gateway starts nothing")
print("PASS /gateway-transfer away from a gateway starts nothing")
