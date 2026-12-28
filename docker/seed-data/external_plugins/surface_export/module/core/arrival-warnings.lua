-- What could not be put back once the original was gone. It stops nothing any more, so the administrator is told.
-- The code names the kind of loss for the controller and never changes. count is the number of machines.
local clusterio_api = require("modules/clusterio/api")
local MachineText = require("modules/surface_export/utils/machine-text")
local ArrivalWarnings = {}

local TEXTS = {
	stored_charge = "The stored charge of %s could not be put back. Check the ship's power before its next trip.",
	heat = "The heat of %s could not be put back. Reactors and heat pipes warm up again while there is fuel.",
	burner_heat = "Some heat of %s could not be put back. A machine warms up again while it burns fuel.",
	hub_deliveries = "The deliveries of the ship's hub could not be switched on again, so it neither gets nor sends cargo. The server log gives the reason.",
	waited = "How long the ship had waited for inactivity at its stop could not be put back, so it waits there longer. The server log gives the reason.",
	circuit_rules = "%s cannot get its settings back, so its circuit stays empty. The ship cannot be sent again until this works. "
		.. "The server keeps trying. If the circuit stays empty, remove the combinator and build it again.",
	circuit_memory = "The circuits of the ship could not get back everything they remembered. Check the combinators that count or hold a signal.",
	furnace_progress = "The progress, the productivity bonus or the quality of the craft in %s could not be put back. No items are missing.",
}

function ArrivalWarnings.new(code, machines)
	local count = machines and #machines or 1
	local name = machines and MachineText.name(machines[1])
	if count > 1 then name = string.format("%s and %d more machine%s", name, count - 1, count == 2 and "" or "s") end
	return { code = code, count = count, text = string.format(TEXTS[code], name) }
end

-- For circuits and furnaces, which finish some ticks after the answer to the release. Only a transfer has an original.
function ArrivalWarnings.send(transfer_id, code, machines)
	if not (transfer_id and clusterio_api and clusterio_api.send_json) then return end
	clusterio_api.send_json("surface_export_arrival_warnings", { transfer_id = transfer_id, warnings = { ArrivalWarnings.new(code, machines) } })
end

return ArrivalWarnings
