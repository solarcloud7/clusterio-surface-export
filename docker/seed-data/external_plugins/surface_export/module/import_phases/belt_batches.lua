local BeltBatches = {}

local ISOLATED_TYPES = {
    ["transport-belt"] = true, ["underground-belt"] = true, ["splitter"] = true,
    ["lane-splitter"] = true, ["linked-belt"] = true,
}

local function union_find(size)
    local parent = {}
    for i = 1, size do parent[i] = i end
    local function root(i)
        while parent[i] ~= i do parent[i] = parent[parent[i]]; i = parent[i] end
        return i
    end
    local function join(a, b)
        a, b = root(a), root(b)
        if a ~= b then parent[math.max(a, b)] = math.min(a, b) end
    end
    return root, join
end

local function connect_entities(entities)
    local index_of = {}
    for i, entity in ipairs(entities) do
        if not entity or not entity.valid then return nil, nil, "missing entity" end
        if not ISOLATED_TYPES[entity.type] then return nil, nil, "unsupported isolation boundary: " .. entity.type end
        index_of[entity.unit_number] = i
    end
    local root, join = union_find(#entities)
    local function connect(i, neighbour)
        if not neighbour then return true end
        local other = neighbour.valid and index_of[neighbour.unit_number]
        if not other then return false end
        join(i, other)
        return true
    end
    for i, entity in ipairs(entities) do
        local neighbours = entity.belt_neighbours
        for _, list in ipairs({neighbours.inputs or {}, neighbours.outputs or {}}) do
            for _, neighbour in pairs(list) do
                if not connect(i, neighbour) then return nil, nil, "external belt connection" end
            end
        end
        if entity.type == "underground-belt" and not connect(i, entity.underground_belt_neighbour) then
            return nil, nil, "external underground connection"
        end
        if entity.type == "linked-belt" and not connect(i, entity.linked_belt_neighbour) then
            return nil, nil, "external linked belt connection"
        end
    end
    return root, join
end

function BeltBatches.networks(entities, joined)
    local ids, count, numbered = {}, 0, {}
    local ok, root, join, reason = pcall(connect_entities, entities)
    if not ok then
        reason, root = "belt connections could not be read: " .. tostring(root), nil
        log("[Belt batches] " .. reason .. "; every belt is treated as one network")
    end
    if not root then
        for i in ipairs(entities) do ids[i] = 1 end
        return ids, #entities > 0 and 1 or 0, reason
    end
    for _, indices in ipairs(joined or {}) do
        for _, index in ipairs(indices) do join(indices[1], index) end
    end
    for i in ipairs(entities) do
        local key = root(i)
        if not numbered[key] then
            count = count + 1
            numbered[key] = count
        end
        ids[i] = numbered[key]
    end
    return ids, count
end

function BeltBatches.plan(groups, entity_map, budget)
    local function atomic(reason)
        local indices, cost = {}, 0
        for i, g in ipairs(groups) do indices[#indices + 1] = i; cost = cost + math.max(#g.slots, #g.members, 1) end
        return { batches = {{ indices = indices, cost = cost }}, cursor = 1, networks = 1, atomic_reason = reason }
    end
    local entities, slot_of, group_slots = {}, {}, {}
    for i, g in ipairs(groups) do
        group_slots[i] = {}
        for _, member in ipairs(g.members) do
            local entity = entity_map[member.id]
            if not entity or not entity.valid then return atomic("missing destination entity") end
            local slot = slot_of[member.id]
            if not slot then
                slot = #entities + 1
                entities[slot] = entity
                slot_of[member.id] = slot
            end
            group_slots[i][#group_slots[i] + 1] = slot
        end
    end
    local network_of_entity, _, reason = BeltBatches.networks(entities, group_slots)
    if reason then return atomic(reason) end
    local networks, by_key = {}, {}
    for i, group in ipairs(groups) do
        local key = group_slots[i][1] and network_of_entity[group_slots[i][1]] or ("group:" .. i)
        local network = by_key[key]
        if not network then
            network = { indices = {}, cost = 0 }
            by_key[key] = network
            networks[#networks + 1] = network
        end
        network.indices[#network.indices + 1] = i
        network.cost = network.cost + math.max(#group.slots, #group.members, 1)
    end
    local batches, current = {}, nil
    for _, network in ipairs(networks) do
        if not current or current.cost + network.cost > budget then
            current = { indices = {}, cost = 0 }; batches[#batches + 1] = current
        end
        for _, i in ipairs(network.indices) do current.indices[#current.indices + 1] = i end
        current.cost = current.cost + network.cost
    end
    for _, batch in ipairs(batches) do table.sort(batch.indices) end
    return { batches = batches, cursor = 1, networks = #networks }
end

return BeltBatches
