local Base = require("modules/surface_export/interfaces/remote/base")
local PlanetDirectory = require("modules/surface_export/core/planet-directory")

local function get_planet_directory(force_name)
	local force = Base.get_force(force_name)
	if not force then
		return {error = "no force named " .. tostring(force_name or "player")}
	end
	return PlanetDirectory.list(force)
end

return get_planet_directory
