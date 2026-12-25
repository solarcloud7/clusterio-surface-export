local RemoteInterface = {}
local AsyncProcessor = require("modules/surface_export/core/async-processor")

local Base = require("modules/surface_export/interfaces/remote/base")
local SourceRecovery = require("modules/surface_export/core/source-recovery")
local Resolution = require("modules/surface_export/interfaces/remote/resolution")
local Upload = require("modules/surface_export/interfaces/remote/upload-session")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
local PlanetDirectory = require("modules/surface_export/core/planet-directory")
local InstancePanel = require("modules/surface_export/interfaces/gui/instance-panel")

local module_version = require("modules/surface_export/version")
local module_build_id = require("modules/surface_export/build-id")
local function get_module_version()
  return module_version
end

local function get_module_build_id()
  return module_build_id
end

local export_platform = require("modules/surface_export/interfaces/remote/export-platform")
local get_export = require("modules/surface_export/interfaces/remote/get-export")
local list_platforms = require("modules/surface_export/interfaces/remote/list-platforms")
local export_platform_to_file = require("modules/surface_export/interfaces/remote/export-platform-to-file")
local import_platform_chunk = require("modules/surface_export/interfaces/remote/import-platform-chunk")
local configure = require("modules/surface_export/interfaces/remote/configure")
local unlock_platform = require("modules/surface_export/interfaces/remote/unlock-platform")
local clone_platform = Base.debug_wrap("clone_platform", require("modules/surface_export/interfaces/remote/clone-platform"))
local selection_lab_drive = Base.debug_wrap("selection_lab_drive", require("modules/surface_export/interfaces/remote/selection-lab-drive"))
local configure_gateways_remote = require("modules/surface_export/interfaces/remote/configure-gateways")
local delete_platform_for_transfer = require("modules/surface_export/interfaces/remote/delete-platform-for-transfer")
local get_source_transfer_lock_state = require("modules/surface_export/interfaces/remote/get-source-transfer-lock-state")
local destination_hold = require("modules/surface_export/interfaces/remote/destination-hold")
local passenger_manifest_remote = require("modules/surface_export/interfaces/remote/passenger-manifest")
local lifecycle = require("modules/surface_export/interfaces/remote/lifecycle")
local teleport_roster_update = require("modules/surface_export/interfaces/remote/teleport-roster")
local route_alert_remote = require("modules/surface_export/interfaces/remote/route-alert")
local route_transfer_failed = require("modules/surface_export/interfaces/remote/route-transfer-failed")
local announce_player_travel = require("modules/surface_export/interfaces/gui/teleport-gui").announce_arrival

for _, name in ipairs({"lifecycle_setup", "lifecycle_dest_setup", "lifecycle_verify", "lifecycle_teardown"}) do
  lifecycle[name] = Base.debug_wrap(name, lifecycle[name])
end

function RemoteInterface.register()
  remote.add_interface("surface_export", {
    upload_session_json = Base.json_wrap(Upload.call),
    get_job_status_json = Base.json_wrap(Upload.jobs),
    source_recovery_begin = Base.json_wrap(SourceRecovery.begin),
    source_recovery_reconcile = Base.json_wrap(SourceRecovery.reconcile),
    source_recovery_finish = Base.json_wrap(SourceRecovery.finish),
    source_recovery_identity = Base.json_wrap(SourceRecovery.source_identity),
    source_recovery_presence = Base.json_wrap(SourceRecovery.lineage_presence),
    resolution_candidates_json = Base.json_wrap(Resolution.candidates),
    resolution_apply_json = Base.json_wrap(Resolution.apply),
    export_platform = export_platform,
    export_platform_to_file = export_platform_to_file,
    get_export_json = Base.json_wrap(get_export),
    list_platforms = list_platforms,
    list_platforms_json = Base.json_wrap(list_platforms),
    space_locations = Base.json_wrap(function() return PlanetDirectory.locations(game.forces.player) end),
    
    import_platform_chunk = import_platform_chunk,
    
    configure = configure,
    read_settings = function()
      local result = AsyncProcessor.read_settings()
      result.epoch = storage.source_recovery_epoch
      result.configured = storage.surface_export_configuration_received
      result.planets = PlanetPolicy.applied_planets()
      local cfg = storage.surface_export_config or {}
      for _, name in ipairs({"belt_batch_size", "belt_capture_budget", "belt_trace", "profile_batches",
          "debug_mode", "debug_destination_snapshot", "passenger_carry_armor", "passenger_carry_inventory"}) do
        result[name] = cfg[name]
      end
      return result
    end,
    configure_planet_policy_json = function(json)
      local ok, result = pcall(PlanetPolicy.apply, helpers.json_to_table(json))
      if not ok then
        log("[Surface Export] Planet policy refused: " .. tostring(result))
        return helpers.table_to_json({success = false, error = tostring(result)})
      end
      for _, player in pairs(game.players) do InstancePanel.refresh_button(player) end
      return helpers.table_to_json(result)
    end,
    
    unlock_platform = unlock_platform,
    
    clone_platform = clone_platform,
    get_module_version = get_module_version,
    get_module_build_id = get_module_build_id,
    teleport_roster_update = teleport_roster_update,
    route_alert_remote = route_alert_remote,
    route_transfer_failed = route_transfer_failed,
    announce_player_travel = announce_player_travel,
    selection_lab_drive = selection_lab_drive,
    configure_gateways = configure_gateways_remote.configure_gateways,
    configure_gateways_begin = configure_gateways_remote.configure_gateways_begin,
    configure_gateways_chunk = configure_gateways_remote.configure_gateways_chunk,
    configure_gateways_commit = configure_gateways_remote.configure_gateways_commit,
    delete_platform_for_transfer = delete_platform_for_transfer,
    get_source_transfer_lock_state_json = Base.json_wrap(get_source_transfer_lock_state),
    destination_hold_json = Base.json_wrap(destination_hold),
    passenger_manifest = passenger_manifest_remote.passenger_manifest,
    passenger_manifest_stage = passenger_manifest_remote.passenger_manifest_stage,

    lifecycle_setup = lifecycle.lifecycle_setup,
    lifecycle_dest_setup = lifecycle.lifecycle_dest_setup,
    lifecycle_verify = lifecycle.lifecycle_verify,
    lifecycle_teardown = lifecycle.lifecycle_teardown,
  })
end

return RemoteInterface
