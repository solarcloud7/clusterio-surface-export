-- Disposable Gallery only. Copy observations straight to script-output before
-- a later stage can change a table. Never create a control behavior or modify a job.
local trace = {}
local name = "programmable-speaker"

local function emit(stage, data)
    data.stage, data.tick = stage, game.tick
    helpers.write_file("gallery-speaker.jsonl", helpers.table_to_json(data).."\n", true, 0)
end

local function protect(stage, fn)
    local ok, failure = pcall(fn)
    if not ok then emit(stage, {unknown=tostring(failure)}) end
end

local function read(fn)
    local ok, value = pcall(fn)
    if not ok then return {kind="unknown", error=tostring(value)} end
    return {kind=type(value), value=value}
end

local function live(entity)
    assert(entity and entity.valid and entity.name == name, "missing speaker")
    return {
        unit=entity.unit_number, surface=entity.surface.index, position=entity.position,
        parameters=read(function() return entity.parameters end),
        volume=read(function() return entity.parameters.volume_signal_id end),
        controlled=read(function() return entity.parameters.volume_controlled_by_signal end),
        alert=read(function() return entity.alert_parameters.icon_signal_id end),
        behavior=read(function()
            local cb = entity.get_control_behavior()
            if cb then return cb.object_name end
        end)
    }
end

function trace.entity(stage, entity, record, details)
    if (record and record.name == name) or (entity and entity.valid and entity.name == name) then
        protect(stage, function()
            emit(stage, {live=live(entity), record=record, details=details})
        end)
    end
end

function trace.surface(stage, surface, details)
    protect(stage, function()
        local found = surface.find_entities_filtered{name=name}
        assert(#found == 1, "expected one speaker")
        emit(stage, {live=live(found[1]), details=details})
    end)
end

local function keys(t)
    local result = {}
    for key in pairs(t) do result[#result+1] = key end
    table.sort(result)
    return result
end

function trace.payload(stage, data, job, details)
    protect(stage, function()
        if type(data) == "string" then
            -- Also look outside the entity record for an alternate representation.
            details.document = {}
            for _, key in ipairs({"volume_signal_id", "volume_controlled_by_signal", "speaker_parameters",
                    "icon_signal_id", "signal-C"}) do
                details.document[key] = data:find('"'..key..'"', 1, true) ~= nil
            end
        end
        local payload = type(data) == "string" and helpers.json_to_table(data) or data
        local verification = assert(payload.verification)
        local flags = assert(verification.entity_flags)
        local speaker
        for _, record in ipairs(payload.entities) do
            if record.name == name then
                assert(not speaker, "duplicate speaker")
                speaker = record
            end
        end
        assert(speaker, "missing speaker record")
        emit(stage, {job=job, record=speaker, details=details, verification=keys(verification),
            flags=read(function() return flags["entity_"..speaker.entity_id] end)})
    end)
end

function trace.validation(stage, job, expected, success, result)
    protect(stage, function()
        local flags = job.platform_data.verification.entity_flags
        for _, record in ipairs(job.entities_to_create) do
            if record.name == name then
                emit(stage, {job=job.job_id, transfer=job.transfer_id, record=record,
                    live=live(job.entity_map[record.entity_id]), expected=keys(expected),
                    flags=read(function() return flags["entity_"..record.entity_id] end),
                    success=success, items=result.itemCountMatch, fluids=result.fluidCountMatch,
                    tiles=result.tileCountMatch, measurement=result.measurementAvailable})
            end
        end
    end)
end

return trace
