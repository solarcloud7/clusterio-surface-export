local Deserializer = require("modules/surface_export/core/deserializer")
local EntityStateRestoration = {}

function EntityStateRestoration.restore_all(entities_to_create, entity_map)
    local circuits_connected = 0
    local copper_pruned = 0
    local proxies_linked = 0
    -- For each force, the named lists the destination already had and those this import brought.
    local logistic_groups = {}

    log("[Import] Restoring control behavior...")
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        Deserializer.restore_control_behavior(entity, entity_data, logistic_groups)
      end
    end
    

    log("[Import] Restoring entity filters...")
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        Deserializer.restore_entity_filters(entity, entity_data)
      end
    end
    
    local legacy_request_entities = 0
    for _, entity_data in ipairs(entities_to_create) do
      if entity_data.logistic_requests ~= nil then
        legacy_request_entities = legacy_request_entities + 1
      end
    end
    if legacy_request_entities > 0 then
      log(string.format(
        "[Import] NOTICE: payload carries the retired pre-2.0 logistic_requests field on %d entities — the 1.1 request-slot API does not exist on this engine, so those request slots are NOT restored (requester state rides logistic_sections)",
        legacy_request_entities))
    end

    log("[Import] Restoring logistic sections...")
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        Deserializer.restore_logistic_sections(entity, entity_data, logistic_groups)
      end
    end

    log("[Import] Restoring circuit connections...")
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        local connected = Deserializer.restore_circuit_connections(entity, entity_data, entity_map)
        circuits_connected = circuits_connected + (connected or 0)
      end
    end
    
    log("[Import] Pruning pole copper the payload does not carry...")
    copper_pruned = Deserializer.prune_pole_copper(entities_to_create, entity_map)
    log(string.format("[Import] Pole copper pruned: %d connection(s) the payload never carried", copper_pruned))

    log("[Import] Restoring proxy-container targets...")
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        proxies_linked = proxies_linked + Deserializer.restore_proxy_targets(entity, entity_data, entity_map)
      end
    end

    local linked_belts_connected, linked_belts_dropped = 0, 0
    for _, entity_data in ipairs(entities_to_create) do
      local entity = entity_map[entity_data.entity_id]
      if entity and entity.valid then
        local connected, dropped = Deserializer.restore_linked_belts(entity, entity_data, entity_map)
        linked_belts_connected = linked_belts_connected + connected
        linked_belts_dropped = linked_belts_dropped + dropped
      end
    end
    if linked_belts_connected > 0 or linked_belts_dropped > 0 then
      log(string.format("[Import] Linked belts reconnected within the platform: %d; links dropped: %d", linked_belts_connected, linked_belts_dropped))
    end

    return {
      circuits_connected = circuits_connected,
      copper_pruned = copper_pruned,
      proxies_linked = proxies_linked,
      linked_belts_connected = linked_belts_connected,
      linked_belts_dropped = linked_belts_dropped,
      logistic_groups = logistic_groups,
    }
end

return EntityStateRestoration