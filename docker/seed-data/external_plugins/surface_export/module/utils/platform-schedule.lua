local Util = require("modules/surface_export/utils/util")

local PlatformSchedule = {}

local function json_clone(value)
	local encoded, encode_err = Util.encode_json_compat(value)
	if not encoded then
		return nil, "JSON encode failed: " .. tostring(encode_err)
	end

	local decoded, decode_err = Util.json_to_table_compat(encoded)
	if decode_err then
		return nil, "JSON decode failed: " .. tostring(decode_err)
	end

	return decoded, nil
end

function PlatformSchedule.capture(platform, hub_entity)
	local schedule_platform = platform

	if hub_entity and hub_entity.valid then
		-- intentional probe; the hub's own platform is preferred, and the given one serves as well.
		local ok_hub_platform, hub_platform = pcall(function()
			return hub_entity.platform
		end)
		if ok_hub_platform and hub_platform and hub_platform.valid then
			schedule_platform = hub_platform
		end
	end

	if not schedule_platform or not schedule_platform.valid then
		return nil, "Schedule source platform is not valid"
	end
	if type(schedule_platform.get_schedule) ~= "function" then
		return nil, "LuaSpacePlatform.get_schedule() is unavailable"
	end

	local ok_schedule, schedule_or_err = pcall(function()
		return schedule_platform.get_schedule()
	end)
	if not ok_schedule then
		return nil, "get_schedule() failed: " .. tostring(schedule_or_err)
	end

	local schedule = schedule_or_err
	if not schedule then
		return {
			current = 1,
			records = {},
			interrupts = {},
			group = nil,
		}, nil
	end

	local ok_records, records_or_err = pcall(function()
		return schedule.get_records()
	end)
	if not ok_records then
		return nil, "get_records() failed: " .. tostring(records_or_err)
	end

	local records_copy, records_err = json_clone(records_or_err or {})
	if records_err then
		return nil, "Failed to clone schedule records: " .. records_err
	end

	local ok_interrupts, interrupts_or_err = pcall(function()
		return schedule.get_interrupts()
	end)
	if not ok_interrupts then
		return nil, "get_interrupts() failed: " .. tostring(interrupts_or_err)
	end

	local interrupts_copy, interrupts_err = json_clone(interrupts_or_err or {})
	if interrupts_err then
		return nil, "Failed to clone schedule interrupts: " .. interrupts_err
	end

	-- An empty schedule has the current stop 1 too, so anything below that is not an answer.
	local ok_current, current = pcall(function()
		return schedule.current
	end)
	if not ok_current or type(current) ~= "number" or current < 1 then
		log("[Schedule] The current stop could not be read: " .. tostring(current))
		return nil, "The current stop could not be read. The server log gives the reason."
	end

	local group = nil
	local ok_group, group_or_err = pcall(function()
		return schedule.group
	end)
	if ok_group then
		group = group_or_err
	else
		log(string.format("[PlatformSchedule] read schedule.group failed: %s", tostring(group_or_err)))
	end

	return {
		current = current,
		records = records_copy or {},
		interrupts = interrupts_copy or {},
		group = group,
	}, nil
end

function PlatformSchedule.validate_transfer_payload(schedule_payload)
	if type(schedule_payload) ~= "table" then
		return false, "platform.schedule must be a table"
	end
	if type(schedule_payload.records) ~= "table" then
		return false, "platform.schedule.records must be an array table"
	end
	if type(schedule_payload.interrupts) ~= "table" then
		return false, "platform.schedule.interrupts must be an array table"
	end
	if type(schedule_payload.current) ~= "number" then
		return false, "platform.schedule.current must be a number"
	end
	if schedule_payload.current < 1 then
		return false, "platform.schedule.current must be >= 1"
	end
	return true, nil
end

function PlatformSchedule.filter_for_import(schedule_payload)
	local dropped = { stations = {}, skipped_empty = false }
	if type(schedule_payload) ~= "table" or type(schedule_payload.records) ~= "table" then
		return schedule_payload, dropped
	end

	local records = schedule_payload.records
	local orig_current = schedule_payload.current
	if type(orig_current) ~= "number" or orig_current < 1 then
		orig_current = 1
	elseif orig_current > #records then
		orig_current = #records
	end

	local kept = {}
	local new_current = nil
	for i, r in ipairs(records) do
		local unroutable = type(r) == "table"
			and type(r.station) == "string"
			and prototypes.space_location[r.station] == nil
		if unroutable then
			dropped.stations[#dropped.stations + 1] = r.station
		else
			kept[#kept + 1] = r
			if new_current == nil and i >= orig_current then
				new_current = #kept
			end
		end
	end

	if #dropped.stations == 0 then
		return schedule_payload, dropped
	end

	if #kept == 0 then
		dropped.skipped_empty = true
		return schedule_payload, dropped
	end

	if new_current == nil then
		new_current = 1
	end
	return {
		current = new_current,
		records = kept,
		interrupts = schedule_payload.interrupts or {},
		group = schedule_payload.group,
	}, dropped
end

function PlatformSchedule.apply(platform, schedule_payload)
	if not platform or not platform.valid then
		return false, "Target platform is not valid"
	end
	if type(schedule_payload) ~= "table" then
		return false, "Schedule payload must be a table"
	end
	if type(schedule_payload.records) ~= "table" then
		return false, "Schedule payload missing records array"
	end
	if type(schedule_payload.interrupts) ~= "table" then
		return false, "Schedule payload missing interrupts array"
	end

	local records_copy, records_err = json_clone(schedule_payload.records)
	if records_err then
		return false, "Failed to clone schedule records: " .. records_err
	end
	local interrupts_copy, interrupts_err = json_clone(schedule_payload.interrupts)
	if interrupts_err then
		return false, "Failed to clone schedule interrupts: " .. interrupts_err
	end

	local current = 1
	if type(schedule_payload.current) == "number" and schedule_payload.current >= 1 then
		current = schedule_payload.current
	end

	if #(records_copy or {}) == 0 then
		log("[Schedule] Empty schedule payload (no records) — skipping base platform.schedule assignment")
		if #(interrupts_copy or {}) == 0 and schedule_payload.group == nil then
			return true, nil
		end
	else
		local base_schedule = {
			current = current,
			records = records_copy,
		}
		local ok_set_base, set_base_err = pcall(function()
			platform.schedule = base_schedule
		end)
		if not ok_set_base then
			return false, "Failed to assign base platform.schedule: " .. tostring(set_base_err)
		end
	end

	local ok_schedule, schedule_or_err = pcall(function()
		return platform.get_schedule()
	end)
	if not ok_schedule then
		return false, "get_schedule() after assignment failed: " .. tostring(schedule_or_err)
	end

	local schedule = schedule_or_err
	if not schedule then
		if #(interrupts_copy or {}) == 0 and schedule_payload.group == nil then
			return true, nil
		end
		if #(records_copy or {}) == 0 then
			return false, "LuaSchedule unavailable and base assignment was skipped (empty records) — cannot apply interrupts/group without schedule records"
		end
		return false, "LuaSchedule unavailable after assigning platform.schedule"
	end

	if schedule_payload.group ~= nil then
		local ok_group, group_err = pcall(function()
			schedule.group = schedule_payload.group
		end)
		if not ok_group then
			return false, "Failed to set schedule group: " .. tostring(group_err)
		end
	end

	local ok_interrupts, set_interrupts_err = pcall(function()
		schedule.set_interrupts(interrupts_copy or {})
	end)
	if not ok_interrupts then
		return false, "Failed to set schedule interrupts: " .. tostring(set_interrupts_err)
	end

	return true, nil
end

local function same(a, b)
	if type(a) ~= "table" or type(b) ~= "table" then return a == b end
	for key, value in pairs(a) do
		if not same(value, b[key]) then return false end
	end
	for key in pairs(b) do
		if a[key] == nil then return false end
	end
	return true
end

-- expected: what the import meant to write, without the stops that it leaves out on purpose.
function PlatformSchedule.check(platform, expected)
	if not expected then return "The saved ship has no flight schedule. Send the ship again.", true end
	local live, capture_err = PlatformSchedule.capture(platform)
	if not live then
		log("[Schedule] The schedule of the copy could not be read: " .. tostring(capture_err))
		return "The flight schedule of the copy could not be read. The server log gives the reason.", true
	end
	local differs = "The flight schedule of the copy differs in its "
	if live.current ~= expected.current then
		return string.format("%scurrent stop: original %s, copy %s", differs, tostring(expected.current), tostring(live.current)), false
	end
	if live.group ~= expected.group then
		return string.format("%sgroup: original %s, copy %s", differs, expected.group or "none", live.group or "none"), false
	end
	for field, what in pairs({records = "list of stops", interrupts = "interrupts"}) do
		if not same(live[field], expected[field]) then
			log(string.format("[Schedule] %s: original %s, copy %s", field,
				tostring(Util.encode_json_compat(expected[field])), tostring(Util.encode_json_compat(live[field]))))
			return differs .. what .. ". The server log shows both.", false
		end
	end
end

function PlatformSchedule.current_record(schedule)
	local index = schedule.current
	return schedule.get_record{schedule_index = index}, index
end

function PlatformSchedule.add_temporary_stop(schedule, station, index)
	schedule.add_record{station = station, temporary = true, index = {schedule_index = index}}
end

function PlatformSchedule.go_to_stop(schedule, index)
	schedule.go_to_station(index)
end

function PlatformSchedule.append_stop(schedule, station)
	schedule.add_record{station = station}
end

function PlatformSchedule.summarize(schedule_payload)
	local summary = {
		record_count = 0,
		interrupt_count = 0,
		current = nil,
		group = nil,
	}
	if type(schedule_payload) ~= "table" then
		return summary
	end
	if type(schedule_payload.records) == "table" then
		summary.record_count = #schedule_payload.records
	end
	if type(schedule_payload.interrupts) == "table" then
		summary.interrupt_count = #schedule_payload.interrupts
	end
	if type(schedule_payload.current) == "number" then
		summary.current = schedule_payload.current
	end
	if schedule_payload.group ~= nil then
		summary.group = schedule_payload.group
	end
	return summary
end

return PlatformSchedule
