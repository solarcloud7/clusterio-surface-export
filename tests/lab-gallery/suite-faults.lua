-- Loaded only into the private normal Gallery pair. A scenario arms a fault by its name in
-- storage.sx_gallery_faults. The fault damages the real ship or its record once, and the plugin has to notice.
local Deserializer = require("modules/surface_export/core/deserializer")
local SourceCensus = require("modules/surface_export/export_scanners/source-cargo-integrity")
local TransferValidation = require("modules/surface_export/validators/transfer-validation")

local function take(name)
    local armed = storage.sx_gallery_faults or {}
    local value = armed[name]
    if value then log("[Gallery] Running " .. name) end
    armed[name] = nil
    return value
end

local function first_items(record)
    for _, inventory in ipairs((record.specific_data or {}).inventories or {}) do
        if #(inventory.items or {}) > 0 then return inventory.items end
    end
end

local function drain(surface, name, remove)
    local removed = 0
    for _, entity in pairs(surface.find_entities_filtered{name=name}) do removed = removed + remove(entity) end
    return removed
end

-- The saved record misses one stack that the original holds.
local record_source = assert(SourceCensus.record)
function SourceCensus.record(census, entity, record, ...)
    local items = first_items(record)
    if items and take("test_force_census_omission") then table.remove(items, 1) end
    return record_source(census, entity, record, ...)
end

-- One machine that holds items is not placed.
local create_entity = assert(Deserializer.create_entity)
function Deserializer.create_entity(surface, record)
    if record.name ~= "space-platform-hub" and first_items(record) and take("test_force_entity_failure") then return nil end
    return create_entity(surface, record)
end

-- The finished copy loses cargo just before it is checked, or a good check is turned into a refusal.
local validate_import = assert(TransferValidation.validate_import)
function TransferValidation.validate_import(surface, ...)
    local plates, water = take("test_force_item_loss"), take("test_force_fluid_loss")
    local lost = plates and {name = "iron-plate", removed = drain(surface, "steel-chest", function(chest)
        return chest.remove_item{name="iron-plate",count=plates}
    end)}
    if water then
        drain(surface, "storage-tank", function(tank) return tank.extract_fluid{name="water",amount=water} end)
    end
    local success, result = validate_import(surface, ...)
    result.injectedItemLoss = lost
    if take("test_force_validation_failure") then
        success, result.success, result.itemCountMatch, result.fluidCountMatch = false, false, false, false
        result.failedStage, result.testForcedFailure = "items", true
        result.mismatchDetails = "TEST: forced validation failure (rollback safety test)"
    end
    return success, result
end
