local MachineText = require("modules/surface_export/utils/machine-text")
local ArrivalWarnings = require("modules/surface_export/core/arrival-warnings")
local FurnaceProgress = {}
local START_TIMEOUT = 300
local LOOK_TICKS = 60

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
-- Returns false when the input is too full for all of them. Then it holds exactly what the original's input held.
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
            if not ok then refuse(tostring(count)) end
            return false
        end
    end
    return true
end

-- Factorio picks the recipe from the input and ignores writes of the progress and the bonus before the craft starts.
-- Restore one craft after validation, while destination preparation can still abort the transfer.
function FurnaceProgress.restore(entity, data, was_active, transfer_id)
    -- Files of 0.13.0-beta.8 and older have only the numbers, which JSON may have changed in the last digit.
    local exact, last = data.exact_craft or {}, data.bonus_recipe or {}
    local progress = data.recipe and (tonumber(exact.crafting_progress) or data.crafting_progress) or 0
    if progress > 0 then
        if not transfer_id and data.furnace_ingredients == nil then
            log("[Import] Legacy furnace craft has no ingredient record. Skipping its progress and input refund.")
            return
        end
        if not return_inputs(entity, data) then
            -- The craft can start from the full input. That makes room, and then the furnace gets them.
            storage.owed_furnace_inputs = storage.owed_furnace_inputs or {}
            storage.owed_furnace_inputs[entity.unit_number] = { entity = entity, transfer_id = transfer_id,
                recipe = data.recipe, recipe_quality = data.recipe_quality, crafting_progress = progress,
                result_quality = data.result_quality, furnace_ingredients = data.furnace_ingredients }
        end
    end
    local record = {
        entity = entity, unit_number = entity.unit_number, recipe = data.recipe or last.name,
        quality = data.recipe_quality or last.quality or "normal",
        progress = progress, bonus = tonumber(exact.bonus_progress) or data.bonus_progress, result_quality = data.result_quality, stopped = not was_active, transfer_id = transfer_id,
    }
    if progress > 0 then
        storage.pending_furnace_progress = storage.pending_furnace_progress or {}
        table.insert(storage.pending_furnace_progress, record)
    else
        storage.waiting_furnace_bonus = storage.waiting_furnace_bonus or {}
        storage.waiting_furnace_bonus[record.unit_number] = record
    end
end

local function lose(record, losses, reason)
    log(string.format("[Import] The progress, productivity bonus or rolled quality of %s was lost: %s", MachineText.name(record.entity), reason))
    if not record.transfer_id then return end
    losses[record.transfer_id] = losses[record.transfer_id] or {}
    table.insert(losses[record.transfer_id], record.entity)
end

-- What the furnace has once its saved work is back.
local function with_saved_work(record)
    local progress, bonus = record.entity.crafting_progress, record.entity.bonus_progress or 0
    -- What the copy did up to the saved progress takes the place of the original's work. The rest is new.
    local new = 1
    if record.progress > 0 then new = progress > 0 and math.max(0, progress - record.progress) / progress or 0 end
    return math.max(progress, record.progress), (record.bonus or 0) + bonus * new
end

-- Returns what is left of a bonus that is more than a full one.
local function put_back(record)
    local entity = record.entity
    local progress, bonus = with_saved_work(record)
    local wanted = math.min(1, bonus)
    if progress ~= entity.crafting_progress then entity.crafting_progress = progress end
    if wanted ~= (entity.bonus_progress or 0) then entity.bonus_progress = wanted end
    -- The game pays a full bonus out when the machine runs on.
    assert(entity.crafting_progress >= record.progress - 1e-9 and (wanted == 1 or math.abs((entity.bonus_progress or 0) - wanted) < 1e-9),
        "the game kept other values")
    -- The copy's craft has rolled its own. The game ignores a quality written before the craft starts.
    if record.progress > 0 and record.result_quality then
        entity.result_quality = record.result_quality
        assert(entity.result_quality.name == record.result_quality, "the game kept another quality for its products")
    end
    return bonus - wanted
end

-- An idle furnace keeps its bonus until it gets another recipe, even if that craft has not started.
local function got_another_recipe(record)
    local recipe, quality = record.entity.get_recipe()
    local last = not recipe and record.entity.previous_recipe
    if last then recipe, quality = last.name, last.quality end
    return recipe ~= nil and (recipe.name ~= record.recipe or (quality and quality.name or "normal") ~= record.quality)
end

local function cannot_run_yet(record)
    if record.transfer_id and (storage.destination_holds or {})[record.transfer_id] then return true end
    local platform = record.entity.surface.platform
    return platform ~= nil and (storage.locked_platforms or {})[platform.index] ~= nil
end

local function waiting(record, losses)
    local entity = record.entity
    if not (entity and entity.valid) then return false end
    if cannot_run_yet(record) then return true end
    if record.progress > 0 and record.stopped then
        lose(record, losses, "a script keeps it switched off")
        return false
    end
    if got_another_recipe(record) then
        -- On the original another recipe would have ended the bonus of an idle furnace too.
        if record.progress > 0 then lose(record, losses, string.format("it started another craft than %s (%s)", record.recipe, record.quality)) end
        return false
    end
    if not entity.is_crafting() then
        if record.progress == 0 then return true end
        -- A deadline would also pass while startup recovery pauses this service.
        record.waited = (record.waited or 0) + 1
        if record.waited <= START_TIMEOUT then return true end
        lose(record, losses, string.format("it did not start %s within %d ticks", tostring(record.recipe), START_TIMEOUT))
        return false
    end
    local ok, rest = pcall(put_back, record)
    if not ok then
        lose(record, losses, tostring(rest))
        return false
    end
    record.bonus = rest
    return record.progress == 0 and rest > 0
end

-- Without power, or switched off, a furnace can stay full for as long as it likes. Nothing else keeps these items.
local function pay_owed_inputs()
    for unit_number, owed in pairs(storage.owed_furnace_inputs) do
        local entity = owed.entity
        if not (entity and entity.valid) then
            storage.owed_furnace_inputs[unit_number] = nil
        elseif (entity.is_crafting() or game.tick % LOOK_TICKS == 0) and not cannot_run_yet(owed) then
            local ok, paid = pcall(return_inputs, entity, owed)
            if not ok then log("[Import] " .. tostring(paid)) end
            if paid or not ok then storage.owed_furnace_inputs[unit_number] = nil end
        end
    end
    if not next(storage.owed_furnace_inputs) then storage.owed_furnace_inputs = nil end
end

function FurnaceProgress.process_tick()
    local pending, idle, losses = storage.pending_furnace_progress, storage.waiting_furnace_bonus, {}
    if pending then
        local keep = 0
        for _, record in ipairs(pending) do
            if waiting(record, losses) then
                keep = keep + 1
                pending[keep] = record
            end
        end
        for i = #pending, keep + 1, -1 do pending[i] = nil end
        if keep == 0 then storage.pending_furnace_progress = nil end
    end
    -- An idle furnace may wait for ore for hours, and no event says when it starts.
    if idle and game.tick % LOOK_TICKS == 0 then
        for unit_number, record in pairs(idle) do
            if not waiting(record, losses) then idle[unit_number] = nil end
        end
        if not next(idle) then storage.waiting_furnace_bonus = nil end
    end
    if storage.owed_furnace_inputs then pay_owed_inputs() end
    for transfer_id, furnaces in pairs(losses) do ArrivalWarnings.send(transfer_id, "furnace_progress", furnaces) end
end

-- For an export of a ship that arrived shortly before. The furnace itself does not show yet what it still gets back.
function FurnaceProgress.add_waiting(entity, data)
    local owed = (storage.owed_furnace_inputs or {})[entity.unit_number]
    if owed then
        -- Its next craft has just begun and the input is not full any more. One tick later it has everything.
        if entity.is_crafting() then error(MachineText.name(entity) .. " is still getting its ingredients back. Send the ship again", 0) end
        -- It holds exactly what the original held in the middle of its craft, so it travels like that.
        data.recipe, data.recipe_quality, data.crafting_progress = owed.recipe, owed.recipe_quality, owed.crafting_progress
        data.result_quality = owed.result_quality
    end
    local record = (storage.waiting_furnace_bonus or {})[entity.unit_number]
    for _, pending in ipairs(storage.pending_furnace_progress or {}) do
        if pending.unit_number == entity.unit_number then record = pending end
    end
    if not record or got_another_recipe(record) then return end
    local progress, bonus = with_saved_work(record)
    data.bonus_progress = math.min(1, bonus)
    -- Without a craft, its ingredients are back in the input and travel as items.
    if entity.is_crafting() then
        data.crafting_progress = progress
        if record.progress > 0 then data.result_quality = record.result_quality or data.result_quality end
    end
    return record
end

return FurnaceProgress
