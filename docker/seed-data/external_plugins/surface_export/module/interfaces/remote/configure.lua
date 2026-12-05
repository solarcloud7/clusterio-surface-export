local AsyncProcessor = require("modules/surface_export/core/async-processor")
local Util = require("modules/surface_export/utils/util")
local Gateway = require("modules/surface_export/core/gateway")
local DebugControls = require("modules/surface_export/interfaces/gui/debug-controls")
local GatewayTransferGui = require("modules/surface_export/interfaces/gui/gateway-transfer")
local PlanetRoute = require("modules/surface_export/core/planet-route")

local function configure(config)
  if not storage.surface_export_config then
    storage.surface_export_config = {}
  end
  
  if config.batch_size then
    AsyncProcessor.set_batch_size(config.batch_size)
  end
  if config.belt_batch_size ~= nil then
    local value = config.belt_batch_size
    assert(type(value) == "number" and value >= 1 and value <= 1000000 and value % 1 == 0,
      "belt_batch_size must be an integer from 1 to 1000000")
    storage.surface_export_config.belt_batch_size = value
  end
  if config.belt_capture_budget ~= nil then
    local value = config.belt_capture_budget
    assert(type(value) == "number" and value >= 1 and value <= 1000000 and value % 1 == 0,
      "belt_capture_budget must be an integer from 1 to 1000000")
    storage.surface_export_config.belt_capture_budget = value
  end
  if config.belt_trace ~= nil then
    storage.surface_export_config.belt_trace = config.belt_trace == true
  end
  if config.max_concurrent_jobs then
    AsyncProcessor.set_max_concurrent_jobs(config.max_concurrent_jobs)
  end
  if config.show_progress ~= nil then
    AsyncProcessor.set_show_progress(config.show_progress)
  end
  if config.max_export_cache_size then
    AsyncProcessor.set_max_export_cache_size(config.max_export_cache_size)
  end
  if config.sectioned_codec ~= nil then
    storage.surface_export_config.sectioned_codec = config.sectioned_codec == true
  end
  if config.profile_batches ~= nil then
    storage.surface_export_config.profile_batches = config.profile_batches == true
  end
  if config.debug_mode ~= nil then
    storage.surface_export_config.debug_mode = config.debug_mode
    storage.surface_export_configuration_received = true
    for _, player in pairs(game.players) do DebugControls.refresh(player) end
  end
  if config.debug_destination_snapshot ~= nil then
    storage.surface_export_config.debug_destination_snapshot = config.debug_destination_snapshot == true
  end
  if config.test_force_validation_failure ~= nil then
    storage.surface_export_config.test_force_validation_failure = config.test_force_validation_failure
  end
  if config.test_force_entity_failure ~= nil then
    storage.surface_export_config.test_force_entity_failure = config.test_force_entity_failure
  end
  if config.test_defer_clone_activation ~= nil then
    storage.surface_export_config.test_defer_clone_activation = config.test_defer_clone_activation
  end
  if config.test_force_item_loss ~= nil then
    storage.surface_export_config.test_force_item_loss = config.test_force_item_loss
  end
  if config.test_force_fluid_loss ~= nil then
    storage.surface_export_config.test_force_fluid_loss = tonumber(config.test_force_fluid_loss)
  end
  if config.test_force_census_omission ~= nil then
    storage.surface_export_config.test_force_census_omission = config.test_force_census_omission
  end
  if config.test_force_unlock_refusal ~= nil then
    storage.surface_export_config.test_force_unlock_refusal = config.test_force_unlock_refusal
  end
  if config.passenger_carry_armor ~= nil then
    storage.surface_export_config.passenger_carry_armor = config.passenger_carry_armor == true
  end
  if config.passenger_carry_inventory ~= nil then
    storage.surface_export_config.passenger_carry_inventory = config.passenger_carry_inventory == true
  end
  if config.preserve_failed_destination ~= nil then
    local debug_enabled = config.debug_mode == true or storage.surface_export_config.debug_mode == true
    storage.surface_export_config.preserve_failed_destination = debug_enabled
      and config.preserve_failed_destination == true or false
  end
  if config.active_gateways_json then
    local decoded = Util.json_to_table_compat(config.active_gateways_json)
    if type(decoded) == "table" then
      storage.surface_export_config.active_gateways = decoded
      local ok, err = pcall(Gateway.discover_and_unlock)
      if not ok then
        log(string.format("[FactorioSurfaceExport] configure: gateway re-unlock failed: %s", tostring(err)))
      end
      log(string.format("[FactorioSurfaceExport] Active gateway set: %d name(s)", #decoded))
    else
      log("[FactorioSurfaceExport] configure: active_gateways_json did not decode to a table")
    end
  end
  if config.gateways_json then
    local decoded = Util.json_to_table_compat(config.gateways_json)
    if type(decoded) == "table" then
      storage.surface_export_config.gateways = decoded
      for _, change in ipairs(Gateway.portal_lead_changes(decoded)) do
        local proto = prototypes.space_location[change.portal]
        log(string.format("[Gateway] %s now leads to %s", change.portal, change.instance_name))
        game.print({"", "[img=space-location/", change.portal, "] ", proto and proto.localised_name or change.portal,
          " now leads to ", change.instance_name})
      end
      local n = 0
      for _ in pairs(decoded) do n = n + 1 end
      log(string.format("[FactorioSurfaceExport] Gateway config updated: %d gateway(s)", n))
      GatewayTransferGui.refresh_open()
      local rechecked, recheck_err = pcall(PlanetRoute.recheck)
      if not rechecked then log("[Gateway] planet route recheck failed: " .. tostring(recheck_err)) end
    else
      log("[FactorioSurfaceExport] configure: gateways_json did not decode to a table")
    end
  end

  log(string.format("[FactorioSurfaceExport] Configuration updated: batch_size=%s, max_concurrent_jobs=%s, show_progress=%s, debug_mode=%s, max_export_cache_size=%s",
    config.batch_size or "unchanged",
    config.max_concurrent_jobs or "unchanged",
    tostring(config.show_progress),
    tostring(config.debug_mode),
    config.max_export_cache_size or "unchanged"))
end

return configure
