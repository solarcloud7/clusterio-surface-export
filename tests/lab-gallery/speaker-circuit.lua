-- Gallery supplies incoming/resident platform indices and an optional stimulus.
-- Only setup may create an entity, wire or speaker behavior. Subsequent writes
-- go exclusively to the independent driver, including after a real reload.
local red = defines.wire_connector_id.circuit_red
local function signal(letter)
    return {type="virtual", name="signal-"..letter}
end
local function sample(index, volume, other)
    if not index then return end
    local p = assert(game.forces.player.platforms[index])
    local surface = p.surface
    local found = surface.find_entities_filtered{name="programmable-speaker"}
    assert(#found == 1)
    local speaker = found[1]
    local position = {speaker.position.x + 2, speaker.position.y}
    local driver = surface.find_entity("constant-combinator", position)
    if setup then
        assert(not driver)
        driver = assert(surface.create_entity{name="constant-combinator", position=position, force=p.force})
        local control = speaker.get_or_create_control_behavior()
        control.circuit_condition = {first_signal=signal("T"), comparator=">", constant=0}
        control.circuit_parameters = {instrument_id=0, note_id=1, signal_value_is_pitch=false, stop_playing_sounds=true}
        assert(speaker.get_wire_connector(red,true).connect_to(driver.get_wire_connector(red,true)))
        driver.get_or_create_control_behavior()
    end
    assert(driver, "missing speaker driver")
    local source = assert(driver.get_control_behavior())
    local section = source.get_section(1)
    if setup and not section then section = source.add_section() end
    if level or baseline then
        local function set(slot, letter, count)
            if count == 0 then section.clear_slot(slot)
            else section.set_slot(slot, {value={type="virtual",name="signal-"..letter,quality="normal",comparator="="}, min=count}) end
        end
        set(1,volume,level or (volume=="C" and 37 or 63))
        set(2,"T",trigger)
        if setup then set(3,other,97) end
        return {driver=driver.unit_number}
    end
    local cb = assert(speaker.get_control_behavior(), "missing speaker behavior")
    local wire = assert(speaker.get_wire_connector(red,false))
    local network = assert(speaker.get_circuit_network(red))
    local params = speaker.parameters
    local status
    for name,id in pairs(defines.entity_status) do
        if speaker.status == id then status = name end
    end
    local lineage = storage.surface_export_lineages[index]
    return {
        index=index, surface=surface.index, hub=p.hub.unit_number, lineage=lineage.lineage, generation=lineage.generation,
        speaker=speaker.unit_number, driver=driver.unit_number, network=network.network_id,
        connected=wire.is_connected_to(driver.get_wire_connector(red,false)), wires=#wire.connections,
        active=speaker.active, energy=speaker.energy, status=status,
        parameters=params, alert=speaker.alert_parameters, circuit=cb.circuit_parameters, condition=cb.circuit_condition,
        selected=speaker.get_signal(params.volume_signal_id,red), input=network.get_signal(signal(volume)),
        other=speaker.get_signal(signal(other),red), trigger=speaker.get_signal(signal("T"),red), signals=network.signals
    }
end
return {tick=game.tick, incoming=sample(incoming,"C","F"), resident=sample(resident,"F","C")}
