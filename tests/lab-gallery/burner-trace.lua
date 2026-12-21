-- Installed only on Gallery's disposable distinct-tag pair. Keep the real
-- transfer read-only. Control writes target three new entities after release.
local trace = {}
local name = "burner-inserter"
local tracked, released, trial

local function emit(stage, row)
    row.stage, row.tick = stage, game.tick
    helpers.write_file("gallery-burner.jsonl", helpers.table_to_json(row).."\n", true, 0)
end

local function observe(stage, fn)
    local ok, err = pcall(fn)
    if not ok then emit(stage, {unknown=tostring(err)}) end
end

local function snapshot(e)
    assert(e and e.valid and e.name == name, "missing burner inserter")
    local b, pos, hand = e.burner, e.position, e.held_stack_position
    local burning = b.currently_burning
    local fuel = {kind="unset"}
    if burning then
        fuel = {kind="item", name=burning.name.name, quality=burning.quality.name}
    end
    return {
        unit=e.unit_number, surface=e.surface.index, position=pos, direction=e.direction,
        active=e.active, disabled=e.disabled_by_script, status=e.status, fuel=fuel,
        remaining=b.remaining_burning_fuel, heat=b.heat, energy=e.energy, capacity=b.heat_capacity,
        hand={x=hand.x-pos.x, y=hand.y-pos.y}, holding=e.held_stack.valid_for_read,
        fuelEmpty=b.inventory.is_empty(), pickup=e.pickup_position, drop=e.drop_position
    }
end

local function record(row, data)
    row.sourceUnit = data.entity_id
    row.burner = data.specific_data.burner
    row.energy = data.specific_data.energy
end

function trace.entity(stage, e, data, id)
    if not (e and e.valid and e.name == name) then return end
    observe(stage, function()
        local row = {live=snapshot(e), id=id}
        if data then record(row, data) end
        if stage == "created" then
            tracked = e
            local proto = e.prototype
            row.prototype = {
                movement=proto.energy_per_movement, rotation=proto.energy_per_rotation,
                extensionSpeed=proto.get_inserter_extension_speed(e.quality),
                rotationSpeed=proto.get_inserter_rotation_speed(e.quality),
                effectivity=proto.burner_prototype.effectivity, quality=e.quality.name
            }
        end
        emit(stage, row)
    end)
end

function trace.surface(stage, surface, id, success)
    observe(stage, function()
        local found = surface.find_entities_filtered{name=name}
        assert(#found == 1, "ambiguous burner")
        if stage == "released" then released = game.tick end
        emit(stage, {live=snapshot(found[1]), id=id, success=success})
    end)
end

function trace.payload(stage, data, id)
    observe(stage, function()
        local payload = type(data) == "string" and helpers.json_to_table(data) or data
        local row = {id=id}
        for _, item in ipairs(payload.entities) do
            if item.name == name then
                assert(not row.sourceUnit, "duplicate burner record")
                record(row, item)
                row.flags = payload.verification.entity_flags["entity_"..item.entity_id]
            end
        end
        assert(row.sourceUnit, "no burner record")
        emit(stage, row)
    end)
end

-- Restore the original fuel and energy on an empty pad without using the
-- serializer, import code or held state. Never set hand position.
local function charge(e, original)
    e.disabled_by_script = true
    e.burner.currently_burning = {name=original.fuel.name, quality=original.fuel.quality}
    e.burner.remaining_burning_fuel = original.remaining
    e.energy = original.energy
end

local function start(s)
    local surface = game.create_surface("gallery-burner-"..game.tick, {width=64,height=64})
    surface.request_to_generate_chunks({0,0},1)
    surface.force_generate_chunk_requests()
    local tiles = {}
    for x=-9,9 do for y=-4,4 do tiles[#tiles+1] = {name="lab-dark-1",position={x,y}} end end
    surface.set_tiles(tiles)
    s.surface, s.first = surface, game.tick
    local original = s.original
    for i, key in ipairs({"fresh","delayed","disabled"}) do
        local e = assert(surface.create_entity{name=name,position={x=6*i-11.5,y=0.5},
            direction=original.direction,quality="normal",force="player"})
        charge(e, original)
        s[key] = e
    end
    s.fresh.disabled_by_script = false
end

local function control_tick(s)
    if not s.first then start(s) end
    local elapsed = game.tick - s.first
    if elapsed == 100 then
        emit("settled_before_recharge", {live=snapshot(s.fresh)})
        -- Same item, energy writes and activation for an already-settled arm.
        charge(s.fresh, s.original)
        s.fresh.disabled_by_script = false
        s.delayed.disabled_by_script = false
    end
    emit("control", {elapsed=elapsed, fresh=snapshot(s.fresh), delayed=snapshot(s.delayed),
        disabled=snapshot(s.disabled), arrival=snapshot(tracked)})
    if elapsed == 200 then
        s.done = true
        game.delete_surface(s.surface)
    end
end

function trace.tick()
    if tracked and (not released or game.tick <= released + 120) then
        observe("tick", function() emit("tick", {live=snapshot(tracked)}) end)
    end
    if trial and not trial.done and not trial.unknown then
        local ok, err = pcall(control_tick, trial)
        if not ok then trial.unknown = tostring(err) end
    end
end

function trace.controls(index)
    if not trial then
        assert(released and game.tick > released + 120, "release trace unfinished")
        local surface = game.forces.player.platforms[index].surface
        local entities = surface.find_entities_filtered{name=name}
        assert(#entities == 1 and surface.index ~= tracked.surface.index)
        trial = {original=snapshot(entities[1])}
        emit("resident", {live=trial.original})
    end
    return {done=trial.done == true, unknown=trial.unknown}
end

return trace
