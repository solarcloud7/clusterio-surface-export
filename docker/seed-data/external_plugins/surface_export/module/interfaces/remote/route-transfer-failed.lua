local PlanetRoute = require("modules/surface_export/core/planet-route")

return function(job_id, failure)
	return PlanetRoute.transfer_failed(job_id, failure)
end
