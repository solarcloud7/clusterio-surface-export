local root = "docker/seed-data/external_plugins/surface_export/module/"
local env = setmetatable({log = function() end}, {__index = _G})
env.require = function() return {} end
local PlatformSchedule = assert(loadfile(root .. "utils/platform-schedule.lua", "t", env))()

local function encode(value)
	if type(value) ~= "table" then return tostring(value) end
	local keys, parts = {}, {}
	for key in pairs(value) do keys[#keys + 1] = key end
	table.sort(keys)
	for _, key in ipairs(keys) do parts[#parts + 1] = key .. "=" .. encode(value[key]) end
	return "{" .. table.concat(parts, ",") .. "}"
end

local function schedule(current, records)
	local trace = {}
	local inner = {current = current}
	inner.get_record = function(position) return records[position.schedule_index] end
	inner.add_record = function(data) return #records + 1 end
	inner.go_to_station = function(index) return index end
	local proxy = setmetatable({}, {__index = function(_, key)
		local value = inner[key]
		if type(value) ~= "function" then
			trace[#trace + 1] = key .. "=" .. tostring(value)
			return value
		end
		return function(...)
			local args = {}
			for i = 1, select("#", ...) do args[i] = encode((select(i, ...))) end
			trace[#trace + 1] = key .. "(" .. table.concat(args, ",") .. ")"
			return value(...)
		end
	end})
	return proxy, function() return table.concat(trace, " ") end
end

local records = {{station = "nauvis"}, {station = "vulcanus"}}
local fake, trace = schedule(2, records)
local count = select("#", PlatformSchedule.current_record(fake))
local record, index = PlatformSchedule.current_record(fake)
assert(count == 2 and record == records[2] and index == 2, "the current record comes with its index")
assert(trace() == "current=2 get_record({schedule_index=2}) current=2 get_record({schedule_index=2})",
	"current is read once, then the record at it: " .. trace())
fake, trace = schedule(3, records)
record, index = PlatformSchedule.current_record(fake)
assert(record == nil and index == 3, "a current index with no record returns nil and the index")
print("PASS current_record reads current once and returns the record at it and that index")

fake, trace = schedule(2, records)
PlatformSchedule.add_temporary_stop(fake, "surfexp_gateway_hub", 2)
assert(trace() == "add_record({index={schedule_index=2},station=surfexp_gateway_hub,temporary=true})",
	"a temporary stop is one record inserted at the index: " .. trace())
print("PASS add_temporary_stop inserts one temporary record at the given index")

fake, trace = schedule(2, records)
PlatformSchedule.go_to_stop(fake, 3)
assert(trace() == "go_to_station(3)", "going to a stop is one go_to_station call: " .. trace())
print("PASS go_to_stop sends the platform to the given index")

fake, trace = schedule(2, records)
PlatformSchedule.append_stop(fake, "vulcanus")
assert(trace() == "add_record({station=vulcanus})", "an appended stop is a plain record with only its station: " .. trace())
print("PASS append_stop adds one plain record at the end")
