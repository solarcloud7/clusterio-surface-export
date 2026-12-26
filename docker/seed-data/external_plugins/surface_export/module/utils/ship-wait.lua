-- How long a ship has been inactive at its stop. A stop can tell it to leave after a time without activity. The game counts
-- anew at every stop, and also when a paused ship goes on, which every lock and every transfer makes it do.
-- The "time passed" of a stop starts again then too, and no script can write that one.
local ShipWait = {}

-- In ticks, or nil for a ship that is not waiting at a stop.
function ShipWait.read(platform)
	local ok, waited = pcall(function()
		if platform.state ~= defines.space_platform_state.waiting_at_station then return nil end
		return game.tick - platform.get_schedule().tick_of_last_activity
	end)
	if ok then return waited end
	log("[Schedule] How long the ship has waited could not be read: " .. tostring(waited))
end

-- Works only once the pause is over. A server that is younger than the wait cannot hold all of it.
function ShipWait.restore(platform, waited)
	if waited and platform.state == defines.space_platform_state.waiting_at_station then
		platform.get_schedule().tick_of_last_activity = math.max(0, game.tick - waited)
	end
end

local function station(schedule)
	local record = schedule and (schedule.records or {})[schedule.current]
	return record and record.station
end

-- What a saved ship had waited, if it is still at the same stop with the schedule that it gets here.
function ShipWait.carried(saved, schedule)
	local before = station(saved.schedule)
	return before ~= nil and before == station(schedule) and saved.waited_ticks or nil
end

return ShipWait
