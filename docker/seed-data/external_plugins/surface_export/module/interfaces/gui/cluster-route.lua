local Gateway = require("modules/surface_export/core/gateway")
local PlanetDirectory = require("modules/surface_export/core/planet-directory")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local PlanetRoute = require("modules/surface_export/core/planet-route")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local PlatformSchedule = require("modules/surface_export/utils/platform-schedule")
local GatewayTransferGui = require("modules/surface_export/interfaces/gui/gateway-transfer")

local ClusterRoute = {}

local FRAME = "surfexp_cluster_route"
local ADD = "surfexp_cluster_route_add"
local CHOOSE = "surfexp_cluster_route_choose"
local TOGGLE = "surfexp_cluster_route_toggle"
local WIDTH = 300
local STOPS_HEIGHT = 230
local CHOICES_HEIGHT = 230
local NAME_WIDTH = 84
local PLANET_SIZE = 32
local PLANET_COLUMNS = 4
local GOOD = {0.55, 0.9, 0.55}
local WAIT = {1, 0.75, 0.3}
local PLAIN = {0.8, 0.8, 0.8}

local function label(name)
	local proto = prototypes.space_location[name]
	return proto and proto.localised_name or name
end

local function sprite(name)
	local path = "space-location/" .. name
	return helpers.is_valid_sprite_path(path) and path or "utility/questionmark"
end

local function this_server()
	local policy = storage.surface_export_planet_policy
	local name = type(policy) == "table" and policy.instance_name
	return type(name) == "string" and name ~= "" and "(" .. name .. ")" or ""
end

local function verdict(target, reason)
	if target then return {kind = "routed", text = "(" .. target .. ")", color = GOOD, inline = true} end
	if reason then return {kind = "waiting", text = tostring(reason), color = WAIT} end
	return {kind = "here", text = this_server(), color = PLAIN, inline = true}
end

local function picked_after(platform, gateway_record, record)
	local planet = type(record) == "table" and not record.temporary and record.station
	return platform and planet and type(gateway_record) == "table" and gateway_record.station == Gateway.HUB
		and PlanetRoute.picked(platform, planet) ~= nil
end

function ClusterRoute.describe(force, record, following, previous, platform)
	local station = type(record) == "table" and record.station
	if not station then return {kind = "none", text = "", color = PLAIN} end
	if station == Gateway.HUB and (record.temporary or picked_after(platform, record, following)) then
		local _, server = PlanetRoute.resolve(force, following, platform)
		if not server then return {kind = "detour", text = "", color = PLAIN} end
		return {kind = "detour", text = "-> " .. tostring(server.instanceName), color = GOOD, inline = true}
	end
	if not game.planets[station] then return {kind = "location", text = "", color = PLAIN} end
	if record.temporary and PlanetPolicy.is_disabled(station) then return {kind = "waiting", text = "", color = WAIT} end
	local _, target, reason
	if picked_after(platform, previous, record) then
		_, target, reason = PlanetRoute.resolve(force, record, platform)
	else
		_, target, reason = PlanetRoute.detour(force, {station = station})
	end
	return verdict(target and tostring(target.instanceName), reason)
end

function ClusterRoute.rows(platform)
	local schedule = platform.get_schedule()
	local rows = {}
	if not schedule then return rows end
	local current = schedule.current
	local records = schedule.get_records() or {}
	for index, record in pairs(records) do
		if type(record.station) == "string" then
			local row = ClusterRoute.describe(platform.force, record, records[index + 1], records[index - 1], platform)
			row.index, row.station, row.current = index, record.station, index == current
			rows[#rows + 1] = row
		end
	end
	return rows
end

function ClusterRoute.choices(force)
	local choices = {}
	for _, entry in ipairs(PlanetDirectory.list(force).planets or {}) do
		if not entry.hidden and #entry.other_servers > 0 then
			local status = verdict(entry.target, entry.reason)
			choices[#choices + 1] = {planet = entry.planet, servers = entry.other_servers, here = entry.here == true,
				kind = status.kind, text = status.text}
		end
	end
	return choices
end

function ClusterRoute.servers(choices)
	local servers, known = {}, {}
	for _, choice in ipairs(choices) do
		for _, owner in ipairs(choice.servers) do
			local id = tostring(owner.id)
			local server = known[id]
			if not server then
				server = {id = id, name = owner.name, online = owner.online, planets = {}}
				known[id], servers[#servers + 1] = server, server
			end
			if server.planets[#server.planets] ~= choice then server.planets[#server.planets + 1] = choice end
		end
	end
	table.sort(servers, function(a, b)
		local left, right = a.name:lower(), b.name:lower()
		if left ~= right then return left < right end
		return a.id < b.id
	end)
	return servers
end

function ClusterRoute.platform_for(player)
	if not (player and player.valid) or player.opened_gui_type ~= defines.gui_type.entity then return nil end
	local hub = player.opened
	if not (hub and hub.valid and hub.type == "space-platform-hub") then return nil end
	local platform = hub.surface.platform
	if not (platform and platform.valid and platform.force == player.force) then return nil end
	return platform
end

function ClusterRoute.may_edit(player)
	local group = player.permission_group
	return not group or group.allows_action(defines.input_action.add_train_station)
end

function ClusterRoute.add(player, planet, server_id)
	local platform = ClusterRoute.platform_for(player)
	if not platform then return false, "open a platform hub first" end
	if not ClusterRoute.may_edit(player) then return false, "your permission group cannot edit schedules" end
	if SurfaceLock.owned_by_transfer(platform) then return false, "this platform is being transferred" end
	local offered = nil
	for _, choice in ipairs(ClusterRoute.choices(platform.force)) do
		if choice.planet == planet then
			if server_id == nil and not choice.here and #choice.servers == 1 then server_id = choice.servers[1].id end
			for _, owner in ipairs(choice.servers) do
				if tostring(owner.id) == tostring(server_id) then offered = choice end
			end
		end
	end
	if not offered then return false, "no server offers that planet" end
	local schedule = platform.get_schedule()
	if not schedule then return false, "this platform has no schedule" end
	local kept = PlanetRoute.pick(platform, planet, server_id)
	if not kept and (offered.here or #offered.servers > 1) then return false, "this platform cannot keep a server choice yet" end
	if offered.here then PlatformSchedule.append_stop(schedule, Gateway.HUB) end
	PlatformSchedule.append_stop(schedule, planet)
	log(string.format("[Gateway] Cluster route: '%s' added a stop at '%s' on instance %s to platform '%s'",
		player.name, planet, tostring(server_id), platform.name))
	return true
end

function ClusterRoute.parked(platform)
	local gateway_name = Gateway.parked_at_gateway(platform)
	local cfg = gateway_name and Gateway.get_gateway_config(gateway_name)
	if not (cfg and cfg.targets and #cfg.targets > 0) or SurfaceLock.owned_by_transfer(platform) then return nil end
	return gateway_name
end

function ClusterRoute.choose(player)
	local platform = ClusterRoute.platform_for(player)
	local gateway_name = platform and ClusterRoute.parked(platform)
	if not gateway_name then return false, "this platform is not parked at the Gateway" end
	if not ClusterRoute.may_edit(player) then return false, "your permission group cannot choose a server" end
	if not GatewayTransferGui.open(player, platform, gateway_name) then return false, "no linked server is available" end
	return true
end

function ClusterRoute.hidden(player)
	return (storage.surface_export_cluster_route_hidden or {})[player.index] == true
end

function ClusterRoute.toggle(player)
	local hidden = storage.surface_export_cluster_route_hidden or {}
	storage.surface_export_cluster_route_hidden = hidden
	hidden[player.index] = not hidden[player.index] or nil
end

function ClusterRoute.forget(player_index)
	local hidden = storage.surface_export_cluster_route_hidden
	if hidden then hidden[player_index] = nil end
end

local function toggle_button(parent, style, tooltip)
	local path = "space-location/" .. Gateway.HUB
	return parent.add{type = "sprite-button", name = TOGGLE, style = style, tooltip = tooltip,
		sprite = helpers.is_valid_sprite_path(path) and path or "entity/space-platform-hub"}
end

local function signature(rows, servers, owned, denied, parked)
	local parts = {owned and "owned" or "free", denied and "denied" or "allowed"}
	parts[#parts + 1] = parked and "parked" or "away"
	for _, row in ipairs(rows) do
		parts[#parts + 1] = table.concat({row.index, tostring(row.station), row.current and "c" or "", row.kind, row.text}, "|")
	end
	for _, server in ipairs(servers) do
		local planets = {}
		for _, choice in ipairs(server.planets) do planets[#planets + 1] = table.concat({choice.planet, choice.kind, choice.text}, ":") end
		parts[#parts + 1] = table.concat({server.id, server.name, server.online and "online" or "offline", table.concat(planets, ",")}, "|")
	end
	return table.concat(parts, ";")
end

local function attention(rows, parked)
	local waiting
	for _, row in ipairs(rows) do
		if row.kind == "waiting" then waiting = row break end
	end
	if not (parked or waiting) then return nil end
	local tooltip = {"", "Show the Cluster route panel."}
	if parked then tooltip[#tooltip + 1] = "\nThis platform is parked at the Gateway." end
	if waiting then
		tooltip[#tooltip + 1] = "\n"
		tooltip[#tooltip + 1] = label(waiting.station)
		tooltip[#tooltip + 1] = waiting.text ~= "" and " is waiting: " .. waiting.text .. "." or " is waiting."
	end
	return {tooltip = tooltip, key = table.concat({parked and "parked" or "away", waiting and waiting.station or "", waiting and waiting.text or ""}, "|")}
end

local function fill_collapsed(frame, mark)
	frame.clear()
	toggle_button(frame, mark and "yellow_slot_button" or "slot_button", mark and mark.tooltip or "Show the Cluster route panel.").style.size = PLANET_SIZE
end

local function fill(frame, rows, servers, owned, denied, parked)
	frame.clear()
	local header = frame.add{type = "flow", direction = "horizontal"}
	header.style.horizontal_spacing = 8
	header.add{type = "label", caption = "Cluster route", style = "frame_title", ignored_by_interaction = true}
	local filler = header.add{type = "empty-widget", ignored_by_interaction = true}
	filler.style.horizontally_stretchable = true
	filler.style.height = 24
	toggle_button(header, "frame_action_button", "Hide the Cluster route panel.")
	local stops_frame = frame.add{type = "frame", style = "inside_shallow_frame", direction = "vertical"}
	stops_frame.style.horizontally_stretchable = true
	local stops = stops_frame.add{type = "scroll-pane", direction = "vertical", horizontal_scroll_policy = "never"}
	stops.style.maximal_height = STOPS_HEIGHT
	stops.style.padding = 8
	stops.style.horizontally_stretchable = true
	if #rows == 0 then stops.add{type = "label", caption = "No stops yet."}.style.font_color = PLAIN end
	for _, row in ipairs(rows) do
		local line = stops.add{type = "flow", direction = "horizontal"}
		line.style.vertical_align = "top"
		line.add{type = "label", caption = (row.current and "> " or "   ") .. row.index}.style.width = 28
		line.add{type = "sprite", sprite = sprite(row.station), resize_to_sprite = false}.style.size = 20
		local text = line.add{type = "flow", direction = "vertical"}
		text.style.vertical_spacing = 0
		local name = text.add{type = "label", caption = row.inline and row.text ~= "" and {"", label(row.station), " ", row.text} or label(row.station)}
		name.style.font = "default-bold"
		name.style.single_line = false
		name.style.maximal_width = WIDTH - 126
		if row.color ~= PLAIN then name.style.font_color = row.color end
		if row.text ~= "" and not row.inline then
			local status = text.add{type = "label", caption = row.text}
			status.style.font_color = row.color
			status.style.single_line = false
			status.style.maximal_width = WIDTH - 126
		end
	end
	if parked then
		local at_gateway = frame.add{type = "label", caption = "Parked at the Gateway", style = "caption_label"}
		at_gateway.style.top_margin = 6
		if denied then
			frame.add{type = "label", caption = "Your permission group cannot choose a server."}.style.font_color = WAIT
		else
			local choose = frame.add{type = "button", name = CHOOSE, caption = "Choose a server",
				tooltip = "Pick a linked server and send this platform there. It keeps its schedule."}
			choose.style.horizontally_stretchable = true
		end
	end
	if #servers == 0 then return end
	local heading = frame.add{type = "label", caption = "Add a stop on another server", style = "caption_label"}
	heading.style.top_margin = 6
	if denied then
		frame.add{type = "label", caption = "Your permission group cannot edit schedules."}.style.font_color = WAIT
		return
	end
	if owned then
		frame.add{type = "label", caption = "This platform is being transferred."}.style.font_color = WAIT
		return
	end
	local list_frame = frame.add{type = "frame", style = "inside_shallow_frame", direction = "vertical"}
	list_frame.style.horizontally_stretchable = true
	local list = list_frame.add{type = "scroll-pane", direction = "vertical", horizontal_scroll_policy = "never"}
	list.style.maximal_height = CHOICES_HEIGHT
	list.style.padding = 8
	list.style.horizontally_stretchable = true
	for _, server in ipairs(servers) do
		local line = list.add{type = "flow", direction = "horizontal"}
		line.style.vertical_align = "center"
		line.style.horizontal_spacing = 8
		local who = line.add{type = "flow", direction = "vertical"}
		who.style.vertical_spacing = 0
		who.style.width = NAME_WIDTH
		local name = who.add{type = "label", caption = server.name, tooltip = server.name}
		name.style.font = "default-bold"
		name.style.maximal_width = NAME_WIDTH
		if not server.online then
			who.add{type = "label", caption = "offline", tooltip = {"", server.name, " is offline. A stop at one of its planets waits until it is back."}}.style.font_color = WAIT
		end
		local planets = line.add{type = "table", column_count = PLANET_COLUMNS}
		planets.style.horizontal_spacing = 2
		planets.style.vertical_spacing = 2
		for _, choice in ipairs(server.planets) do
			local shared = choice.here or #choice.servers > 1
			local routed = choice.kind == "routed" or (shared and server.online)
			local tooltip = {"", "Adds ", label(choice.planet), " to the end of the schedule. The platform waits: ",
				shared and (server.name .. " is offline") or choice.text, "."}
			if routed and shared then
				tooltip = {"", "Adds ", label(choice.planet), " on ", server.name, " to the end of the schedule. The platform goes there through the Gateway."}
			elseif routed then
				tooltip = {"", "Adds ", label(choice.planet), " to the end of the schedule. The platform goes there through the Gateway."}
			end
			local button = planets.add{type = "sprite-button", name = ADD .. "_" .. server.id .. "_" .. choice.planet,
				tags = {planet = choice.planet, server = server.id},
				sprite = sprite(choice.planet), style = routed and "slot_button" or "yellow_slot_button", tooltip = tooltip}
			button.style.size = PLANET_SIZE
		end
	end
end

function ClusterRoute.close(player)
	local frame = player and player.valid and player.gui.relative[FRAME]
	if frame then frame.destroy() end
end

local function render(player)
	if not (player and player.valid) then return end
	local platform = ClusterRoute.platform_for(player)
	if not platform then return ClusterRoute.close(player) end
	local rows, servers = ClusterRoute.rows(platform), ClusterRoute.servers(ClusterRoute.choices(platform.force))
	local parked = ClusterRoute.parked(platform)
	local routed = #servers > 0 or parked ~= nil
	for _, row in ipairs(rows) do
		if row.kind == "routed" or row.kind == "waiting" or row.kind == "detour" then routed = true end
	end
	if not routed then return ClusterRoute.close(player) end
	local owned = SurfaceLock.owned_by_transfer(platform)
	local collapsed = ClusterRoute.hidden(player)
	local layout = collapsed and "collapsed" or "expanded"
	local frame = player.gui.relative[FRAME]
	if frame and frame.tags.layout ~= layout then
		frame.destroy()
		frame = nil
	end
	if not frame then
		frame = player.gui.relative.add{type = "frame", name = FRAME, direction = "vertical", tags = {layout = layout},
			anchor = {gui = defines.relative_gui_type.space_platform_hub_gui, position = defines.relative_gui_position.right}}
		if not collapsed then frame.style.width = WIDTH end
	end
	local denied = not ClusterRoute.may_edit(player)
	local mark = collapsed and attention(rows, parked) or nil
	local wanted = collapsed and "collapsed;" .. (mark and mark.key or "") or signature(rows, servers, owned, denied, parked)
	if frame.tags.signature == wanted then return end
	frame.tags = {layout = layout}
	if collapsed then fill_collapsed(frame, mark) else fill(frame, rows, servers, owned, denied, parked) end
	frame.tags = {layout = layout, signature = wanted}
end

function ClusterRoute.refresh(player)
	local ok, err = pcall(render, player)
	if not ok then log("[Gateway] Cluster route panel: " .. tostring(err)) end
end

function ClusterRoute.on_gui_opened(event)
	local player = game.get_player(event.player_index)
	if player then ClusterRoute.refresh(player) end
end

function ClusterRoute.on_gui_closed(event)
	local player = game.get_player(event.player_index)
	if player then ClusterRoute.refresh(player) end
end

function ClusterRoute.on_gui_click(event)
	local element = event.element
	if element and element.valid and element.name == TOGGLE then
		local viewer = game.get_player(event.player_index)
		if viewer then
			ClusterRoute.toggle(viewer)
			ClusterRoute.refresh(viewer)
		end
		return
	end
	if element and element.valid and element.name == CHOOSE then
		local chooser = game.get_player(event.player_index)
		local opened, why = false, "open a platform hub first"
		if chooser then opened, why = ClusterRoute.choose(chooser) end
		if chooser and not opened then chooser.print({"", "Cluster route: ", why, "."}) end
		return
	end
	if not (element and element.valid and element.name:sub(1, #ADD) == ADD) then return end
	local player = game.get_player(event.player_index)
	if not player then return end
	local ok, reason = ClusterRoute.add(player, element.tags.planet, element.tags.server)
	if not ok then player.print({"", "Cluster route: ", reason, "."}) end
	ClusterRoute.refresh(player)
end

return ClusterRoute
