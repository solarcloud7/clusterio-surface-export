-- Runs in the isolated full client on an unmodified copy of a Gallery save.
-- Change only the two input slots. Never play a note through the script API.
local run = require("run")
local red = defines.wire_connector_id.circuit_red
local function signal(letter)
    return {type="virtual", name="signal-"..letter}
end

local function drive(section, slot, letter, value)
    if value == 0 then section.clear_slot(slot)
    else
        section.set_slot(slot, {value={type="virtual", name="signal-"..letter, quality="normal", comparator="="}, min=value})
    end
end

local function mark(label, player, speaker, driver)
    local params = speaker.parameters
    local cb = assert(speaker.get_control_behavior())
    helpers.write_file("steps.jsonl", helpers.table_to_json{
        label=label, tick=game.tick, unit=speaker.unit_number, driver=driver.unit_number,
        listener=player.surface.index, surface=speaker.surface.index, position=player.position,
        parameters=params, circuit=cb.circuit_parameters, condition=cb.circuit_condition,
        selected=speaker.get_signal(params.volume_signal_id,red), trigger=speaker.get_signal(signal("T"),red),
        energy=speaker.energy, version=script.active_mods.base
    }.."\n",true)
end

local levels = {90,20,0,20,90}
script.on_event(defines.events.on_tick, function()
    local player = game.connected_players[1]
    if not player or storage.done then return end
    if not storage.start then storage.start = game.tick end
    local elapsed = game.tick - storage.start
    local cycle = 120 + #levels*96
    local target = run.targets[math.floor(elapsed/cycle)+1]
    if not target then
        storage.done=true
        helpers.write_file("client-result.json",helpers.table_to_json{runId=run.id,version=script.active_mods.base, tick=game.tick})
        return
    end
    local offset = elapsed % cycle
    local platform = assert(game.forces.player.platforms[target.index])
    local s = platform.surface
    local speaker = assert(s.find_entity("programmable-speaker",{202.5,82.5}))
    local driver = assert(s.find_entity("constant-combinator",{204.5,82.5}))
    local section = driver.get_control_behavior().get_section(1)
    if offset == 0 then
        player.set_controller{type=defines.controllers.god}
        assert(player.teleport(speaker.position,s))
        player.zoom=1
        mark("loaded",player,speaker,driver)
        drive(section,2,"T",0)
    elseif offset >= 120 then
        local phase = (offset-120)%96
        local level = levels[math.floor((offset-120)/96)+1]
        if phase == 0 then
            drive(section,1,target.letter,level)
        elseif phase == 18 then
            mark("start",player,speaker,driver)
            drive(section,2,"T",1)
        elseif phase == 60 then
            mark("end",player,speaker,driver)
            drive(section,2,"T",0)
        end
    end
end)
