local run = require("run")
local ClusterRoute = require("modules/surface_export/interfaces/gui/cluster-route")
local Policy = require("modules/surface_export/core/planet-policy")
local GatewayTransferGui = require("modules/surface_export/interfaces/gui/gateway-transfer")
local HUB = "surfexp_gateway_hub"
local ADD = "surfexp_cluster_route_add_"

local function write(entry)
	entry.tick = game.tick
	helpers.write_file("cluster-route.jsonl", helpers.table_to_json(entry) .. "\n", true)
end

local function pointer(request)
	storage.pointer_requests = (storage.pointer_requests or 0) + 1
	helpers.write_file("pointer-request-" .. storage.pointer_requests .. ".txt", request .. "\n", false)
end

local function capture(name)
	pointer("capture " .. name .. " 0 0 0")
	storage.captures[#storage.captures + 1] = name
end

local function target(id, name, online, planets)
	return {instanceId = id, instanceName = name, targetGateway = HUB, online = online, planets = planets}
end

local function state(player, label)
	local ship = storage.ship
	local frame = player.gui.relative.surfexp_cluster_route
	local rows = {}
	for index, row in ipairs(ClusterRoute.rows(ship)) do rows[index] = row.station .. ": " .. row.kind .. " (" .. row.text .. ")" end
	local choices, servers = ClusterRoute.choices(player.force), {}
	for index, server in ipairs(ClusterRoute.servers(choices)) do
		local planets = {}
		for at, choice in ipairs(server.planets) do planets[at] = choice.planet .. ": " .. choice.kind .. " (" .. choice.text .. ")" end
		servers[index] = server.name .. (server.online and "" or " [offline]") .. " -> " .. table.concat(planets, ", ")
	end
	for index, choice in ipairs(choices) do choices[index] = choice.planet .. ": " .. choice.kind .. " (" .. choice.text .. ")" end
	write({label = label, hub_opened = player.opened == ship.hub, frame = frame ~= nil, rows = rows, choices = choices, servers = servers, paused = ship.paused,
		resolution = player.display_resolution, scale = player.display_scale})
end

script.on_init(function()
	storage.source_recovery_epoch = run.id
	storage.source_recovery_ready = true
	storage.source_recovery_surface_epochs = {}
	local force = game.forces.player
	force.research_all_technologies()
	force.technologies["planet-discovery-aquilo"].researched = false
	force.unlock_space_location(HUB)
	assert(Policy.apply{version = 2, epoch = run.id,
		planets = {"nauvis"}, instanceName = "Delta"}.success)
	storage.surface_export_config = {gateways = {[HUB] = {targets = {
		target(2, "Sigma", true, {"vulcanus"}), target(3, "Theta", false, {"fulgora"}),
		target(4, "Omega", true, {"gleba", "aquilo"}), target(5, "Kappa", true, {"gleba"}),
	}}}}
	local ship = assert(force.create_space_platform{name = "Hauler", planet = "nauvis", starter_pack = "space-platform-starter-pack"})
	ship.apply_starter_pack()
	ship.paused = true
	ship.schedule = {current = 1, records = {{station = "nauvis"}, {station = "vulcanus"}, {station = "fulgora"}}}
	storage.source_recovery_surface_epochs[ship.surface.index] = run.id
	storage.ship = ship
	storage.captures = {}
end)

script.on_event(defines.events.on_gui_opened, function(event)
	write({label = "gui-opened", gui_type = event.gui_type, entity = event.entity and event.entity.valid and event.entity.name})
	ClusterRoute.on_gui_opened(event)
end)
script.on_event(defines.events.on_gui_closed, function(event)
	GatewayTransferGui.on_gui_closed(event)
	ClusterRoute.on_gui_closed(event)
end)
script.on_event(defines.events.on_gui_click, function(event)
	write({label = "gui-click", element = event.element.name})
	ClusterRoute.on_gui_click(event)
end)

local function panel_element(player, wanted)
	local function find(element)
		if wanted(element) then return element end
		for _, child in pairs(element.children) do
			local found = find(child)
			if found then return found end
		end
	end
	local frame = player.gui.relative.surfexp_cluster_route
	return frame and find(frame)
end

local function panel_button(player, name) return panel_element(player, function(element) return element.name == name end) end

local function add_button(player, planet)
	return panel_element(player, function(element) return element.name:sub(1, #ADD) == ADD and element.tags.planet == planet end)
end

local function panel_layout(player, label)
	local frame = player.gui.relative.surfexp_cluster_route
	local button = panel_button(player, "surfexp_cluster_route_toggle")
	write({label = label, hidden = ClusterRoute.hidden(player), frame = frame ~= nil, layout = frame and frame.tags.layout, children = frame and #frame.children,
		button_style = button and button.style.name, button_tooltip = button and button.tooltip,
		stored = storage.surface_export_cluster_route_hidden and storage.surface_export_cluster_route_hidden[player.index] or false})
end

local function toggle(player, label)
	local button = assert(panel_button(player, "surfexp_cluster_route_toggle"), "no hide/show button")
	ClusterRoute.on_gui_click{player_index = player.index, element = button}
	panel_layout(player, label)
end

script.on_event(defines.events.on_tick, function()
	local player = game.connected_players[1]
	if not player or storage.finished then return end
	if not storage.started then
		if player.controller_type == defines.controllers.cutscene then player.exit_cutscene() end
		storage.started = game.tick
	end
	local elapsed = game.tick - storage.started
	if elapsed % 30 == 0 then ClusterRoute.refresh(player) end
	if elapsed == 200 then
		assert(player.enter_space_platform(storage.ship), "the player did not board the platform")
	elseif elapsed == 260 then
		state(player, "before-click")
		pointer("click " .. (math.floor(run.width / 2) + 3) .. " " .. (math.floor(run.height / 2) + 3) .. " 0 0")
	elseif elapsed == 500 then
		state(player, "after-real-click")
		if player.opened ~= storage.ship.hub then player.opened = storage.ship.hub end
	elseif elapsed == 560 then
		state(player, "open")
		capture("route-open.png")
	elseif elapsed == 800 then
		storage.surface_export_config.gateways[HUB].targets[2].online = true
		ClusterRoute.refresh(player)
		toggle(player, "collapsed")
	elseif elapsed == 860 then
		capture("route-collapsed.png")
	elseif elapsed == 1100 then
		storage.surface_export_config.gateways[HUB].targets[2].online = false
		ClusterRoute.refresh(player)
		panel_layout(player, "collapsed-waiting")
	elseif elapsed == 1160 then
		capture("route-collapsed-waiting.png")
	elseif elapsed == 1400 then
		toggle(player, "expanded-again")
		local button = assert(add_button(player, "gleba"), "no add button for gleba")
		ClusterRoute.on_gui_click{player_index = player.index, element = button}
		button = assert(add_button(player, "aquilo"), "no add button for aquilo")
		ClusterRoute.on_gui_click{player_index = player.index, element = button}
		state(player, "after-add")
	elseif elapsed == 1460 then
		capture("route-after-add.png")
	elseif elapsed == 1700 then
		storage.ship.get_schedule().add_record{station = HUB, temporary = true, index = {schedule_index = 2}}
		storage.surface_export_config.gateways[HUB].targets[2].online = true
		ClusterRoute.refresh(player)
		state(player, "detour-and-theta-online")
	elseif elapsed == 1760 then
		capture("route-detour.png")
	elseif elapsed == 2000 then
		local gateway = storage.surface_export_config.gateways[HUB]
		storage.usual_targets = gateway.targets
		gateway.targets = {target(2, "Sigma", true, {"vulcanus", "fulgora", "gleba", "aquilo"}), target(3, "Theta", false, {"fulgora"}),
			target(4, "Omega", true, {"gleba", "aquilo"}), target(5, "Kappa", true, {"gleba"}),
			target(6, "A research outpost with a long name", false, {"aquilo", "vulcanus"}), target(7, "Lambda", true, {"fulgora", "gleba"}),
			target(8, "Rho", false, {"vulcanus", "aquilo", "gleba"}), target(9, "Tau", true, {"aquilo"})}
		ClusterRoute.refresh(player)
		state(player, "many-servers")
	elseif elapsed == 2060 then
		capture("route-many-servers.png")
	elseif elapsed == 2300 then
		storage.surface_export_config.gateways[HUB].targets = storage.usual_targets
		storage.ship.space_location = HUB
		ClusterRoute.refresh(player)
		state(player, "parked-at-gateway")
		write({label = "parked", location = storage.ship.space_location and storage.ship.space_location.name, parked = ClusterRoute.parked(storage.ship) or false,
			choose_button = panel_button(player, "surfexp_cluster_route_choose") ~= nil})
	elseif elapsed == 2360 then
		capture("route-parked-at-gateway.png")
	elseif elapsed == 2600 then
		local button = assert(panel_button(player, "surfexp_cluster_route_choose"), "no Choose a server button")
		ClusterRoute.on_gui_click{player_index = player.index, element = button}
		local window = player.gui.screen.surfexp_gateway_frame
		write({label = "chooser-opened", window = window ~= nil, opened_is_window = window ~= nil and player.opened == window,
			panel_still_shown = player.gui.relative.surfexp_cluster_route ~= nil})
	elseif elapsed == 2660 then
		capture("gateway-window.png")
	elseif elapsed == 2900 then
		player.opened = nil
	elseif elapsed == 2930 then
		state(player, "closed")
		helpers.write_file("client-result.json", helpers.table_to_json({runId = run.id, scenario = run.scenario, status = "captured",
			engineVersion = script.active_mods.base, resolution = player.display_resolution, scale = player.display_scale, screenshots = storage.captures}), false)
		storage.finished = true
	end
end)
