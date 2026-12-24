local MachineText = require("modules/surface_export/utils/machine-text")
local FurnaceProgress = {}
local START_TIMEOUT = 300

-- Recipe names are not sufficient across mod packs. Compare the consumed items
-- by name and total quantity before making any change to the input inventory.
local function same_inputs(saved, current)
    if type(saved) ~= "table" or not next(saved) then return false end
    local counts = {}
    for _, item in pairs(saved) do
        if type(item) ~= "table" or item.type ~= "item" or type(item.name) ~= "string"
            or type(item.amount) ~= "number" or item.amount <= 0 or item.amount % 1 ~= 0 then return false end
        counts[item.name] = (counts[item.name] or 0) + item.amount
    end
    for _, item in pairs(current) do
        if item.type ~= "item" or not counts[item.name] then return false end
        counts[item.name] = counts[item.name] - item.amount
        if counts[item.name] == 0 then counts[item.name] = nil end
    end
    return not next(counts)
end

-- A furnace consumes its inputs when it starts. They are absent from the cargo census.
-- Factorio picks the recipe from the input and ignores progress writes before the craft starts.
-- Restore one craft after validation, while destination preparation can still abort the transfer.
function FurnaceProgress.restore(entity, data, was_active, transfer_id)
    if not transfer_id and data.furnace_ingredients == nil then
        log("[Import] Legacy furnace craft has no ingredient record. Skipping its progress and input refund.")
        return
    end
    local recipe = prototypes.recipe[data.recipe]
    local input = entity.get_inventory(defines.inventory.crafter_input)
    local function refuse(reason)
        error(string.format("Cannot restore %s in %s: %s", data.recipe, MachineText.name(entity), reason), 0)
    end
    if not recipe or not input or not next(recipe.ingredients) then refuse("missing recipe or input") end
    if not same_inputs(data.furnace_ingredients, recipe.ingredients) then
        refuse("missing or incompatible source ingredients. Re-export with matching recipes on both servers")
    end

    local quality = data.recipe_quality or "normal"
    local inserted = {}
    for _, ingredient in pairs(recipe.ingredients) do
        local stack = { name = ingredient.name, count = ingredient.amount, quality = quality }
        local ok, count = pcall(input.insert, stack)
        if ok and count > 0 then
            stack.count = count
            inserted[#inserted + 1] = stack
        end
        if not ok or count ~= ingredient.amount then
            for _, added in ipairs(inserted) do input.remove(added) end
            refuse(ok and ("no room for " .. ingredient.name) or tostring(count))
        end
    end

    if not was_active then return end
    local pending = storage.pending_furnace_progress or {}
    storage.pending_furnace_progress = pending
    pending[#pending + 1] = {
        entity = entity, recipe = data.recipe, quality = quality, progress = data.crafting_progress,
        transfer_id = transfer_id,
    }
end

local function waiting(record)
    local entity = record.entity
    if not (entity and entity.valid) then return false end
    if record.transfer_id and (storage.destination_holds or {})[record.transfer_id] then
        record.deadline = nil
        return true
    end
    -- Startup recovery can pause this service for longer than the entire start window.
    record.deadline = record.deadline or (game.tick + START_TIMEOUT)
    if not entity.is_crafting() then
        if game.tick < record.deadline then return true end
        log(string.format("[Import] %s did not start %s within %d ticks. Its inputs were restored.",
            entity.name, record.recipe, START_TIMEOUT))
        return false
    end
    local recipe, quality = entity.get_recipe()
    if not recipe or recipe.name ~= record.recipe or (quality and quality.name or "normal") ~= record.quality then
        log(string.format("[Import] %s started a different craft. Skipping saved progress for %s (%s).",
            entity.name, record.recipe, record.quality))
    elseif record.progress > entity.crafting_progress then
        local ok, err = pcall(function() entity.crafting_progress = record.progress end)
        if not ok then log(string.format("[Import] Could not restore %s progress: %s", record.recipe, err)) end
    end
    return false
end

function FurnaceProgress.process_tick()
    local pending = storage.pending_furnace_progress
    if not pending then return end
    local keep = 0
    for _, record in ipairs(pending) do
        if waiting(record) then
            keep = keep + 1
            pending[keep] = record
        end
    end
    for i = #pending, keep + 1, -1 do pending[i] = nil end
    if keep == 0 then storage.pending_furnace_progress = nil end
end

return FurnaceProgress
