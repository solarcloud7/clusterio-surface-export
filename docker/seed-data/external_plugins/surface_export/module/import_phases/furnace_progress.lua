local MachineText = require("modules/surface_export/utils/machine-text")
local ArrivalWarnings = require("modules/surface_export/core/arrival-warnings")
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
local function return_inputs(entity, data)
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
end

-- Factorio picks the recipe from the input and ignores writes of the progress and the bonus before the craft starts.
-- Restore one craft after validation, while destination preparation can still abort the transfer.
function FurnaceProgress.restore(entity, data, was_active, transfer_id)
    local progress, last = data.recipe and data.crafting_progress or 0, data.bonus_recipe or {}
    if progress > 0 then
        if not transfer_id and data.furnace_ingredients == nil then
            log("[Import] Legacy furnace craft has no ingredient record. Skipping its progress and input refund.")
            return
        end
        return_inputs(entity, data)
    end
    local pending = storage.pending_furnace_progress or {}
    storage.pending_furnace_progress = pending
    pending[#pending + 1] = {
        entity = entity, recipe = data.recipe or last.name, quality = data.recipe_quality or last.quality or "normal",
        progress = progress, bonus = data.bonus_progress, stopped = not was_active, transfer_id = transfer_id,
    }
end

local function lose(record, losses, reason)
    log(string.format("[Import] The progress or productivity bonus of %s was lost: %s", MachineText.name(record.entity), reason))
    if not record.transfer_id then return end
    losses[record.transfer_id] = losses[record.transfer_id] or {}
    table.insert(losses[record.transfer_id], record.entity)
end

local function put_back(record)
    local entity = record.entity
    local progress, bonus = entity.crafting_progress, entity.bonus_progress or 0
    -- What the copy did up to the saved progress takes the place of the original's work. The rest is new.
    local new = progress > 0 and math.max(0, progress - record.progress) / progress or 0
    local wanted = math.min(1, (record.bonus or 0) + bonus * new)
    if record.progress > progress then entity.crafting_progress = record.progress end
    if wanted ~= bonus then entity.bonus_progress = wanted end
    -- The game pays a full bonus out at once.
    assert(entity.crafting_progress >= record.progress - 1e-9 and (wanted == 1 or math.abs((entity.bonus_progress or 0) - wanted) < 1e-9),
        "the game kept other values")
end

local function waiting(record, losses)
    local entity = record.entity
    if not (entity and entity.valid) then return false end
    if record.transfer_id and (storage.destination_holds or {})[record.transfer_id] then
        record.deadline = nil
        return true
    end
    if record.stopped then
        lose(record, losses, "a script keeps it switched off")
        return false
    end
    -- Startup recovery can pause this service for longer than the entire start window.
    record.deadline = record.deadline or (game.tick + START_TIMEOUT)
    if not entity.is_crafting() then
        if game.tick < record.deadline then return true end
        lose(record, losses, string.format("it did not start %s within %d ticks", tostring(record.recipe), START_TIMEOUT))
        return false
    end
    local recipe, quality = entity.get_recipe()
    if not recipe or recipe.name ~= record.recipe or (quality and quality.name or "normal") ~= record.quality then
        -- On the original another recipe would have ended the bonus of an idle furnace too.
        if record.progress > 0 then lose(record, losses, string.format("it started another craft than %s (%s)", record.recipe, record.quality)) end
        return false
    end
    local ok, err = pcall(put_back, record)
    if not ok then lose(record, losses, tostring(err)) end
    return false
end

function FurnaceProgress.process_tick()
    local pending = storage.pending_furnace_progress
    if not pending then return end
    local keep, losses = 0, {}
    for _, record in ipairs(pending) do
        if waiting(record, losses) then
            keep = keep + 1
            pending[keep] = record
        end
    end
    for i = #pending, keep + 1, -1 do pending[i] = nil end
    if keep == 0 then storage.pending_furnace_progress = nil end
    for transfer_id, furnaces in pairs(losses) do ArrivalWarnings.send(transfer_id, "furnace_progress", furnaces) end
end

return FurnaceProgress
