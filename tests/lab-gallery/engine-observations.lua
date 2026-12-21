-- One callback on a new surface. These are immediate readbacks, not a transfer.
-- Send the significand in small integers so reporting cannot round the observation.
local function parts(v)
    if type(v) == "boolean" then return v end
    assert(type(v) == "number" and math.abs(v) < math.huge, "expected a finite number")
    local bits = 0
    while v ~= math.floor(v) do
        v, bits = v * 2, bits + 1
    end
    local hi = math.floor(v / 2^26)
    return {hi, v - hi * 2^26, bits}
end

local function observe(f)
    local ok, result = pcall(f)
    if not ok then return {unknown=tostring(result)} end
    return result
end

local function encode(v)
    local function roundtrip(format)
        return observe(function()
            local text
            if format then text = '{"v":' .. format(v) .. '}'
            else text = helpers.table_to_json({v=v}) end
            local ok, decoded = pcall(helpers.json_to_table, text)
            if not ok or type(decoded) ~= "table" or type(decoded.v) ~= "number" then
                return {text=text, unknown=ok and "missing decoded number" or tostring(decoded)}
            end
            return {text=text, decoded=decoded.v, same=decoded.v == v}
        end)
    end
    -- Reproduce the number branch of utils/json-compat.lua separately from the native helper.
    local row = {native=roundtrip(), fallback=roundtrip(tostring),
        g17=roundtrip(function(n) return string.format("%.17g",n) end)}
    if v == math.floor(v) then
        row.integer = roundtrip(function(n) return string.format("%d",n) end)
    end
    return row
end

local function number(v)
    local row = encode(v)
    for _, codec in pairs(row) do
        if codec.decoded then codec.decoded = parts(codec.decoded) end
    end
    row.input = parts(v)
    return row
end

-- Each repeated output after its first occurrence counts as one collision.
local function sample(first, step)
    local stats = {count=64, first=parts(first), step=parts(step)}
    local seen, inputs = {}, {}
    for i=0,stats.count-1 do
        local v = first + i*step
        assert(not inputs[v], "sample contains duplicate input")
        inputs[v] = true
        for name, codec in pairs(encode(v)) do
            local c = stats[name] or {changed=0, textCollisions=0, decodedCollisions=0, unknown=0}
            local outputs = seen[name] or {text={}, decoded={}}
            stats[name], seen[name] = c, outputs
            if codec.unknown then
                c.unknown, c.reason = c.unknown+1, codec.unknown
            else
                if not codec.same then c.changed = c.changed+1 end
                if outputs.text[codec.text] then c.textCollisions = c.textCollisions+1 end
                if outputs.decoded[codec.decoded] then c.decodedCollisions = c.decodedCollisions+1 end
                outputs.text[codec.text], outputs.decoded[codec.decoded] = true, true
            end
        end
    end
    return stats
end

local angle = 0.31234567
local belowOne = 1 - 2^-53
local result = {engine=script.active_mods.base, tick=game.tick, numbers={
    angle=number(angle), adjacent=number(angle+2^-54), oneMinusEpsilon=number(1-2^-52),
    nearby=number(0.7 + 5 * 2^-53), belowOne=number(belowOne), one=number(1),
    int32=number(2^31-1), uint32=number(2^32-1), maxSafe=number(2^53-1)
}, nextIntegerDistinct=2^53+1 ~= 2^53, samples={
    doubles=observe(function() return sample(angle, 2^-54) end),
    integers=observe(function() return sample(2^53-64, 1) end)
}}

local function trial(entity, field, input, sample)
    return observe(function()
        local before = entity[field]
        if input == nil then
            assert(type(before) == "boolean", "cannot toggle " .. field)
            input = not before
        end
        local row = {before=parts(before), input=parts(input)}
        local wrote, err = pcall(function() entity[field] = input end)
        row.write = wrote
        if not wrote then row.writeError = tostring(err) end
        local ok, after = pcall(function() return entity[field] end)
        if not ok or type(after) ~= type(input) then
            row.unknown = ok and "unexpected readback type " .. type(after) or tostring(after)
            return row
        end
        row.after, row.same, row.unchanged = parts(after), after == input, after == before
        if sample then result.numbers[sample] = number(after) end
        return row
    end)
end

local surface
result.surface = "gallery-engine-observations-" .. game.tick
local ok, err = pcall(function()
    assert(not game.surfaces[result.surface], "surface name already in use")
    surface = game.create_surface(result.surface, {width=64, height=64})
    surface.request_to_generate_chunks({0,0}, 1)
    surface.force_generate_chunk_requests()
    local tiles = {}
    for x=-8,8 do for y=-4,4 do
        tiles[#tiles+1] = {name="lab-dark-1", position={x,y}}
    end end
    surface.set_tiles(tiles)
    result.nameTag = observe(function()
        local first = assert(surface.create_entity{name="stone-wall",position={1.5,3.5},force="player"})
        local second = assert(surface.create_entity{name="stone-wall",position={2.5,3.5},force="player"})
        local label = result.surface
        first.name_tag = label
        assert(first.name_tag == label)
        second.name_tag = label
        return {assigned=label, firstCleared=first.name_tag==nil, secondHasLabel=second.name_tag==label}
    end)
    result.turret = observe(function()
        local turret = assert(surface.create_entity{name="artillery-turret", position={-4,0}, force="player"})
        local generic = trial(turret, "orientation", angle)
        local relative = trial(turret, "relative_turret_orientation", angle, "turretReadback")
        return {orientation=generic, relative_turret_orientation=relative,
            artillery_auto_targeting=trial(turret, "artillery_auto_targeting")}
    end)
    result.assembler = observe(function()
        local machine = assert(surface.create_entity{name="assembling-machine-3", position={4.5,0.5}, force="player"})
        machine.set_recipe("iron-gear-wheel")
        assert(machine.get_recipe().name == "iron-gear-wheel", "recipe not selected")
        local epsilon = trial(machine, "crafting_progress", 1-2^-52)
        local near = trial(machine, "crafting_progress", belowOne, "progressReadback")
        return {oneMinusEpsilon=epsilon, belowOne=near, one=trial(machine, "crafting_progress", 1)}
    end)
end)
if not ok then result.unknown = tostring(err) end
if surface then
    local deleted, queued = pcall(game.delete_surface, surface)
    if deleted then result.deletionQueued = queued else result.cleanupUnknown = tostring(queued) end
end
return result
