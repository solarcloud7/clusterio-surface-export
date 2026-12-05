local Gateway = require("modules/surface_export/core/gateway")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local PlanetRoute = require("modules/surface_export/core/planet-route")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")

local ClusterRoute = {}

local FRAME = "surfexp_cluster_route"
local ADD = "surfexp_cluster_route_add"
local WIDTH = 300
local STOPS_HEIGHT = 230
local CHOICES_HEIGHT = 230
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

function ClusterRoute.describe(force, record)
	local station = type(record) == "table" and record.station
	if not station then return {kind = "none", text = "", color = PLAIN} end
	if record.temporary and station == Gateway.HUB then return {kind = "detour", text = "via the Gateway", color = PLAIN} end
	if not game.planets[station] then return {kind = "location", text = "", color = PLAIN} end
	if not PlanetPolicy.is_disabled(station) then
		if force.is_space_location_unlocked(station) then return {kind = "here", text = "here", color = PLAIN} end
		return {kind = "waiting", text = "not researched on this server", color = WAIT}
	end
	local _, target, reason = PlanetRoute.resolve(force, record)
	if target then return {kind = "routed", text = "on " .. tostring(target.instanceName), color = GOOD} end
	return {kind = "waiting", text = tostring(reason), color = WAIT}
end

function ClusterRoute.rows(platform)
	local schedule = platform.get_schedule()
	local rows = {}
	if not schedule then return rows end
	local current = schedule.current
	for index, record in pairs(schedule.get_records() or {}) do
		if type(record.station) == "string" then
			local row = ClusterRoute.describe(platform.force, record)
			row.index, row.station, row.current = index, record.station, index == current
			rows[#rows + 1] = row
		end
	end
	return rows
end

function ClusterRoute.choices(force)
	local hub = Gateway.get_gateway_config(Gateway.HUB)
	local servers, names = {}, {}
	for _, target in ipairs(type(hub) == "table" and hub.targets or {}) do
		for _, name in ipairs(type(target.planets) == "table" and target.planets or {}) do
			if game.planets[name] and PlanetPolicy.is_disabled(name) then
				if not servers[name] then
					servers[name] = {}
					names[#names + 1] = name
				end
				table.insert(servers[name], tostring(target.instanceName))
			end
		end
	end
	table.sort(names)
	local choices = {}
	for _, name in ipairs(names) do
		local status = ClusterRoute.describe(force, {station = name})
		choices[#choices + 1] = {planet = name, servers = servers[name], kind = status.kind, text = status.text, color = status.color}
	end
	return choices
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

function ClusterRoute.owned_by_a_transfer(platform)
	return SurfaceLock.is_locked(platform.index) or SurfaceLock.destination_hold_owns_surface(platform.surface, platform)
end

function ClusterRoute.add(player, planet)
	local platform = ClusterRoute.platform_for(player)
	if not platform then return false, "open a platform hub first" end
	if not ClusterRoute.may_edit(player) then return false, "your permission group cannot edit schedules" end
	if ClusterRoute.owned_by_a_transfer(platform) then return false, "this platform is being transferred" end
	local offered = false
	for _, choice in ipairs(ClusterRoute.choices(platform.force)) do
		if choice.planet == planet then offered = true end
	end
	if not offered then return false, "no server offers that planet" end
	local schedule = platform.get_schedule()
	if not schedule then return false, "this platform has no schedule" end
	schedule.add_record{station = planet}
	log(string.format("[Gateway] Cluster route: '%s' added a stop at '%s' to platform '%s'", player.name, planet, platform.name))
	return true
end

local function signature(rows, choices, owned, denied)
	local parts = {owned and "owned" or "free", denied and "denied" or "allowed"}
	for _, row in ipairs(rows) do
		parts[#parts + 1] = table.concat({row.index, tostring(row.station), row.current and "c" or "", row.kind, row.text}, "|")
	end
	for _, choice in ipairs(choices) do
		parts[#parts + 1] = table.concat({choice.planet, table.concat(choice.servers, ","), choice.kind, choice.text}, "|")
	end
	return table.concat(parts, ";")
end

local function fill(frame, rows, choices, owned, denied)
	frame.clear()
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
		text.add{type = "label", caption = label(row.station)}.style.font = "default-bold"
		if row.text ~= "" then
			local status = text.add{type = "label", caption = row.text}
			status.style.font_color = row.color
			status.style.single_line = false
			status.style.maximal_width = WIDTH - 126
		end
	end
	if #choices == 0 then return end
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
	for _, choice in ipairs(choices) do
		local tooltip = choice.kind == "routed" and {"", "Adds ", label(choice.planet), " to the end of the schedule. The platform goes there through the Gateway."}
			or {"", "Adds ", label(choice.planet), " to the end of the schedule. The platform waits: ", choice.text, "."}
		local button = list.add{type = "button", name = ADD .. "_" .. choice.planet, tags = {planet = choice.planet}, tooltip = tooltip,
			caption = {"", "[img=", sprite(choice.planet), "] ", label(choice.planet)}}
		button.style.horizontally_stretchable = true
		button.style.horizontal_align = "left"
		local status = list.add{type = "label", caption = (choice.kind == "routed" or #choice.servers == 1 and choice.text == choice.servers[1] .. " is offline")
			and choice.text or table.concat(choice.servers, ", ") .. ": " .. choice.text}
		status.style.font_color = choice.color
		status.style.single_line = false
		status.style.maximal_width = WIDTH - 76
		status.style.bottom_margin = 4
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
	local rows, choices = ClusterRoute.rows(platform), ClusterRoute.choices(platform.force)
	local routed = #choices > 0
	for _, row in ipairs(rows) do
		if row.kind == "routed" or row.kind == "waiting" or row.kind == "detour" then routed = true end
	end
	if not routed then return ClusterRoute.close(player) end
	local owned = ClusterRoute.owned_by_a_transfer(platform)
	local frame = player.gui.relative[FRAME]
	if not frame then
		frame = player.gui.relative.add{type = "frame", name = FRAME, caption = "Cluster route", direction = "vertical",
			anchor = {gui = defines.relative_gui_type.space_platform_hub_gui, position = defines.relative_gui_position.right}}
		frame.style.width = WIDTH
	end
	local denied = not ClusterRoute.may_edit(player)
	local wanted = signature(rows, choices, owned, denied)
	if frame.tags.signature == wanted then return end
	frame.tags = {}
	fill(frame, rows, choices, owned, denied)
	frame.tags = {signature = wanted}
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
	if not (element and element.valid and element.name:sub(1, #ADD) == ADD) then return end
	local player = game.get_player(event.player_index)
	if not player then return end
	local ok, reason = ClusterRoute.add(player, element.tags.planet)
	if not ok then player.print({"", "Cluster route: ", reason, "."}) end
	ClusterRoute.refresh(player)
end

return ClusterRoute
