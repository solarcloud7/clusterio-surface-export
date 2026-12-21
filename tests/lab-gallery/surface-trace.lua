-- Private Gallery module. The real transfer stages only read live surfaces.
local trace = {}
local pad = {x=19.5, y=4.5}
local subjects = {"burner-inserter", "inserter"}
local originalPlacement

local function emit(row)
    helpers.write_file("gallery-surface.jsonl", helpers.table_to_json(row).."\n", true, 0)
end

local function placement(row)
    return {ignore=row.ignore, pressure=row.pressure, burner=row.checks["burner-inserter"].blueprint_ghost,
        electric=row.checks.inserter.blueprint_ghost}
end

local function read(platform, stage, id)
    local s = platform.surface
    if stage == "created" then
        return {stage=stage, id=id, tick=game.tick, index=platform.index, hasSurface=s ~= nil}
    end
    if stage == "starter" then
        return {stage=stage, id=id, tick=game.tick, index=platform.index, surface=s.index,
            ignore=s.ignore_surface_conditions, pressure=s.get_property("pressure")}
    end
    local row = {stage=stage, id=id, tick=game.tick, index=platform.index, surface=s.index,
        hidden=platform.hidden, ignore=s.ignore_surface_conditions, pressure=s.get_property("pressure"),
        position=pad, tile=s.get_tile(pad).name, occupants=s.count_entities_filtered{position=pad},
        checks={}}
    for _,name in ipairs(subjects) do
        local checks = {}
        for _,mode in ipairs({"manual","manual_ghost","blueprint_ghost","ghost_revive","script"}) do
            checks[mode] = s.can_place_entity{name=name, position=pad, force="player",
                build_check_type=defines.build_check_type[mode]}
        end
        row.checks[name] = checks
    end
    -- The source reading came over Gallery's test connection before transfer.
    -- Report what differs now, without changing the actual validation result.
    if stage == "before_validation" or stage == "held" or stage == "verified" then
        local expected = assert(originalPlacement, "missing independent source")
        local changed, observed = {}, placement(row)
        for key, value in pairs(expected) do
            local actual = observed[key]
            assert(actual ~= nil, "missing placement read")
            if actual ~= value then changed[key] = {source=value, destination=actual} end
        end
        row.comparison = {source=expected, changed=changed}
    end
    return row
end

function trace.observe(platform, stage, id, success)
    local ok, row = pcall(read, platform, stage, id)
    if not ok then return emit{stage=stage, tick=game.tick, unknown=tostring(row)} end
    row.success = success
    emit(row)
end

-- Place a real one-entity blueprint in normal mode. Read the created ghost
-- independently and take it back out before the platform can build it.
local function place(s, stack, name, pad)
    assert(s.count_entities_filtered{position=pad} == 0, "occupied test pad")
    stack.set_blueprint_entities{{entity_number=1, name=name, position={0.5,0.5}}}
    local entities = stack.get_blueprint_entities()
    assert(#entities == 1 and entities[1].name == name)
    local ghosts = stack.build_blueprint{surface=s, force="player", position=pad,
        build_mode=defines.build_mode.normal, skip_fog_of_war=false}
    local found = s.find_entities_filtered{position=pad, type="entity-ghost"}
    local result = {returned=#ghosts, observed=#found}
    assert(#found == #ghosts and #found <= 1, "unexpected blueprint result")
    if #found == 1 then
        local e = found[1]
        assert(e == ghosts[1] and e.ghost_name == name and e.force == game.forces.player)
        result.name, result.position = e.ghost_name, e.position
        assert(e.destroy(), "ghost cleanup failed")
    end
    assert(s.count_entities_filtered{position=pad} == 0, "test pad changed")
    return result
end

local function trial(platform, stage, stack)
    local row = read(platform, stage)
    row.builds, row.conditions = {}, {}
    for _,name in ipairs(subjects) do
        local conditions = {}
        for _,c in pairs(prototypes.entity[name].surface_conditions or {}) do
            conditions[#conditions+1] = {property=c.property, min=c.min, max=c.max,
                actual=platform.surface.get_property(c.property)}
        end
        row.conditions[name] = {count=#conditions, entries=conditions}
        row.builds[name] = place(platform.surface, stack, name, pad)
    end
    emit(row)
    return placement(row)
end

-- The ordinary Gallery pair uses the untouched starter pack. A second pair
-- models an existing script-placed entity without changing either exemption.
function trace.starter(action, index, name, scripted)
    local force = game.forces.player
    local p
    if action == "start" then
        for _, other in pairs(force.platforms) do assert(other.name ~= name) end
        p = assert(force.create_space_platform{name=name, planet="nauvis", starter_pack="space-platform-starter-pack"})
        p.apply_starter_pack()
    else
        p = assert(force.platforms[index])
        assert(p.name == name)
    end
    local s = p.surface
    local row = {tick=game.tick, index=p.index, surface=s.index, name=p.name, hub=p.hub.unit_number,
        pressure=s.get_property("pressure"), ignore=s.ignore_surface_conditions,
        tiles=s.count_tiles_filtered{name="space-platform-foundation"}}
    if action == "start" then
        row.starterEntities = s.count_entities_filtered{}
        row.starterBurners = s.count_entities_filtered{name="burner-inserter"}
    end
    local spot = {x=4.5,y=-3.5}
    if action == "start" or action == "build" then
        assert(s.get_tile(spot).name == "space-platform-foundation")
        local inv = game.create_inventory(1)
        assert(inv[1].set_stack{name="blueprint",count=1})
        row.builds = {}
        for _, prototype in ipairs(subjects) do
            row.builds[prototype] = place(s, inv[1], prototype, spot)
        end
        inv.destroy()
    end
    if not scripted then
        row.burners = s.count_entities_filtered{name="burner-inserter"}
        return row
    end
    local function entity(prototype, y)
        local pos = {4.5,y}
        if action == "start" then
            assert(s.count_entities_filtered{position=pos} == 0)
            return assert(s.create_entity{name=prototype, position=pos, force=force, direction=defines.direction.north})
        end
        return assert(s.find_entity(prototype, pos), "missing "..prototype)
    end
    local arm = entity("burner-inserter", 0.5)
    local from = entity("steel-chest", -0.5).get_inventory(defines.inventory.chest)
    local to = entity("steel-chest", 1.5).get_inventory(defines.inventory.chest)
    if action == "start" then
        arm.pickup_from_left_lane = false
        arm.pickup_from_right_lane = true
        assert(arm.burner.inventory.insert{name="wood",count=1} == 1)
    end
    if action == "start" or action == "feed" then
        assert(from.is_empty() and not arm.held_stack.valid_for_read)
        assert(from.insert{name="iron-plate",count=1} == 1)
    end
    local burning = arm.burner.currently_burning
    row.burners = s.count_entities_filtered{name="burner-inserter"}
    row.arm = {unit=arm.unit_number, name=arm.name, quality=arm.quality.name, position=arm.position,
        direction=arm.direction, pickup=arm.pickup_position, drop=arm.drop_position, active=arm.active,
        left=arm.pickup_from_left_lane, right=arm.pickup_from_right_lane, hand=arm.held_stack_position,
        holding=arm.held_stack.valid_for_read, input=from.get_item_count("iron-plate"), output=to.get_item_count("iron-plate"),
        wood=arm.burner.inventory.get_item_count("wood"), fuel=burning and burning.name.name or "unset",
        remaining=arm.burner.remaining_burning_fuel, heat=arm.burner.heat}
    return row
end

function trace.probe(index, stage, reverse, expected)
    if stage == "twin" then originalPlacement = assert(expected) end
    local platform = assert(game.forces.player.platforms[index])
    local s, inv = platform.surface, game.create_inventory(1)
    local original = s.ignore_surface_conditions
    local ok, result = pcall(function()
        assert(inv[1].set_stack{name="blueprint",count=1})
        local observed = trial(platform, stage, inv[1])
        if reverse then
            s.ignore_surface_conditions = not original
            trial(platform, stage.."_flipped", inv[1])
            s.ignore_surface_conditions = original
            trial(platform, stage.."_restored", inv[1])
        end
        return observed
    end)
    inv.destroy()
    if reverse and s.ignore_surface_conditions ~= original then s.ignore_surface_conditions = original end
    if not ok then
        emit{stage=stage, tick=game.tick, unknown=tostring(result)}
        return {unknown=tostring(result)}
    end
    return {done=true, tick=game.tick, surface=s.index, placement=result}
end

return trace
