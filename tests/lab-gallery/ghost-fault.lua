-- Inserted only in the private negative run, after restoration and before the gate.
-- Read both positions now. A refusal can discard the entire platform this tick.
do
    local fault = storage.sx_gallery_ghost
    if fault and fault.x then
        local function ghost(x)
            local found = job.target_surface.find_entities_filtered{
                type="entity-ghost",position={x,7.5},radius=0.1
            }
            assert(#found == 1 and found[1].ghost_name == "assembling-machine-3")
            return found[1]
        end
        local target = ghost(fault.x)
        for id,entity in pairs(entity_map) do
            if entity == target then fault.id = id end
        end
        fault.count = fault.count + 1
        fault.before = target.item_requests
        target.insert_plan = {}
        fault.after = #target.item_requests
        local peer = ghost(fault.x == 9.5 and 14.5 or 9.5)
        fault.peer = peer.item_requests
        fault.peerPlan = #peer.insert_plan
    end
end
-- Take one joule from the accumulator after its charge was restored.
do
    local fault = storage.sx_gallery_energy
    if fault then
        local found = job.target_surface.find_entities_filtered{name="accumulator"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].energy
        found[1].energy = fault.before - 1
        fault.after = found[1].energy
    end
end
-- Give the lab another name after its own was restored.
do
    local fault = storage.sx_gallery_name
    if fault then
        local found = job.target_surface.find_entities_filtered{name="lab"}
        assert(#found == 1)
        fault.count = fault.count + 1
        fault.before = found[1].backer_name
        found[1].backer_name = "Someone else"
        fault.after = found[1].backer_name
    end
end
