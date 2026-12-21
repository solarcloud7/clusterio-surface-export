-- Disposable reference pair only. Locate hands by physical position, independently
-- of export ids, entity maps, scanner order and the cargo census.
local trace = {}
local slots = {
    {y=-1.5, name="firearm-magazine", quality="rare", rounds=7},
    {y=1.5, name="piercing-rounds-magazine", quality="normal", rounds=3}
}

local function arms(p)
    local s = p.surface
    assert(s.count_entities_filtered{type="inserter"} == 2, "expected two arms")
    return assert(s.find_entity("inserter", {4.5,slots[1].y})),
        assert(s.find_entity("inserter", {4.5,slots[2].y}))
end

local function hand(e)
    local h = assert(e.held_stack)
    assert(h.valid)
    local row = {unit=e.unit_number, position=e.position, direction=e.direction,
        disabled=e.disabled_by_script, occupied=h.valid_for_read}
    if row.occupied then
        row.item = {name=h.name, quality=h.quality.name, count=h.count}
        if h.name == "repair-pack" then row.item.durability = h.durability
        else row.item.rounds = h.ammo end
    end
    return row
end

local function read(p)
    local a,b = arms(p)
    return {tick=game.tick, index=p.index, surface=p.surface.index, hub=p.hub.unit_number,
        name=p.name, hands={hand(a),hand(b)}}
end

function trace.sample(mode, host, index, resident)
    local force = game.forces.player
    local name = "Gallery-hands-"..mode.."-"..host
    local p
    if index == 0 then
        for _,other in pairs(force.platforms) do assert(other.name ~= name) end
        p = assert(force.create_space_platform{name=name,planet="nauvis",starter_pack="space-platform-starter-pack"})
        p.apply_starter_pack()
        for i,spec in ipairs(slots) do
            local pos = {4.5,spec.y}
            assert(p.surface.get_tile(pos).name == "space-platform-foundation")
            assert(p.surface.count_entities_filtered{position=pos} == 0)
            local e = assert(p.surface.create_entity{name="inserter",position=pos,force=force})
            e.disabled_by_script = true
            if mode == "tools" then
                assert(e.held_stack.set_stack{name="repair-pack",count=1})
                e.held_stack.durability = i == 1 and 150 or 75
            else
                assert(e.held_stack.set_stack{name=spec.name,quality=spec.quality,count=1})
                if mode ~= "control" and mode ~= "swap" then e.held_stack.ammo = spec.rounds end
            end
        end
    else
        p = assert(force.platforms[index])
        assert(p.name == name)
    end
    local row = read(p)
    if resident then row.resident = read(assert(force.platforms[resident])) end
    return row
end

local function emit(stage, name, id, row)
    row.stage, row.name, row.id, row.tick = stage, name, id, game.tick
    helpers.write_file("gallery-hands.jsonl", helpers.table_to_json(row).."\n", true, 0)
end

local function subject(name)
    return name and name:match("^Gallery%-hands%-%a+%-1$")
end

function trace.live(stage, p, id, success)
    if not p or not subject(p.name) then return end
    local row = read(p)
    row.success = success
    emit(stage,p.name,id,row)
end

function trace.restored(job)
    local p = job.target_platform
    if not job.transfer_id or not subject(p.name) then return end
    trace.live("restored",p,job.transfer_id)
    -- Never change validation results. Challenge the real comparison after
    -- correct placement, preserving every platform-wide cargo count.
    local a,b = arms(p)
    if p.name == "Gallery-hands-swap-1" then
        assert(a.held_stack.swap_stack(b.held_stack), "hand swap refused by engine")
        trace.live("swapped",p,job.transfer_id)
    elseif p.name == "Gallery-hands-lost-1" then
        a.held_stack.ammo = 10
        trace.live("lost",p,job.transfer_id)
    elseif p.name == "Gallery-hands-missing-1" then
        trace.unreadable = a
    end
end

function trace.scanned(job, entity, record)
    if subject(job.platform_name) and entity.type == "inserter" then
        emit("scanned",job.platform_name,job.job_id,{live=hand(entity), record=record})
    end
end

function trace.payload(stage, data, id, name)
    if name and not subject(name) then return end
    local payload = type(data) == "string" and helpers.json_to_table(data) or data
    if not subject(payload.platform_name) then return end
    emit(stage,payload.platform_name,id,{entities=payload.entities,verification=payload.verification})
end

return trace
