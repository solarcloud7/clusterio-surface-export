-- Why this ship may not be sent, or nil. Asked by every way to start a transfer, before the ship is locked.
return function(platform)
	-- Locked now, the ship could be neither exported nor unlocked.
	if storage.source_recovery_ready ~= true then
		return "This server has just started and is still checking its platforms. Try again in a moment."
	end
	if platform.force.name ~= "player" then
		return string.format("Platform '%s' belongs to the force '%s'. Only platforms of the force 'player' can be sent, because the other server gives every arrival to that force.",
			platform.name, platform.force.name)
	end
	if platform.name == "" then
		return string.format("Platform #%d has no name. Give it a name, then send it again.", platform.index)
	end
	-- Neither the state nor the speed tells: a ship can be paused in flight, and one that just stopped still reads its old speed.
	if not platform.space_location then
		return string.format("Platform '%s' is flying. Wait until it has stopped at a planet or at the Gateway, then send it again. If it is paused, unpause it first.", platform.name)
	end
	return nil
end
