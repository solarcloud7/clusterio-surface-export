-- Why this ship may not be sent, or nil. Asked by every way to start a transfer, before the ship is locked.
return function(platform)
	-- Neither the state nor the speed tells: a ship can be paused in flight, and one that just stopped still reads its old speed.
	if not platform.space_location then
		return string.format("Platform '%s' is flying. Wait until it has stopped at a planet or at the Gateway, then send it again.", platform.name)
	end
	return nil
end
