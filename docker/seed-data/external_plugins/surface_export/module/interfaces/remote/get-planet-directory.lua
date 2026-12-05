local Base = require("modules/surface_export/interfaces/remote/base")
local PlanetDirectory = require("modules/surface_export/core/planet-directory")

local function get_planet_directory(force_name)
	if force_name ~= nil and type(force_name) ~= "string" then
		return {error = "the force name must be a string"}
	end
	local force = Base.get_force(force_name)
	if not force then
		return {error = "no force named " .. (force_name or "player")}
	end
	local ok, result = pcall(PlanetDirectory.list, force)
	if not ok then
		log("[Surface Export] Planet directory failed: " .. tostring(result))
		return {error = tostring(result)}
	end
	return result
end

return get_planet_directory
