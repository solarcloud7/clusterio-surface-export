local RemoteInterface = {}

local Base = require("modules/surface_export/interfaces/remote/base")
local SourceRecovery = require("modules/surface_export/core/source-recovery")
local Resolution = require("modules/surface_export/interfaces/remote/resolution")
local Upload = require("modules/surface_export/interfaces/remote/upload-session")
local PlanetPolicy = require("modules/surface_export/core/planet-policy")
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
local list_exports = require("modules/surface_export/interfaces/remote/list-exports")
local list_platforms = require("modules/surface_export/interfaces/remote/list-platforms")
local clear_old_exports = require("modules/surface_export/interfaces/remote/clear-old-exports")
local export_platform_to_file = require("modules/surface_export/interfaces/remote/export-platform-to-file")
local import_platform_chunk = require("modules/surface_export/interfaces/remote/import-platform-chunk")
local configure = require("modules/surface_export/interfaces/remote/configure")
local lock_platform_for_transfer = require("modules/surface_export/interfaces/remote/lock-platform-for-transfer")
local unlock_platform = require("modules/surface_export/interfaces/remote/unlock-platform")
local reapply_gateway_locks = require("modules/surface_export/interfaces/remote/reapply-gateway-locks")
local test_import_entity = Base.debug_wrap("test_import_entity", require("modules/surface_export/interfaces/remote/test-import-entity"))
local clone_platform = Base.debug_wrap("clone_platform", require("modules/surface_export/interfaces/remote/clone-platform"))
local timing_selftest = Base.debug_wrap("timing_selftest", require("modules/surface_export/interfaces/remote/timing-selftest"))
local selection_lab_drive = Base.debug_wrap("selection_lab_drive", require("modules/surface_export/interfaces/remote/selection-lab-drive"))
local no_tick_sync_selftest = Base.debug_wrap("no_tick_sync_selftest", require("modules/surface_export/interfaces/remote/no-tick-sync-selftest"))
local configure_gateways_remote = require("modules/surface_export/interfaces/remote/configure-gateways")
local delete_platform_for_transfer = require("modules/surface_export/interfaces/remote/delete-platform-for-transfer")
local get_source_transfer_lock_state = require("modules/surface_export/interfaces/remote/get-source-transfer-lock-state")
local destination_hold = require("modules/surface_export/interfaces/remote/destination-hold")
local passenger_manifest_remote = require("modules/surface_export/interfaces/remote/passenger-manifest")
local lifecycle = require("modules/surface_export/interfaces/remote/lifecycle")
local teleport_roster_update = require("modules/surface_export/interfaces/remote/teleport-roster")
local route_alert_remote = require("modules/surface_export/interfaces/remote/route-alert")
local route_transfer_failed = require("modules/surface_export/interfaces/remote/route-transfer-failed")
local get_planet_directory = require("modules/surface_export/interfaces/remote/get-planet-directory")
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
    get_export = get_export,
    get_export_json = Base.json_wrap(get_export),
    list_exports_json = Base.json_wrap(list_exports),
    list_platforms = list_platforms,
    list_platforms_json = Base.json_wrap(list_platforms),
    get_planet_directory_json = Base.json_wrap(get_planet_directory),
    clear_old_exports = clear_old_exports,
    
    import_platform_chunk = import_platform_chunk,
    
    configure = configure,
    configure_planet_policy_json = function(json)
      local ok, result = pcall(PlanetPolicy.apply, helpers.json_to_table(json))
      if not ok then
        log("[Surface Export] Planet policy refused: " .. tostring(result))
        return helpers.table_to_json({success = false, error = tostring(result)})
      end
      for _, player in pairs(game.players) do InstancePanel.refresh_button(player) end
      return helpers.table_to_json(result)
    end,
    
    lock_platform_for_transfer = lock_platform_for_transfer,
    unlock_platform = unlock_platform,
    reapply_gateway_locks = reapply_gateway_locks,
    
    test_import_entity = test_import_entity,
    clone_platform = clone_platform,
    clone_platform_json = Base.json_wrap(clone_platform),
    timing_selftest = timing_selftest,
    get_module_version = get_module_version,
    get_module_build_id = get_module_build_id,
    teleport_roster_update = teleport_roster_update,
    route_alert_remote = route_alert_remote,
    route_transfer_failed = route_transfer_failed,
    get_planet_directory = get_planet_directory,
    announce_player_travel = announce_player_travel,
    selection_lab_drive = selection_lab_drive,
    selection_lab_drive_json = Base.json_wrap(selection_lab_drive),
    configure_gateways = configure_gateways_remote.configure_gateways,
    configure_gateways_begin = configure_gateways_remote.configure_gateways_begin,
    configure_gateways_chunk = configure_gateways_remote.configure_gateways_chunk,
    configure_gateways_commit = configure_gateways_remote.configure_gateways_commit,
    no_tick_sync_selftest = no_tick_sync_selftest,
    no_tick_sync_selftest_json = Base.json_wrap(no_tick_sync_selftest),
    delete_platform_for_transfer = delete_platform_for_transfer,
    get_source_transfer_lock_state = get_source_transfer_lock_state,
    get_source_transfer_lock_state_json = Base.json_wrap(get_source_transfer_lock_state),
    destination_hold = destination_hold,
    destination_hold_json = Base.json_wrap(destination_hold),
    passenger_manifest = passenger_manifest_remote.passenger_manifest,
    passenger_manifest_stage = passenger_manifest_remote.passenger_manifest_stage,

    lifecycle_setup = lifecycle.lifecycle_setup,
    lifecycle_dest_setup = lifecycle.lifecycle_dest_setup,
    lifecycle_verify = lifecycle.lifecycle_verify,
    lifecycle_teardown = lifecycle.lifecycle_teardown,
    lifecycle_leftovers = lifecycle.lifecycle_leftovers,
  })
end

return RemoteInterface
