local FurnaceProgress = {}
local START_TIMEOUT = 300

-- A furnace consumes its inputs when it starts. They are absent from the cargo census.
-- Factorio picks the recipe from the input and ignores progress writes before the craft starts.
-- Restore one craft after validation, while destination preparation can still abort the transfer.
function FurnaceProgress.restore(entity, data, was_active, transfer_id)
    local recipe = prototypes.recipe[data.recipe]
    local input = entity.get_inventory(defines.inventory.crafter_input)
    local function refuse(reason)
        error(string.format("Cannot restore %s in %s at (%s, %s): %s", data.recipe, entity.name,
            entity.position.x, entity.position.y, reason))
    end
    if not recipe or not input or not next(recipe.ingredients) then refuse("missing recipe or input") end
    for _, ingredient in pairs(recipe.ingredients) do
        if ingredient.type ~= "item" then refuse("unsupported ingredient " .. ingredient.name) end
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
        transfer_id = transfer_id, deadline = game.tick + START_TIMEOUT,
    }
end

local function waiting(record)
    local entity = record.entity
    if not (entity and entity.valid) then return false end
    if record.transfer_id and (storage.destination_holds or {})[record.transfer_id] then
        record.deadline = game.tick + START_TIMEOUT
        return true
    end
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
