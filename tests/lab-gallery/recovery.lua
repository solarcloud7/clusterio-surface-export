-- Loaded only into the private negative Gallery pair. Exercise real inventory slots,
-- transport lines, capture and rollback in one tick on a disposable platform.
local Lock = require("modules/surface_export/utils/surface-lock")
local Cargo = require("modules/surface_export/core/source-belt-cargo")
local Census = require("modules/surface_export/export_scanners/source-cargo-integrity")
local Scanner = require("modules/surface_export/export_scanners/inventory-scanner")
local Writer = require("modules/surface_export/core/deserializer")
local Target = require("modules/surface_export/core/import-target")

-- The next arrival shall stop at the place that a scenario named. A transfer started in the game cannot name one.
local resolve = assert(Target.resolve)
function Target.resolve(requested)
    local fault = storage.sx_gallery_place
    if fault then fault.count, requested = fault.count + 1, fault.name end
    return resolve(requested)
end

local function with_failure(module, key, operation)
    local original = module[key]
    local calls = 0
    module[key] = function() calls = calls + 1; error("injected " .. key) end
    local ok, reason = pcall(operation)
    module[key] = original
    assert(calls == 1, key .. " fault count " .. calls .. " " .. tostring(reason))
    return ok, reason
end

return function()
    local p = game.forces.player.create_space_platform{name="gallery-recovery",planet="nauvis",starter_pack="space-platform-starter-pack"}
    p.apply_starter_pack()
    local surface = p.surface
    local pod = surface.create_entity{name="cargo-pod",position={0,0},force="player"}
    assert(pod and pod.valid, "missing pod")
    local inventory = pod.get_inventory(defines.inventory.cargo_unit)
    assert(inventory and inventory.valid, "missing cargo inventory " .. tostring(pod.cargo_pod_state))
    local magazine = {name="firearm-magazine",quality="rare",count=1}
    inventory[1].set_stack(magazine)
    inventory[1].ammo = 7
    local hub = p.hub.get_inventory(defines.inventory.hub_main)
    for i=1,#hub do hub[i].set_stack{name="iron-plate",count=100} end
    local ok, reason = pcall(Lock.complete_cargo_pods, surface, p.hub)
    assert(not ok and tostring(reason):find("No empty hub slot",1,true), tostring(reason) .. " " .. tostring(pod.cargo_pod_state))
    assert(pod.valid and inventory[1].ammo == 7 and inventory[1].quality.name == "rare")
    hub.clear()
    local _, _, items = Lock.complete_cargo_pods(surface, p.hub)
    assert(items == 1 and not pod.valid and hub[1].ammo == 7 and hub[1].quality.name == "rare")

    local belt = surface.create_entity{name="transport-belt", position={4.5,0.5}, force="player"}
    local line = belt.get_transport_line(1)
    assert(line.insert_at_back(magazine))
    local function stack() return line.get_detailed_contents()[1].stack end
    stack().ammo = 3
    local job = {platform_index=p.index,job_id="gallery-recovery",belt_entities={belt},census=Census.new({}),
        export_data={entities={{entity_id=1,name=belt.name}}}}
    local lock = {kind="transfer",transfer_job_id=job.job_id}
    assert(not storage.locked_platforms[p.index])
    storage.locked_platforms[p.index] = lock
    Cargo.begin(job)
    local captured, err = with_failure(Scanner, "capture_item_state", function() Cargo.step(job,1) end)
    assert(not captured and tostring(err):find("injected",1,true) and stack().ammo == 3, tostring(err))
    while not Cargo.step(job,1) do end
    Cargo.finish(job)
    assert(#line == 0)
    assert(Cargo.restore(lock,p.name,surface))
    assert(not lock.cleared_belts and #line == 1 and stack().ammo == 3 and stack().quality.name == "rare")
    Cargo.begin(job)
    while not Cargo.step(job,1) do end
    Cargo.finish(job)
    assert(#line == 0)
    local restored, refusal = with_failure(Writer, "restore_item_properties", function()
        return Cargo.restore(lock,p.name,surface)
    end)
    assert(restored and refusal == false and lock.cleared_belts.attempt, tostring(refusal))
    assert(not Cargo.restore(lock,p.name,surface) and #line == 1, "retry duplicated cargo")
    local recorded
    for _,group in ipairs(lock.cleared_belts.groups) do
        for _,slot in ipairs(group.slots) do recorded = slot.st.ammo end
    end
    assert(recorded == 3)
    storage.locked_platforms[p.index] = nil
    p.destroy()
    return {overflow=true,readRefused=true,recoveryRounds=recorded}
end
