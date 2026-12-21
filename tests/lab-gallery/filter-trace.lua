-- Disposable Gallery only. Configure once on each original. Subsequent
-- challenges add items to input chests without rewriting any filter.
local trace = {}
local cases = {
    {key="any", x=4.5, y=0.5, filter={name="iron-plate"}},
    {key="normal", x=4.5, y=-2.5, filter={name="iron-plate",quality="normal",comparator="="}},
    {key="rare", x=-4.5, y=0.5, filter={name="iron-plate",quality="rare",comparator="="}}
}
local grades = {"normal","uncommon","rare","epic","legendary"}
local function subject(name)
    return name and name:match("^Gallery%-filters%-%a+%-1$")
end

local function emit(stage, row)
    row.stage, row.tick = stage, game.tick
    local trial = assert(row.name:match("^Gallery%-filters%-(%a+)%-[12]$"))
    helpers.write_file("gallery-filters-"..trial..".jsonl", helpers.table_to_json(row).."\n", true, 0)
end

local function field(value)
    if value == nil then return {kind="nil"} end
    return {kind=type(value),value=type(value) == "string" and value or assert(value.name)}
end

local function read(e)
    local row = {unit=e.unit_number,position=e.position,enabled=e.use_filters,mode=e.inserter_filter_mode,
        count=e.filter_slot_count,slots={}}
    for i=1,row.count do
        local f = e.get_filter(i)
        if f == nil then row.slots[i] = {kind="nil"}
        else
            row.slots[i] = {kind="filter",name=field(f.name),quality=field(f.quality),comparator=field(f.comparator)}
        end
    end
    return row
end

local function counts(inv)
    local result = {}
    for _,quality in ipairs(grades) do
        result[quality] = inv.get_item_count{name="iron-plate",quality=quality}
    end
    result.copper = inv.get_item_count{name="copper-plate",quality="normal"}
    return result
end

local function sample(p, action)
    local s = p.surface
    local start = action == "start"
    local function entity(name,x,y)
        local pos = {x,y}
        if not start then return assert(s.find_entity(name,pos), "missing "..name) end
        assert(s.get_tile(pos).name == "space-platform-foundation", "no foundation at "..x..","..y)
        assert(s.count_entities_filtered{position=pos} == 0, "occupied at "..x..","..y)
        local e = assert(s.create_entity{name=name,position=pos,force=p.force,direction=defines.direction.north})
        assert(e.position.x == x and e.position.y == y)
        return e
    end
    if start then
        local pad = {}
        for x=5,7 do
            for y=-1,1 do pad[#pad+1] = {name="space-platform-foundation",position={x,y}} end
        end
        s.set_tiles(pad)
        entity("solar-panel",6.5,0.5)
    end
    local row = {index=p.index,surface=s.index,hub=p.hub.unit_number,name=p.name,arms={}}
    for _,c in ipairs(cases) do
        local e = entity("inserter",c.x,c.y)
        local input = entity("steel-chest",c.x,c.y-1).get_inventory(defines.inventory.chest)
        local output = entity("steel-chest",c.x,c.y+1).get_inventory(defines.inventory.chest)
        if start then
            e.use_filters = true
            e.inserter_filter_mode = "whitelist"
            e.set_filter(1,c.filter)
        end
        if start or action == "feed" then
            for _,quality in ipairs(grades) do
                assert(input.insert{name="iron-plate",quality=quality,count=1} == 1)
            end
            assert(input.insert{name="copper-plate",count=1} == 1)
        end
        row.arms[c.key] = {settings=read(e),input=counts(input),output=counts(output),
            active=e.active,energy=e.energy,holding=e.held_stack.valid_for_read}
    end
    return row
end

function trace.probe(stage, index, name, action, resident)
    local force = game.forces.player
    local p
    if action == "start" then
        for _,other in pairs(force.platforms) do assert(other.name ~= name) end
        p = assert(force.create_space_platform{name=name,planet="nauvis",starter_pack="space-platform-starter-pack"})
        p.apply_starter_pack()
    else
        p = assert(force.platforms[index])
        assert(p.name == name)
    end
    local row = sample(p,action)
    if resident then row.resident = sample(assert(force.platforms[resident]),action) end
    emit(stage,row)
    return {index=p.index,tick=game.tick}
end

function trace.live(stage,p,id,success)
    if not p or not subject(p.name) then return end
    if stage == "before_freeze" and p.name == "Gallery-filters-source-1" then
        trace.sourceFault = assert(p.surface.find_entity("inserter",{cases[1].x,cases[1].y}))
    end
    local row = {name=p.name,index=p.index,surface=p.surface.index,id=id,success=success,arms={}}
    row.chests = {}
    for key,arm in pairs(sample(p,"read").arms) do
        row.arms[key] = arm.settings
        row.chests[key] = {input=arm.input,output=arm.output,holding=arm.holding}
    end
    emit(stage,row)
end

-- Challenge the real validator after a correct restore, never its verdict.
function trace.restored(job)
    local p = job.target_platform
    if not job.transfer_id or not subject(p.name) then return end
    trace.live("restored",p,job.transfer_id)
    local arm = assert(p.surface.find_entity("inserter",{cases[1].x,cases[1].y}))
    if p.name == "Gallery-filters-changed-1" then
        arm.set_filter(1,{name="iron-plate",quality="normal",comparator="="})
    elseif p.name == "Gallery-filters-unreadable-1" then
        trace.unreadable = arm
    end
end

function trace.scan(entity, filters, failure)
    if entity.type == "inserter" and entity.surface.platform and subject(entity.surface.platform.name) then
        emit("scan",{name=entity.surface.platform.name,live=read(entity),filters=filters,failure=failure})
    end
end

function trace.payload(stage, data, id, name)
    if name and not subject(name) then return end
    local payload = type(data) == "string" and helpers.json_to_table(data) or data
    if subject(payload.platform_name) then
        emit(stage,{name=payload.platform_name,id=id,entities=payload.entities,verification=payload.verification,
            schema=payload.schema_version})
    end
end

return trace
