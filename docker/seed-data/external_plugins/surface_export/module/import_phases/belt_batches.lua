local BeltRestoration = require("modules/surface_export/import_phases/belt_restoration")

-- Keep each captured side group's write and physical delta check in one callback.
-- Connected groups may yield: existing cargo can move before the next group's
-- before-snapshot. A group remains indivisible and may exceed the soft work budget.
local BeltBatches = {}

-- Ranks every belt after the belts that feed it: rank[i] is the place of list[i], 1 = furthest upstream.
-- A loop has no such order, so it is cut once, at a belt that is on the loop. Also returns the cut count.
function BeltBatches.upstream_rank(list)
    local index = {}
    for i, entity in ipairs(list) do index[entity.unit_number] = i end
    local feeds, fed, waiting = {}, {}, {}
    for i, entity in ipairs(list) do
        local from = {}
        for _, other in pairs(entity.belt_neighbours.inputs) do
            local j = index[other.unit_number]
            if j then from[#from + 1] = j end
        end
        local partner
        if entity.type == "underground-belt" and entity.belt_to_ground_type == "output" then
            partner = entity.underground_belt_neighbour
        elseif entity.type == "linked-belt" and entity.linked_belt_type == "output" then
            partner = entity.linked_belt_neighbour
        end
        local pj = partner and partner.valid and index[partner.unit_number]
        if pj then from[#from + 1] = pj end
        feeds[i] = from
        waiting[i] = #from
        for _, j in ipairs(from) do
            local to = fed[j]
            if not to then to = {}; fed[j] = to end
            to[#to + 1] = i
        end
    end
    local rank, ranked, queue, head, cuts, scan = {}, 0, {}, 1, 0, 1
    for i = 1, #list do if waiting[i] == 0 then queue[#queue + 1] = i end end
    while ranked < #list do
        if head > #queue then
            while rank[scan] do scan = scan + 1 end
            local at, walked = scan, {}
            while true do
                walked[at] = true
                local up
                for _, j in ipairs(feeds[at]) do if not rank[j] then up = j break end end
                if not up then break end
                at = up
                if walked[at] then break end
            end
            queue[#queue + 1] = at
            cuts = cuts + 1
        end
        local i = queue[head]
        head = head + 1
        if not rank[i] then
            ranked = ranked + 1
            rank[i] = ranked
            for _, j in ipairs(fed[i] or {}) do
                waiting[j] = waiting[j] - 1
                if waiting[j] == 0 and not rank[j] then queue[#queue + 1] = j end
            end
        end
    end
    return rank, cuts
end

function BeltBatches.plan(groups, entity_map, budget)
    local parent, owner, units, entities = {}, {}, {}, {}
    local function root(i)
        while parent[i] ~= i do parent[i] = parent[parent[i]]; i = parent[i] end
        return i
    end
    local function join(a, b)
        a, b = root(a), root(b)
        if a ~= b then parent[math.max(a, b)] = math.min(a, b) end
    end
    local function atomic(reason)
        local indices, cost = {}, 0
        for i, g in ipairs(groups) do indices[#indices + 1] = i; cost = cost + math.max(#g.slots, #g.members, 1) end
        return { batches = {{ indices = indices, cost = cost }}, cursor = 1, networks = 1, atomic_reason = reason }
    end
    for i in ipairs(groups) do parent[i] = i end
    for i, g in ipairs(groups) do
        for _, member in ipairs(g.members) do
            local entity = entity_map[member.id]
            if not entity or not entity.valid then return atomic("missing destination entity") end
            if entity.type ~= "transport-belt" and entity.type ~= "underground-belt" and entity.type ~= "splitter"
                and entity.type ~= "lane-splitter" and entity.type ~= "linked-belt" then
                return atomic("unsupported isolation boundary: " .. entity.type)
            end
            if owner[member.id] then join(i, owner[member.id])
            else
                owner[member.id] = i
                units[entity.unit_number] = i
                entities[#entities + 1] = { entity = entity, group = i }
            end
        end
    end
    local function connect(i, neighbour)
        if not neighbour then return true end
        local other = neighbour.valid and units[neighbour.unit_number]
        if not other then return false end
        join(i, other)
        return true
    end
    for _, entry in ipairs(entities) do
        local neighbours = entry.entity.belt_neighbours
        for _, list in ipairs({neighbours.inputs, neighbours.outputs}) do
            for _, neighbour in pairs(list) do
                if not connect(entry.group, neighbour) then return atomic("external belt connection") end
            end
        end
        if entry.entity.type == "underground-belt"
            and not connect(entry.group, entry.entity.underground_belt_neighbour) then
            return atomic("external underground connection")
        end
    end
    local roots, networks = {}, 0
    for i in ipairs(groups) do
        local key = root(i)
        if not roots[key] then
            roots[key] = true
            networks = networks + 1
        end
    end
    -- Downstream groups go first: cargo already placed keeps moving between callbacks, and this way it
    -- can only move onto belts that already hold their cargo, never onto a belt still waiting for it.
    local list, place = {}, {}
    for n, entry in ipairs(entities) do
        list[n] = entry.entity
        place[entry.entity.unit_number] = n
    end
    local rank = BeltBatches.upstream_rank(list)
    local order, last = {}, {}
    for i, group in ipairs(groups) do
        local furthest = 0
        for _, member in ipairs(group.members) do
            local r = rank[place[entity_map[member.id].unit_number]]
            if r > furthest then furthest = r end
        end
        order[i], last[i] = i, furthest
    end
    table.sort(order, function(a, b)
        if last[a] ~= last[b] then return last[a] > last[b] end
        return a < b
    end)
    local batches, current = {}, nil
    for _, i in ipairs(order) do
        local group = groups[i]
        local cost = math.max(#group.slots, #group.members, 1)
        if not current or current.cost + cost > budget then
            current = { indices = {}, cost = 0 }; batches[#batches + 1] = current
        end
        current.indices[#current.indices + 1] = i
        current.cost = current.cost + cost
    end
    return { batches = batches, cursor = 1, networks = networks }
end

local function carries_belt_items(records)
    for _, record in ipairs(records) do
        local lines = record.specific_data and record.specific_data.items
        for _, line in ipairs(type(lines) == "table" and lines or {}) do
            if type(line) == "table" and line.line ~= nil and type(line.items) == "table" and #line.items > 0 then return true end
        end
    end
    return false
end

local function plan_job(job, side_groups, entity_map)
    local cfg = storage.surface_export_config or {}
    local ok_plan, plan = pcall(BeltBatches.plan, side_groups, entity_map, cfg.belt_batch_size or 500)
    if not ok_plan then
        log("[Import] Belt batch planning failed; using one atomic batch: " .. tostring(plan))
        local indices = {}; for i in ipairs(side_groups) do indices[#indices + 1] = i end
        plan = { batches = {{ indices = indices, cost = 0 }}, cursor = 1, networks = 1 }
    end
    plan.placed, plan.unplaced, plan.anomalies, plan.state = 0, 0, 0, {}
    job.belt_batches = plan
    job.metrics.belt_networks = plan.networks
    log(string.format("[Import] Belt restoration: %d network(s), %d batch(es)%s", plan.networks,
        #plan.batches, plan.atomic_reason and ("; atomic: " .. plan.atomic_reason) or ""))
end

-- Fills the belts of the next batch. Returns whether it was the last one.
function BeltBatches.restore_next(job)
    local entity_map = job.entity_map or {}
    local side_groups = job.platform_data and job.platform_data.belt_side_groups
    local placed = 0
    local more_belts = false
    if side_groups and #side_groups > 0 then
        local unplaced, anomalies
        local shape_ok, shape_err = true, nil
        if not job.belt_batches then shape_ok, shape_err = BeltRestoration.validate_side_groups(side_groups) end
        if not shape_ok then
            log(string.format("[Import] belt_side_groups REFUSED (malformed payload): %s", tostring(shape_err)))
            job.metrics.belt_shape_error = tostring(shape_err)
            unplaced, anomalies = 0, 1
        else
            if not job.belt_batches then plan_job(job, side_groups, entity_map) end
            local progress = job.belt_batches
            local batch = progress.batches[progress.cursor]
            local slice = {}; for _, i in ipairs(batch.indices) do slice[#slice + 1] = side_groups[i] end
            job.metrics.belt_restore_batches = (job.metrics.belt_restore_batches or 0) + 1
            job.metrics.belt_max_batch_work = math.max(job.metrics.belt_max_batch_work or 0, batch.cost)
            local ok_restore, r_placed, r_unplaced, r_anomalies, _, r_state = pcall(BeltRestoration.restore_side_groups, slice,
                entity_map, job.target_platform and job.target_platform.name or job.platform_name)
            if not ok_restore then
                log(string.format("[Import] belt side-restore THREW (routed to verdict, never error()): %s",
                    tostring(r_placed)))
                job.metrics.belt_restore_error = tostring(r_placed)
                placed, unplaced, anomalies = progress.placed, progress.unplaced, progress.anomalies + 1
            else
                progress.placed = progress.placed + r_placed
                progress.unplaced = progress.unplaced + r_unplaced
                progress.anomalies = progress.anomalies + r_anomalies
                placed, unplaced, anomalies = progress.placed, progress.unplaced, progress.anomalies
                if r_state then
                    for key, value in pairs(r_state) do progress.state[key] = (progress.state[key] or 0) + value end
                    r_state = progress.state
                    job.metrics.belt_state_applied = r_state.applied
                    job.metrics.belt_state_unmatched = r_state.unmatched
                    job.metrics.belt_state_failed = r_state.failed
                    job.metrics.belt_state_merge_discarded = r_state.merge_discarded
                    job.metrics.belt_state_declined = r_state.declined
                end
                if not r_state or r_state.failed ~= 0 or r_state.declined ~= 0
                    or r_state.unmatched ~= 0 or r_state.merge_discarded ~= 0 then
                    job.metrics.belt_restore_error = "Belt stack state restoration incomplete"
                    anomalies = anomalies + 1
                end
                progress.cursor = progress.cursor + 1
                more_belts = unplaced == 0 and anomalies == 0 and progress.cursor <= #progress.batches
                    and (progress.state.failed or 0) == 0 and (progress.state.unmatched or 0) == 0
                    and (progress.state.declined or 0) == 0
            end
        end
        job.metrics.belt_side_groups = #side_groups
        job.metrics.belt_unplaced = unplaced
        job.metrics.belt_anomalies = anomalies
        if unplaced > 0 then
            log(string.format("[Import] Side restore UNPLACED: placed=%d unplaced=%d", placed, unplaced))
        end
        if anomalies > 0 then
            log(string.format("[Import] BELT ANOMALIES: %d (placed=%d unplaced=%d) — verdict will refuse",
                anomalies, placed, unplaced))
        end
    elseif carries_belt_items(job.entities_to_create or {}) then
        log("[Import] REFUSED: payload carries belt items but no belt_side_groups (export predates captured source positions)"
            .. " — re-export from the source with the current version")
        job.metrics.belt_shape_error = "payload predates captured source positions (no belt_side_groups); the legacy restore is deleted"
        job.metrics.belt_anomalies = 1
    end
    job.metrics.belt_items_restored = placed
    if more_belts then return false end
    job.belt_batches = nil
    return true
end

return BeltBatches
