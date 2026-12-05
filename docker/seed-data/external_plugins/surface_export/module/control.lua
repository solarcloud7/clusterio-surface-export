local clusterio_api = require("modules/clusterio/api")

local RemoteInterface = require("modules/surface_export/interfaces/remote-interface")
local Commands = require("modules/surface_export/interfaces/commands")
local AsyncProcessor = require("modules/surface_export/core/async-processor")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")
local TransactionDashboard = require("modules/surface_export/interfaces/gui/transaction-dashboard")
local TeleportGui = require("modules/surface_export/interfaces/gui/teleport-gui")
local GatewayTransferGui = require("modules/surface_export/interfaces/gui/gateway-transfer")
local SelectionLab = require("modules/surface_export/interfaces/gui/selection-lab")
local Gateway = require("modules/surface_export/core/gateway")
local GatewayRoute = require("modules/surface_export/core/gateway-route")
local PlanetRoute = require("modules/surface_export/core/planet-route")
local RouteAlerts = require("modules/surface_export/core/route-alerts")
RouteAlerts.sender = function(payload)
	if clusterio_api and clusterio_api.send_json then clusterio_api.send_json("surface_route_alert", payload) end
end
local GameUtils = require("modules/surface_export/utils/game-utils")
local SourceRecovery = require("modules/surface_export/core/source-recovery")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local InstancePanel = require("modules/surface_export/interfaces/gui/instance-panel")
local DebugControls = require("modules/surface_export/interfaces/gui/debug-controls")
local GatewayPortal = require("modules/surface_export/interfaces/gui/gateway-portal")
local ClusterRoute = require("modules/surface_export/interfaces/gui/cluster-route")
local CommunityLinks = require("modules/surface_export/interfaces/gui/community-links")
local PassengerTransit = require("modules/surface_export/core/passenger-transit")
local PassengerArrival = require("modules/surface_export/core/passenger-arrival")

local function refresh_player(event, use_default, warn)
	local player = game.get_player(event.player_index)
	if not player then return end
	if not PassengerTransit.owns(player) then PlanetPolicy.ensure_player(player, use_default) end
	warn = warn or GameUtils.pcall_warn
	warn("[Surface Export] instance panel button refresh", function() InstancePanel.refresh_button(player) end)
	warn("[Surface Export] debug controls refresh", function() DebugControls.refresh(player) end)
	warn("[Gateway] portal buttons refresh", function() GatewayPortal.refresh(player) end)
	warn("[Community] links refresh", function() CommunityLinks.refresh(player) end)
end

local SurfaceExportModule = {}


local function initialize_storage()
	storage.platform_exports = storage.platform_exports or {}
	storage.pending_platform_imports = storage.pending_platform_imports or {}
	storage.surface_export = storage.surface_export or {}
	storage.surface_export_config = storage.surface_export_config or { debug_mode = true }
	storage.surface_export_config.gateways = storage.surface_export_config.gateways or {}
	storage.platform_flight_data = storage.platform_flight_data or {}
	AsyncProcessor.init()
end

function SurfaceExportModule.on_init()
	initialize_storage()
	log("[Surface Export] Save-patched module loaded with Clusterio support")
end

function SurfaceExportModule.on_load()
end

function SurfaceExportModule.on_configuration_changed(data)
	initialize_storage()
	SurfaceLock.ensure_index_keyed()
	Gateway.discover_and_unlock()
	for _, force in pairs(game.forces) do PlanetPolicy.enforce(force) end
	for _, player in pairs(game.players) do DebugControls.refresh(player) end
	log("[Surface Export] Configuration changed - module state initialized")
end


function SurfaceExportModule.add_remote_interface()
	RemoteInterface.register()
end

function SurfaceExportModule.add_commands()
	Commands.register()
end


local e = defines.events

SurfaceExportModule.events = {
	[e.on_tick] = function()
		GameUtils.pcall_warn_limited("[Gateway] transfer dialog tick", GatewayTransferGui.on_tick)
		for _, player in pairs(game.connected_players) do
			GameUtils.pcall_warn_limited("[Surface Export] instance panel position", function() InstancePanel.refresh_position(player) end)
		end
		if game.tick % 10 == 0 then
			for _, player in pairs(game.connected_players) do
				GameUtils.pcall_warn_limited("[Surface Export] instance panel refresh", function() InstancePanel.refresh(player) end)
			end
		end
		if game.tick % 600 == 0 then
			GameUtils.pcall_warn("[Gateway] route alert refresh", RouteAlerts.refresh)
		end
		if game.tick % 60 == 0 then
			for player_index in pairs(storage.surface_export_pending_arrivals or {}) do
				if game.get_player(player_index) then refresh_player({player_index = player_index}, nil, GameUtils.pcall_warn_limited)
				else storage.surface_export_pending_arrivals[player_index] = nil end
			end
			GameUtils.pcall_warn_limited("[Teleport] arrival announcements", TeleportGui.flush_announcements)
			GameUtils.pcall_warn("[Passenger] transit tick", PassengerTransit.on_tick)
			GameUtils.pcall_warn("[Passenger] arrival tick", PassengerArrival.process_connected)
			GameUtils.pcall_warn("[Gateway] planet route transfer watch", PlanetRoute.watch_transfers)
			for _, player in pairs(game.connected_players) do
				GameUtils.pcall_warn_limited("[Gateway] portal buttons refresh", function() GatewayPortal.refresh(player) end)
				ClusterRoute.refresh(player)
			end
		end
		if storage.source_recovery_ready == false then
			AsyncProcessor.process_tick(true)
			return
		end
		AsyncProcessor.process_tick()
		if game.tick % 60 == 0 then
			SurfaceLock.scan_transfer_expiries()
		end
	end,

	[clusterio_api.events.on_server_startup] = function()
		initialize_storage()
		storage.surface_export_configuration_received = false
		for _, player in pairs(game.players) do DebugControls.refresh(player) end
		SourceRecovery.startup()
		Gateway.discover_and_unlock()
		TeleportGui.ensure_permission_group()
		log("[Surface Export] Connected to Clusterio controller")
	end,

	[e.on_surface_created] = function(event)
		SourceRecovery.surface_created(event.surface_index)
		for _, force in pairs(game.forces) do PlanetPolicy.enforce(force) end
	end,
	[e.on_research_finished] = function(event)
		PlanetPolicy.enforce(event.research.force)
		GameUtils.pcall_warn("[Gateway] planet route recheck", PlanetRoute.recheck)
	end,
	[e.on_technology_effects_reset] = function(event) PlanetPolicy.enforce(event.force) end,
	[e.on_force_created] = function(event)
		PlanetPolicy.enforce(event.force)
		PassengerTransit.hide_hold(event.force)
	end,
	[e.on_forces_merged] = function(event) PlanetPolicy.enforce(event.destination) end,
	[e.on_player_created] = function(event) refresh_player(event, true) end,
	[e.on_player_clicked_gps_tag] = function(event)
		local player = game.get_player(event.player_index)
		if not player then return end
		GameUtils.pcall_warn("[Gateway] route alert connect prompt", function()
			RouteAlerts.connect_from_gps(player, event.surface, TeleportGui.is_allowed, Gateway.find_target)
		end)
	end,
	[e.on_player_joined_game] = function(event)
		local player = game.get_player(event.player_index)
		if player then
			GameUtils.pcall_warn("[Passenger] join outcome", function() PassengerTransit.on_join(player) end)
			GameUtils.pcall_warn("[Passenger] arrival on join", function() PassengerArrival.process(player, true) end)
		end
		refresh_player(event)
		if player then GameUtils.pcall_warn("[Gateway] transfer dialog offer", function() GatewayTransferGui.offer(player) end) end
		if player then GameUtils.pcall_warn("[Community] join notice", function() CommunityLinks.on_join(player) end) end
		if player then GameUtils.pcall_warn("[SourceRecovery] quarantine notice", function() SourceRecovery.announce_pending(player) end) end
	end,
	[e.on_player_respawned] = refresh_player,
	[e.on_player_changed_surface] = refresh_player,
	[e.on_player_controller_changed] = function(event)
		local player = game.get_player(event.player_index)
		if player then InstancePanel.refresh_visibility(player) end
	end,
	[e.on_player_display_resolution_changed] = InstancePanel.refresh_viewport,
	[e.on_player_display_scale_changed] = InstancePanel.refresh_viewport,

	[clusterio_api.events.on_instance_updated] = function()
		log("[Surface Export] Instance configuration updated")
	end,

	[e.on_space_platform_changed_state] = function(event)
		local platform = event.platform
		if not (platform and platform.valid) then return end
		GameUtils.pcall_warn("[Gateway] transfer dialog state", function() GatewayTransferGui.platform_state_changed(platform) end)
		local platform_surface = platform.surface
		for _, player in pairs(platform_surface and game.connected_players or {}) do
			if player.physical_surface_index == platform_surface.index then
				GameUtils.pcall_warn("[Gateway] portal buttons refresh", function() GatewayPortal.refresh(player) end)
			end
		end

		local sps = defines.space_platform_state
		if platform.state == sps.on_the_path then
			GameUtils.pcall_warn("[Gateway] route alert clear", function() RouteAlerts.clear(platform) end)
		elseif platform.state == sps.no_path then
			GameUtils.pcall_warn("[Gateway] route no_path alert", function()
				if not PlanetRoute.on_no_path(platform) then GatewayRoute.on_no_path(platform) end
			end)
		end

		storage.platform_flight_data = storage.platform_flight_data or {}
		if platform.state == sps.on_the_path then
			local est_ticks = nil
			local ok, result = pcall(function()
				local src = platform.space_location
				local schedule = platform.schedule
				local tgt_name = nil
				if schedule and schedule.records and schedule.current then
					tgt_name = schedule.records[schedule.current].station
				end
				if src and tgt_name and platform.speed and platform.speed > 0 then
					local tgt = game.space_location_prototypes[tgt_name]
					if tgt then
						return math.floor(math.abs((tgt.distance or 0) - (src.distance or 0)) / platform.speed)
					end
				end
			end)
			if ok then
				est_ticks = result
			else
				log(string.format("[Surface Export] ERROR computing flight duration estimate for '%s': %s",
					tostring(platform.name), tostring(result)))
			end
			storage.platform_flight_data[platform.name] = {
				departure_tick = game.tick,
				estimated_duration_ticks = est_ticks,
			}
		elseif platform.state == sps.waiting_at_station then
			storage.platform_flight_data[platform.name] = nil

			local route_ok, routed = pcall(function()
				return PlanetRoute.on_arrival(platform, GatewayTransferGui.start_transfer)
					or GatewayRoute.on_arrival(platform, GatewayTransferGui.start_transfer)
			end)
			if not route_ok then
				log("[Gateway] route arrival failed; offering the manual chooser: " .. tostring(routed))
				routed = false
			end
			local gw_name = not routed and Gateway.parked_at_gateway(platform)
			if gw_name then
				log(string.format("[Gateway] Platform '%s' (force '%s') arrived at gateway '%s'",
					tostring(platform.name),
					tostring(platform.force and platform.force.name or "?"),
					gw_name))

				local cfg = Gateway.get_gateway_config(gw_name)
				if cfg and cfg.targets and #cfg.targets > 0 then
					local surf_idx = platform.surface.index
					for _, player in pairs(game.connected_players) do
						-- intentional probe; a surface_index read failure just means this player doesn't get
						local ok, si = pcall(function() return player.surface_index end)
						if (ok and si == surf_idx) or player.physical_surface_index == surf_idx then
							GameUtils.pcall_warn("[Gateway] open arrival chooser", function()
								GatewayTransferGui.open(player, platform, gw_name)
							end)
						end
					end
				end
			end
		end

		if not (clusterio_api and clusterio_api.send_json) then return end
		GameUtils.pcall_warn("[Surface Export] send_json surface_platform_state_changed", function()
			clusterio_api.send_json("surface_platform_state_changed", {
				platform_name = platform.name,
				force_name = platform.force and platform.force.name or "player",
			})
		end)
	end,

	[e.on_surface_deleted] = function(event)
		if not (clusterio_api and clusterio_api.send_json) then return end
		GameUtils.pcall_warn("[Surface Export] send_json surface_platform_state_changed (surface deleted)", function()
			clusterio_api.send_json("surface_platform_state_changed", {
				surface_index = event.surface_index,
			})
		end)
	end,

	[e.on_gui_click] = function(event)
		TransactionDashboard.on_gui_click(event)
		GatewayTransferGui.on_gui_click(event)
		TeleportGui.on_gui_click(event)
		InstancePanel.on_gui_click(event)
		DebugControls.on_gui_click(event)
		GatewayPortal.on_gui_click(event)
		PassengerTransit.on_gui_click(event)
		ClusterRoute.on_gui_click(event)
	end,

	[e.on_gui_opened] = ClusterRoute.on_gui_opened,

	[e.on_gui_checked_state_changed] = GatewayTransferGui.on_gui_click,

	[e.on_gui_closed] = function(event)
		TransactionDashboard.on_gui_closed(event)
		GatewayTransferGui.on_gui_closed(event)
		TeleportGui.on_gui_closed(event)
		InstancePanel.on_gui_closed(event)
		PassengerTransit.on_gui_closed(event)
		ClusterRoute.on_gui_closed(event)
	end,

	[e.on_player_selected_area] = function(event)
		SelectionLab.handle(event, "copy")
	end,

	[e.on_player_alt_selected_area] = function(event)
		SelectionLab.handle(event, "paste")
	end,

	[e.on_player_reverse_selected_area] = function(event)
		SelectionLab.handle(event, "audit")
	end,

	[e.on_player_alt_reverse_selected_area] = function(event)
		SelectionLab.handle(event, "force")
	end,

}

if prototypes and prototypes.custom_input["selection-lab-undo"] then
	SurfaceExportModule.events["selection-lab-undo"] = function(event)
		SelectionLab.undo(event)
	end
end
if prototypes and prototypes.custom_input["selection-lab-redo"] then
	SurfaceExportModule.events["selection-lab-redo"] = function(event)
		SelectionLab.redo(event)
	end
end



return SurfaceExportModule
