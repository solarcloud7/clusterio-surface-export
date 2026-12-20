local f, n = game.forces.player, game.surfaces.nauvis
local p = assert(f.platforms[index])
local h = p.hub
local names = {"refined-concrete", "stone-brick"}
local function stock(inv)
    local result = {}
    for _, name in ipairs(names) do
        result[name] = inv.get_item_count{name=name, quality="normal"}
    end
    return result
end

local pads = n.find_entities_filtered{type="cargo-landing-pad", force=f}
if action == "setup" then
    assert(#pads == 0)
    pads[1] = assert(n.create_entity{name="cargo-landing-pad", position={0,0}, force=f})
end
assert(#pads == 1)
local pad = pads[1]
local main = pad.get_inventory(defines.inventory.cargo_landing_pad_main)
local inv = h.get_inventory(defines.inventory.hub_main)
local section = pad.get_logistic_point()[1].sections[1]
assert(section.is_manual and section.active)
if action == "load" then
    for _, name in ipairs(names) do
        assert(inv.insert{name=name, quality="normal", count=100} == 100)
    end
elseif action == "request" then
    for i, name in ipairs(names) do
        section.set_slot(i, {value={type="item", name=name, quality="normal", comparator="="}, min=100})
    end
    assert(not game.tick_paused and game.speed == 1)
    game.speed = 4
    game.tick_paused = true
    game.ticks_to_run = 3600
elseif action == "reset" then
    assert(game.tick_paused and game.ticks_to_run == 0)
    for i in ipairs(names) do section.clear_slot(i) end
    assert(main.remove{name="stone-brick", quality="normal", count=100} == 100)
    assert(inv.insert{name="stone-brick", quality="normal", count=100} == 100)
    game.speed = 1
    game.tick_paused = false
end

local requests, demand, others, routing = {}, {}, {}, {}
for _, point in pairs(h.get_logistic_point()) do
    for _, s in pairs(point.sections) do
        if s.type == defines.logistic_section_type.request_missing_materials_controlled then
            assert(s.active)
            for i = 1, s.filters_count do
                local r = s.get_slot(i)
                requests[#requests+1] = {r.value.name, r.value.quality, r.min}
                routing[#routing+1] = {name=r.value.name, quality=r.value.quality, request_from=r.request_from}
            end
        end
    end
end
for i, name in ipairs(names) do
    local r = section.get_slot(i)
    if r and r.value then
        assert(r.value.name == name and r.value.quality == "normal" and r.value.comparator == "=")
        demand[name] = r.min
    end
end
for _, other in pairs(f.platforms) do
    if other.index ~= index then
        others[tostring(other.index)] = stock(other.hub)
    end
end
assert(p.paused and p.space_location.name == "nauvis" and p.schedule.records[p.schedule.current].allows_unloading)
assert(h.request_missing_construction_materials and h.get_requester_point().enabled)
assert(not h.item_request_proxy and not storage.sx_omit_zero)
return {tick=game.tick, remaining=game.ticks_to_run, index=index, hub=h.unit_number, pad=pad.unit_number,
    requests=requests, routing=routing, demand=demand, aboard=stock(inv), landed=stock(main), others=others}
