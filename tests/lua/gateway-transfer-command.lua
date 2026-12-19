local root = "docker/seed-data/external_plugins/surface_export/module/"
local HUB = "surfexp_gateway_hub"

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
		}
	end
	if name:find("core/transfer-trigger", 1, true) then
		return {start = function(force, index, destination, arrival, route_stop)
			started[#started + 1] = {force = force, index = index, destination = destination, arrival = arrival, route_stop = route_stop}
			return "job-" .. #started
		end}
	end
	error("unexpected require " .. name)
end
assert(loadfile(root .. "interfaces/commands/gateway-transfer.lua", "t", env))()

local force = {platforms = {[7] = {valid = true, name = "Ship"}}}
local function run(param)
	handler({}, {param = param, force = force, print = function(line) printed[#printed + 1] = line end})
end

parked = HUB
run("7 42")
assert(#started == 1 and started[1].index == 7 and started[1].destination == 42 and started[1].arrival == HUB and started[1].route_stop == nil,
	"a platform parked at the Gateway starts one transfer of that platform to the named server, arriving at its Gateway with no route stop")
print("PASS /gateway-transfer at the Gateway starts one transfer to the named server")

parked = nil
run("7 42")
assert(#started == 1, "a platform not parked at a gateway starts nothing")
print("PASS /gateway-transfer away from a gateway starts nothing")
