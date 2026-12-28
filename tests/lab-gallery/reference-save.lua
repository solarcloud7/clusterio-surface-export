-- Run only in the standalone baker. Loading the saved fixture never runs setup.
assert(not remote.interfaces.surface_export and not storage.source_recovery_journal and not storage.source_recovery_epoch)
assert(not storage.surface_export_lineages and not storage.source_recovery_identities and #game.connected_players == 0)
local platform, platforms = nil, {}
for _, p in pairs(game.forces.player.platforms) do
    assert(p.valid and not platforms[p.name])
    platforms[p.name] = p.index
    if p.name == "oneofeach-fixture-v1" then platform = p end
end
local surface = assert(platform).surface
local function at(name, x, y, add)
    if add then
        local params = {name=name, position={x,y}, force="player"}
        if name == "entity-ghost" then params.inner_name = "assembling-machine-3" end
        assert(surface.create_entity(params), name)
    end
    local found = surface.find_entities_filtered{name=name, position={x,y}, radius=0.1}
    assert(#found == 1, name .. " at " .. x .. "," .. y)
    return found[1]
end
local turret = at("artillery-turret", 146.5, -1.5)
local inserter = at("burner-inserter", 118.5, 54.5)
local wall = at("stone-wall", 6.5, 138.5)
local loader = at("express-loader", 146.5, 69)
local names = {}
for name in pairs(prototypes.item) do names[#names+1] = name end
table.sort(names)
if create then
    local tiles = {}
    for x=2,18 do for y=-15,-8 do
        tiles[#tiles+1] = {name="space-platform-foundation", position={x,y}}
    end end
    surface.set_tiles(tiles)
    turret.artillery_auto_targeting = false
    inserter.pickup_from_left_lane, inserter.pickup_from_right_lane = false, true
    loader.loader_filter_mode = "blacklist"
    wall.name_tag, loader.name_tag = "reference-wall", "reference-loader"
    -- Creatures do not travel, so the ship has none. The remains of one do, as the only simple-entity here.
    for _,e in pairs(surface.find_entities_filtered{type={"unit","unit-spawner","spider-unit","segmented-unit","turret"}}) do e.destroy() end
end
local magazines = at("steel-chest", 4.5, -11.5, create).get_inventory(defines.inventory.chest)
local a = at("entity-ghost", 9.5, -11.5, create)
local b = at("entity-ghost", 14.5, -11.5, create)
local function request(name, quality, slot, count)
    return {id={name=name, quality=quality}, items={in_inventory={{inventory=defines.inventory.crafter_modules,
        stack=slot, count=count}}}}
end
if create then
    for i, rounds in ipairs({7,3}) do
        local stack = magazines[46+i]
        assert(stack.set_stack{name="firearm-magazine", count=1, quality="rare"})
        stack.ammo = rounds
    end
    a.tags = {label="assembly-a", enabled=false, offset=0}
    b.tags = {label="assembly-b", nested={enabled=true, order={3,1}}}
    a.insert_plan = {request("speed-module","normal",0,1), request("efficiency-module","uncommon",1,1)}
    b.insert_plan = {request("productivity-module","rare",0,2)}
end
local function ghost(e)
    assert(e.ghost_name == "assembling-machine-3")
    local requests = {}
    for _,item in pairs(e.item_requests) do
        local quality = type(item.quality) == "string" and item.quality or item.quality.name
        requests[#requests+1] = item.name .. "/" .. quality .. "x" .. item.count
    end
    table.sort(requests)
    return {tags=e.tags, requests=requests, planLength=#e.insert_plan}
end
local readings = {ghosts={ghost(a),ghost(b)}, rounds={}, left=inserter.pickup_from_left_lane,
    right=inserter.pickup_from_right_lane, artillery=turret.artillery_auto_targeting,
    loaderMode=loader.loader_filter_mode, wall=wall.name_tag, loader=loader.name_tag}
for i=47,48 do
    local stack = magazines[i]
    assert(stack.valid_for_read and stack.name == "firearm-magazine" and stack.quality.name == "rare" and stack.count == 1)
    readings.rounds[#readings.rounds+1] = stack.ammo
end
-- One dedicated slot per item, including hidden prototypes. Never pack by successful insert count.
local items, failures, chests = {}, {}, {}
for i,name in ipairs(names) do
    local box = math.floor((i-1)/48)+1
    local slot = (i-1)%48+1
    if slot == 1 then
        local entity = at("steel-chest", 2.5+box, -8.5, create)
        chests[box] = entity.get_inventory(defines.inventory.chest)
        assert(#chests[box] == 48)
    end
    local stack = chests[box][slot]
    if create then
        local ok, placed = pcall(function() return stack.set_stack{name=name, count=1} end)
        if not ok or not placed then failures[name] = tostring(placed) end
        if stack.valid_for_read then
            if name == "repair-pack" then stack.durability = 150 end
            if name == "blueprint" then
                stack.label = "reference-layout"
                stack.set_blueprint_entities({{entity_number=1,name="transport-belt",position={0.5,0.5}}})
            end
            if name == "deconstruction-planner" then stack.set_entity_filter(1, "steel-chest") end
        end
    end
    if stack.valid_for_read then
        assert(stack.count == 1 and stack.name == name and stack.quality.name == "normal", name)
        items[#items+1] = name
    end
end
local entities, universe, mods = {}, {}, {}
for _,e in pairs(surface.find_entities_filtered{}) do entities[e.name] = (entities[e.name] or 0)+1 end
for name,prototype in pairs(prototypes.entity) do universe[name] = prototype.type end
for name,version in pairs(script.active_mods) do mods[name] = version end
return {tick=game.tick, platformName=platform.name, platforms=platforms, mods=mods, readings=readings,
    items=items, failures=failures, itemNames=names, entities=entities, entityTypes=universe}
