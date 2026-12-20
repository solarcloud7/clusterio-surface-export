-- Staged only in disposable Gallery. A remote call starts or polls the trial.
-- The existing module tick handler calls this same function with true.
local trials = {
    {"0", 0}, {"2^-52", 2^-52}, {"0.5", 0.5},
    {"1-2^-52", 1-2^-52}, {"1-2^-53", 1-2^-53}, {"1", 1}
}

local function place(surface, name, x, y)
    return assert(surface.create_entity{name=name, position={x,y}, force="player"}, "cannot place "..name)
end

local function prepare(s)
    local r = s.report
    assert(not game.surfaces[r.surface], "scratch surface already exists")
    s.surface = game.create_surface(r.surface, {width=64, height=64})
    s.surface.request_to_generate_chunks({0,0}, 1)
    s.surface.force_generate_chunk_requests()
    local tiles = {}
    for x=-10,9 do for y=-7,6 do
        tiles[#tiles+1] = {name="lab-dark-1", position={x,y}}
    end end
    s.surface.set_tiles(tiles)
    for _, plates in ipairs({0,2}) do
        for i, trial in ipairs(trials) do
            local m = place(s.surface, r.machine, 3*i-10.5, plates == 0 and -3.5 or 3.5)
            m.set_recipe(r.recipe)
            assert(m.get_recipe().name == r.recipe, "wrong recipe")
            m.energy = 0
            local input = m.get_inventory(defines.inventory.crafter_input)
            if plates > 0 then assert(input.insert{name="iron-plate",count=plates} == plates) end
            assert(input.get_item_count("iron-plate") == plates, "wrong starting ingredients")
            assert(m.get_inventory(defines.inventory.crafter_output).is_empty(), "output not empty")
            m.crafting_progress = trial[2]
            s.machines[#s.machines+1] = {entity=m, requested=trial[2]}
            r.rows[#r.rows+1] = {requested=trial[1], inserted=plates}
        end
    end
end

-- Each tick is an observation time. Compare to the requested value inside Lua,
-- before formatting could merge either neighbour of a boundary.
local function measure(s)
    local r, tick = s.report, game.tick
    assert(tick == s.lastTick+1, "missing crafting observation tick")
    s.lastTick = tick
    for i, specimen in ipairs(s.machines) do
        local m, row = specimen.entity, r.rows[i]
        local plates = m.get_inventory(defines.inventory.crafter_input).get_item_count("iron-plate")
        local gears = m.get_inventory(defines.inventory.crafter_output).get_item_count("iron-gear-wheel")
        local progress, energy = m.crafting_progress, m.energy
        assert(progress >= 0 and progress <= 1, "progress outside [0,1]")
        if tick <= r.connectTick then assert(energy == 0, "unexpected energy before connection") end
        if energy > 0 and not row.firstEnergyTick then row.firstEnergyTick = tick end
        if plates ~= row.inserted and not row.firstPlateChangeTick then row.firstPlateChangeTick = tick end
        if gears > 0 and not row.firstOutput then row.firstOutput = {tick=tick, plates=plates, gears=gears} end
        if tick > r.connectTick and gears > row.unpowered.gears and not row.firstNewOutput then
            row.firstNewOutput = {tick=tick, plates=plates, gears=gears}
        end
        if tick == r.startTick or tick == r.connectTick or tick == r.endTick then
            local key = tick == r.startTick and "initial" or tick == r.connectTick and "unpowered" or "final"
            row[key] = {tick=tick, plates=plates, gears=gears, energized=energy>0,
                matchesRequest=progress==specimen.requested, crafting=m.is_crafting(),
                progress=progress==0 and "zero" or progress==1 and "complete" or "between"}
        end
        if tick == r.endTick then
            assert(row.firstEnergyTick, "no energy observed in machine "..i)
            row.firstPlateChangeTick = row.firstPlateChangeTick or false
            row.firstOutput = row.firstOutput or false
            row.firstNewOutput = row.firstNewOutput or false
        end
    end
    if tick == r.connectTick then
        local supply = place(s.surface, "electric-energy-interface", 3, 0)
        supply.power_production = 500000
        place(s.surface, "substation", 0, 0)
    end
end

return function(onTick)
    local s = storage.sx_gallery_crafting
    if not s then
        if onTick then return end
        s = {machines={}, lastTick=game.tick-1, report={
            engine=script.active_mods.base, surface="gallery-crafting-"..game.tick,
            startTick=game.tick, connectTick=game.tick+30, endTick=game.tick+210,
            machine="assembling-machine-1", recipe="iron-gear-wheel", rows={}
        }}
        storage.sx_gallery_crafting = s
    end
    local r = s.report
    if r.done or r.unknown then return r end
    if (onTick or not s.surface) and game.tick > s.lastTick then
        local ok, err = pcall(function()
            if not s.surface then prepare(s) end
            measure(s)
        end)
        if not ok then r.unknown = tostring(err) end
        if not ok or game.tick == r.endTick then
            if s.surface then
                local deleted, queued = pcall(game.delete_surface, s.surface)
                if deleted then r.deletionQueued = queued else r.cleanupUnknown = tostring(queued) end
            end
            s.surface, s.machines = nil, nil
            if ok then r.done = true end
            return r
        end
    end
    if not onTick then return {done=false, startTick=r.startTick, tick=game.tick, through=s.lastTick} end
end
