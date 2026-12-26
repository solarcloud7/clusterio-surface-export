local Verification = require("modules/surface_export/validators/verification")
local Util = require("modules/surface_export/utils/util")
local GameUtils = require("modules/surface_export/utils/game-utils")
local CargoCounter = require("modules/surface_export/validators/cargo-counter")
local LossAnalysis = require("modules/surface_export/validators/loss-analysis")

local TransferValidation = {}
local Timing = require("modules/surface_export/utils/operation-timing")

local EXACT_EPSILON = 1e-6

local function validate_fluid_counts(expected_fluid_counts, actual_fluid_counts)
    local fluid_mismatches = {}
    local fluid_match = true
    local recon = LossAnalysis.reconcile_fluids(expected_fluid_counts, actual_fluid_counts)
    local expected_by_name = Verification.fluids_by_name(expected_fluid_counts)
    local actual_by_name = Verification.fluids_by_name(actual_fluid_counts)
    local all_names = {}

    for name, _ in pairs(expected_by_name) do
        all_names[name] = true
    end
    for name, _ in pairs(actual_by_name) do
        all_names[name] = true
    end

    for name, _ in pairs(all_names) do
        local expected_volume = expected_by_name[name] or 0
        local actual_volume = actual_by_name[name] or 0
        local delta = actual_volume - expected_volume

        if math.abs(delta) > EXACT_EPSILON then
            fluid_match = false
            local direction = delta > 0 and "GAINED" or "LOST"
            table.insert(fluid_mismatches, string.format(
                "%s: %s fluid - expected %.6f, got %.6f (delta %.6f)",
                name, direction, expected_volume, actual_volume, delta
            ))
        end
    end

    return fluid_match, fluid_mismatches, recon
end

local MAX_TILE_MISMATCHES = 10
local FOUNDATION = "space-platform-foundation"

-- What lies under a floor is not in the count of tiles. The game weighs foundation there too, and the ship's weight is
-- compared, so only the other floors are read.
local function compare_hidden(surface, tile, x, y, hidden)
    local function compare(expected, actual, above)
        if actual == expected then return end
        hidden.total = hidden.total + 1
        hidden.loss[expected] = (hidden.loss[expected] or 0) + 1
        if #hidden.first < MAX_TILE_MISMATCHES then
            hidden.first[#hidden.first + 1] = string.format("under %s at %d,%d: expected %s, got %s", above, x, y, expected, actual or "nothing")
        end
    end
    if tile.under and tile.under ~= FOUNDATION then compare(tile.under, surface.get_hidden_tile({x, y}), tile.name) end
    if tile.below then compare(tile.below, surface.get_double_hidden_tile({x, y}), tostring(tile.under) .. " and " .. tile.name) end
end

local function count_tiles(surface, expected_tiles)
    local columns, chunks, expected_by_name = {}, {}, {}
    local hidden = {total = 0, loss = {}, first = {}}
    for _, tile in ipairs(expected_tiles) do
        local position = tile.position
        local x = position and (position.x or position[1])
        local y = position and (position.y or position[2])
        if type(tile.name) ~= "string" or type(x) ~= "number" or type(y) ~= "number" then
            error("Tile integrity: malformed payload tile")
        end
        local cx, cy = math.floor(x / 32), math.floor(y / 32)
        local column = columns[cx]
        if not column then
            column = {}
            columns[cx] = column
        end
        local chunk = column[cy]
        if not chunk then
            chunk = {cx = cx, cy = cy, expected = {}, actual = {}}
            column[cy] = chunk
            chunks[#chunks + 1] = chunk
        end
        chunk.expected[tile.name] = (chunk.expected[tile.name] or 0) + 1
        expected_by_name[tile.name] = (expected_by_name[tile.name] or 0) + 1
        compare_hidden(surface, tile, x, y, hidden)
    end
    for _, chunk in ipairs(chunks) do
        chunk.generated = surface.is_chunk_generated({chunk.cx, chunk.cy})
        local area = {{chunk.cx * 32, chunk.cy * 32}, {chunk.cx * 32 + 32, chunk.cy * 32 + 32}}
        for name in pairs(chunk.expected) do
            chunk.actual[name] = surface.count_tiles_filtered({area = area, name = name})
        end
    end
    return chunks, expected_by_name, hidden
end

local function compare_tiles(chunks, hidden)
    local actual_by_name, loss, gains, mismatches = {}, {}, {}, {}
    local ungenerated, lost_chunks, total = 0, 0, 0
    local function mismatch(text)
        total = total + 1
        if #mismatches < MAX_TILE_MISMATCHES then mismatches[#mismatches + 1] = text end
    end
    for _, chunk in ipairs(chunks) do
        if not chunk.generated then
            ungenerated = ungenerated + 1
            mismatch(string.format("chunk %d,%d not generated", chunk.cx, chunk.cy))
        end
        local chunk_lost = false
        for name, expected in pairs(chunk.expected) do
            local actual = chunk.actual[name]
            actual_by_name[name] = (actual_by_name[name] or 0) + actual
            if actual < expected then
                chunk_lost = true
                loss[name] = (loss[name] or 0) + expected - actual
                mismatch(string.format("chunk %d,%d %s: expected %d, got %d", chunk.cx, chunk.cy, name, expected, actual))
            elseif actual > expected then
                gains[name] = (gains[name] or 0) + actual - expected
            end
        end
        if chunk_lost then lost_chunks = lost_chunks + 1 end
    end
    for _, text in ipairs(hidden.first) do mismatch(text) end
    total = total + hidden.total - #hidden.first
    if total > #mismatches then mismatches[#mismatches + 1] = string.format("%d more", total - #mismatches) end
    return {
        match = ungenerated == 0 and lost_chunks == 0 and hidden.total == 0,
        hidden_loss = hidden.loss,
        actual_by_name = actual_by_name,
        loss = loss,
        gains = gains,
        ungenerated = ungenerated,
        mismatches = mismatches,
    }
end

local function validate_import(surface, expected_verification, options)
    options = options or {}
    if not surface or not surface.valid then
        error("Cargo integrity: destination surface unavailable")
    end

    Timing.start(options.timing_job_id, "item_census", "execution", "exact_verification")
    local entities = surface.find_entities_filtered({})
    
    local total_item_counts = {}
    local entity_type_counts = {}

    for _, entity in ipairs(entities) do
        assert(entity.valid, "Cargo integrity: destination entity became unavailable")
        local entity_name = entity.name
        entity_type_counts[entity_name] = (entity_type_counts[entity_name] or 0) + 1
        local entity_type = entity.type

        for key, count in pairs(CargoCounter.count_entity_items(entity, "inventories")) do
            total_item_counts[key] = (total_item_counts[key] or 0) + count
        end

        if GameUtils.BELT_ENTITY_TYPES[entity_type] then
            for key, count in pairs(CargoCounter.count_entity_items(entity, "belts")) do
                total_item_counts[key] = (total_item_counts[key] or 0) + count
            end
        end
        if entity_type == "inserter" then
            for key, count in pairs(CargoCounter.count_entity_items(entity, "held")) do
                total_item_counts[key] = (total_item_counts[key] or 0) + count
            end
        end
    end

    local ground_totals = CargoCounter.count_ground_items(surface)
    for key, count in pairs(ground_totals) do
        total_item_counts[key] = (total_item_counts[key] or 0) + count
    end

    Timing.stop(options.timing_job_id, "item_census")
    Timing.start(options.timing_job_id, "fluid_census", "execution", "exact_verification")
    local actual_fluid_counts = CargoCounter.count_fluids(surface, options.segment_temps)
    Timing.stop(options.timing_job_id, "fluid_census")
    local tile_chunks, expected_tile_counts, hidden_tiles
    if expected_verification.tiles then
        Timing.start(options.timing_job_id, "tile_census", "execution", "exact_verification")
        tile_chunks, expected_tile_counts, hidden_tiles = count_tiles(surface, expected_verification.tiles)
        Timing.stop(options.timing_job_id, "tile_census")
    end
    Timing.start(options.timing_job_id, "item_comparison", "execution", "exact_verification")

    local item_mismatches = {}
    local item_match = true

    for item_name, expected_count in pairs(expected_verification.item_counts or {}) do
        local actual_count = total_item_counts[item_name] or 0
        local diff = expected_count - actual_count

        if actual_count > expected_count then
            item_match = false
            table.insert(item_mismatches, string.format(
                "%s: GAINED items - expected %d, got %d",
                item_name, expected_count, actual_count
            ))
        elseif diff > 0 then
            item_match = false
            table.insert(item_mismatches, string.format(
                "%s: loss - expected %d, got %d (lost %d)",
                item_name, expected_count, actual_count, diff
            ))
        end
    end

    for item_name, actual_count in pairs(total_item_counts) do
        if not expected_verification.item_counts[item_name] then
            item_match = false
            table.insert(item_mismatches, string.format(
                "%s: unexpected item (got %d)",
                item_name, actual_count
            ))
        end
    end

    Timing.stop(options.timing_job_id, "item_comparison")
    if not item_match then Timing.fail(options.timing_job_id, "item_comparison") end
    Timing.start(options.timing_job_id, "fluid_comparison", "execution", "exact_verification")
    local fluid_match, fluid_mismatches, fluid_reconciliation = validate_fluid_counts(
        expected_verification.fluid_counts or {}, actual_fluid_counts or {})

    Timing.stop(options.timing_job_id, "fluid_comparison")
    if not fluid_match then Timing.fail(options.timing_job_id, "fluid_comparison") end
    local tiles = nil
    if tile_chunks then
        Timing.start(options.timing_job_id, "tile_comparison", "execution", "exact_verification")
        tiles = compare_tiles(tile_chunks, hidden_tiles)
        Timing.stop(options.timing_job_id, "tile_comparison")
        if not tiles.match then Timing.fail(options.timing_job_id, "tile_comparison") end
    end
    local tile_match = tiles == nil or tiles.match
    local mismatch_details = nil
    if not item_match or not fluid_match or not tile_match then
        local details_parts = {}

        if not item_match then
            table.insert(details_parts, "Item mismatches: " .. table.concat(item_mismatches, "; "))
        end

        if not fluid_match then
            table.insert(details_parts, "Fluid mismatches: " .. table.concat(fluid_mismatches, "; "))
        end

        if not tile_match then
            table.insert(details_parts, "Tile mismatches: " .. table.concat(tiles.mismatches, "; "))
        end

        mismatch_details = table.concat(details_parts, " | ")
    end

    local total_expected_items = Util.sum_items(expected_verification.item_counts or {})
    local total_actual_items = Util.sum_items(total_item_counts)
    local total_expected_fluids = Util.sum_fluids(expected_verification.fluid_counts or {})
    local total_actual_fluids = Util.sum_fluids(actual_fluid_counts)

    local item_loss_by_type = {}
    local total_item_loss = 0
    for item_name, exp in pairs(expected_verification.item_counts or {}) do
        local act = total_item_counts[item_name] or 0
        if exp > act then
            item_loss_by_type[item_name] = { expected = exp, actual = act, loss = exp - act }
            total_item_loss = total_item_loss + (exp - act)
        end
    end

    local validation_result = {
        measurementAvailable = true,
        itemCountMatch = item_match,
        fluidCountMatch = fluid_match,
        entityCount = #entities,
        mismatchDetails = mismatch_details,
        expectedItemCounts = expected_verification.item_counts or {},
        actualItemCounts = total_item_counts,
        expectedFluidCounts = expected_verification.fluid_counts or {},
        actualFluidCounts = actual_fluid_counts,
        entityTypeBreakdown = entity_type_counts,
        itemTypesExpected = table_size(expected_verification.item_counts or {}),
        itemTypesActual = table_size(total_item_counts),
        fluidTypesExpected = table_size(expected_verification.fluid_counts or {}),
        fluidTypesActual = table_size(actual_fluid_counts),
        totalExpectedItems = total_expected_items,
        totalActualItems = total_actual_items,
        totalExpectedFluids = total_expected_fluids,
        totalActualFluids = total_actual_fluids,
        itemLossByType = item_loss_by_type,
        totalItemLoss = total_item_loss,
        fluidReconciliation = fluid_reconciliation,
    }
    if tiles then
        validation_result.tileCountMatch = tiles.match
        validation_result.expectedTileCounts = expected_tile_counts
        validation_result.actualTileCounts = tiles.actual_by_name
        validation_result.tileLossByType = next(tiles.loss) and tiles.loss or nil
        validation_result.hiddenTileLoss = next(tiles.hidden_loss) and tiles.hidden_loss or nil
        validation_result.tileGains = next(tiles.gains) and tiles.gains or nil
        validation_result.ungeneratedTileChunks = tiles.ungenerated
        for name, extra in pairs(tiles.gains) do
            log(string.format("[TransferValidation] Destination has %d %s tile(s) absent from the payload", extra, name))
        end
    end

    local success = item_match and fluid_match and tile_match
    validation_result.success = success
    if not item_match then
        validation_result.failedStage = "items"
    elseif not fluid_match then
        validation_result.failedStage = "fluids"
    elseif not tile_match then
        validation_result.failedStage = "tiles"
    end

    if total_item_loss > 0 then
        log(string.format("[TransferValidation] FIDELITY: %d item(s) short across %d type(s) (see itemLossByType)",
            total_item_loss, table_size(item_loss_by_type)))
    end

    if success then
        log(string.format("[TransferValidation] ✓ Validation passed: %d entities, %d item types, %d fluid types",
            #entities,
            table_size(total_item_counts),
            table_size(actual_fluid_counts)
        ))
    else
        log(string.format("[TransferValidation] ✗ Validation failed: %s", mismatch_details))
    end

    return success, validation_result
end

function TransferValidation.validate_import(surface, expected_verification, options)
    local ok, success, result = pcall(validate_import, surface, expected_verification, options)
    if ok then return success, result end
    local detail = "The cargo of the copy could not be checked. " .. tostring(success)
    local job_id = options and options.timing_job_id
    for _, stage in ipairs({"item_census", "fluid_census", "tile_census", "item_comparison", "fluid_comparison", "tile_comparison"}) do
        Timing.stop(job_id, stage)
    end
    log(detail)
    return false, {
        success = false, itemCountMatch = false, fluidCountMatch = false,
        measurementAvailable = false, measurementErrors = {tostring(success)},
        failedStage = "cargo_integrity", mismatchDetails = detail,
        expectedItemCounts = expected_verification and expected_verification.item_counts,
        expectedFluidCounts = expected_verification and expected_verification.fluid_counts,
    }
end

return TransferValidation
