local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/core/entity-flags"] = function() return dofile(root .. "core/entity-flags.lua") end
package.preload["modules/surface_export/utils/machine-text"] = function() return dofile(root .. "utils/machine-text.lua") end
package.preload["modules/surface_export/utils/util"] = function() return { QUALITY_NORMAL = "normal" } end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return { has_state = function() return false end } end
package.preload["modules/surface_export/import_phases/connection_restoration"] = function()
  return dofile(root .. "import_phases/connection_restoration.lua")
end
package.preload["modules/surface_export/core/deserializer-items"] = function()
  return dofile(root .. "core/deserializer-items.lua")
end
package.preload["modules/surface_export/core/deserializer-behaviors"] = function()
  return dofile(root .. "core/deserializer-behaviors.lua")
end

defines = {
  inventory = { chest = 1 },
  wire_connector_id = { pole_copper = 1 },
  wire_origin = { player = 11, script = 22 },
}
local logs = {}
function log(message) logs[#logs + 1] = message end
local Deserializer = dofile(root .. "core/deserializer.lua")
local passed = 0
local function test(name, run)
  logs = {}
  local ok, err = xpcall(run, debug.traceback)
  if not ok then error(name .. ": " .. tostring(err)) end
  passed = passed + 1
  print("PASS " .. name)
end
local function logged(text)
  for _, message in ipairs(logs) do if message:find(text, 1, true) then return true end end
  return false
end
local function entity(kind, id)
  return { valid = true, type = kind, name = kind, unit_number = id, position = { x = id or 0, y = 0 } }
end

test("a machine keeps its builder, and one whose builder is not here writes no line of its own", function()
  local player = { name = "present" }
  game = { get_player = function(name) return name == "present" and player or nil end }
  local wall = entity("wall", 1)
  Deserializer.restore_entity_state(wall, { last_user = "present" })
  assert(wall.last_user == player)
  wall = entity("wall", 2)
  Deserializer.restore_entity_state(wall, { last_user = "gone" })
  assert(wall.last_user == nil and #logs == 0, table.concat(logs, "\n"))
end)

test("inventory lookup failure is logged and later fields still restore", function()
  local chest = entity("container", 1)
  chest.get_inventory = function() error("lookup refused") end
  chest.set_fluid_filter = function(index, value) chest.seen_index = index chest.seen_filter = value return true end
  Deserializer.restore_entity_state(chest, { specific_data = { bar = 7, fluid_filter = "water" } })
  assert(chest.seen_index == 1 and chest.seen_filter == "water")
end)

test("inventory bar write failure is isolated", function()
  local chest = entity("container", 1)
  chest.get_inventory = function(index)
    assert(index == defines.inventory.chest)
    return { valid = true, set_bar = function() error("bar refused") end }
  end
  Deserializer.restore_entity_state(chest, { specific_data = { bar = 7 } })
  assert(logged("bar refused"))
end)

test("inventory bar restores its exact value and ignores absent inventories", function()
  local chest = entity("container", 1)
  local written
  chest.get_inventory = function() return { valid = true, set_bar = function(value) written = value end } end
  Deserializer.restore_entity_state(chest, { specific_data = { bar = 7 } })
  assert(written == 7)
  chest.get_inventory = function() return nil end
  Deserializer.restore_entity_state(chest, { specific_data = { bar = 9 } })
  assert(written == 7)
end)

test("an inventory is filled before its limit is set, and a refused limit is logged", function()
  local chest, order = entity("container", 1), {}
  local slot = setmetatable({}, { __index = function(_, key)
    if key == "valid_for_read" then return #order > 0 end
    if key == "set_stack" then return function(spec) order[#order + 1] = spec.name end end
    return key == "count" and 5 or nil
  end })
  local bag = setmetatable({ slot }, { __index = { clear = function() end, set_bar = function(value) order[#order + 1] = value end } })
  chest.get_inventory = function() return bag end
  local saved = { specific_data = { inventories = { { type = "chest", bar = 1, items = { { name = "iron-plate", count = 5, slot = 1 } } } } } }
  Deserializer.restore_inventories(chest, saved)
  assert(#order == 2 and order[1] == "iron-plate" and order[2] == 1, "a script insert obeys the limit, so it has to come last")
  getmetatable(bag).__index.set_bar = function() error("limit refused") end
  Deserializer.restore_inventories(chest, saved)
  assert(logged("limit refused"))
end)

test("a burner arrives with its own fuel, and without the wood a new one starts with", function()
  local machine = entity("boiler", 1)
  local function restore(burner)
    machine.burner = { currently_burning = { name = "wood" }, remaining_burning_fuel = 500000 }
    prototypes = { item = { coal = {} } }
    Deserializer.restore_entity_state(machine, { specific_data = { burner = burner } })
    return machine.burner
  end
  local arrived = restore({ remaining_burning_fuel = 0 })
  assert(arrived.currently_burning == nil and arrived.remaining_burning_fuel == 0)
  arrived = restore({ currently_burning = { name = "coal", quality = "rare" }, remaining_burning_fuel = 1234.5 })
  assert(arrived.currently_burning.name == "coal" and arrived.currently_burning.quality == "rare")
  assert(arrived.remaining_burning_fuel == 1234.5)
  assert(#logs == 0, logs[1])
end)

test("one rejected display property does not prevent later false values restoring", function()
  local panel = setmetatable(entity("display-panel", 1), {
    __newindex = function(self, key, value)
      if key == "display_panel_text" then error("text refused") end
      rawset(self, key, value)
    end,
  })
  Deserializer.restore_entity_state(panel, { specific_data = {
    display_panel_text = "test", display_panel_always_show = false, display_panel_show_in_chart = true,
  } })
  assert(logged("text refused"))
  assert(panel.display_panel_always_show == false)
  assert(panel.display_panel_show_in_chart == true)
end)

test("circuit replay uses both connector IDs and continues after a failed connection", function()
  local source, target = entity("constant-combinator", 1), entity("arithmetic-combinator", 2)
  local calls = 0
  local target_connector = {}
  target.get_wire_connector = function(id, create) assert(id == 9 and create); return target_connector end
  source.get_wire_connector = function(id, create)
    assert(id == 4 and create)
    return { connect_to = function(other, check_reach)
      assert(other == target_connector and check_reach == false)
      calls = calls + 1
      if calls == 1 then error("wire refused") end
      return true
    end }
  end
  local wire = { source_circuit_id = 4, target_circuit_id = 9, target_entity_id = 2 }
  assert(Deserializer.restore_circuit_connections(source, { circuit_connections = { wire, wire } }, { [2] = target }) == 1)
  assert(logged("wire from constant-combinator at (1.0, 0.0) to arithmetic-combinator at (2.0, 0.0): ") and logged("wire refused"))
end)

test("a lost held item, heat or charge names its machine and where it is", function()
  local GameUtils = assert(loadfile(root .. "utils/game-utils.lua", "t",
    setmetatable({ require = function() return {} end }, { __index = _G })))()
  local place = function() return nil, "no room in the hand" end
  local States = assert(loadfile(root .. "import_phases/active_state_restoration.lua", "t", setmetatable({ require = function(name)
    if name:find("machine-text", 1, true) then return require(name) end
    return name:find("core/deserializer", 1, true) and { place_stack = place } or GameUtils
  end }, { __index = _G })))()
  local arm = entity("inserter", 3)
  arm.held_stack = { valid_for_read = false }
  arm.get_control_behavior = function() end
  States.restore_held_items_only({ { entity_id = 3, specific_data = { held_item = { name = "coal", count = 2 } } } }, { [3] = arm })
  assert(logged("held item 'coal' x2 of inserter at (3.0, 0.0): no room in the hand"))
  local boiler, cold = entity("boiler", 4), entity("boiler", 5)
  boiler.burner = setmetatable({}, { __newindex = function() error("heat refused") end })
  cold.burner = setmetatable({}, { __newindex = function() end, __index = function() return 1 end })
  local complete, first = GameUtils.write_burner_heat({ { entity = boiler, heat = 9 }, { entity = cold, heat = 9 } })
  assert(not complete and first == "boiler at (4.0, 0.0)" and logged("heat write failed for boiler at (4.0, 0.0): "))
  complete, first = GameUtils.write_burner_heat({ { entity = { valid = false }, heat = 9 }, { entity = cold, heat = 9 } })
  assert(not complete and first == "boiler at (5.0, 0.0)", "a machine that cut its heat was reported as complete")
  assert(GameUtils.write_burner_heat({ { entity = cold, heat = 1 } }))
end)

test("position fallback resolves an unnumbered target and missing targets are skipped", function()
  local source, target = entity("constant-combinator", 1), entity("constant-combinator", 2)
  target.position = { x = -2.5, y = 7.25 }
  local connector = {}
  target.get_wire_connector = function() return connector end
  source.get_wire_connector = function() return { connect_to = function(other) assert(other == connector); return true end } end
  local data = { circuit_connections = {
    { target_entity_id = "pos_-2.5_7.25" }, { target_entity_id = "missing" },
  } }
  assert(Deserializer.restore_circuit_connections(source, data, { target }) == 1)
  assert(logged("wire from constant-combinator at (1.0, 0.0): the copy has no machine missing"))
end)

local function pole(id, ghost)
  local pole_entity = entity(ghost and "entity-ghost" or "electric-pole", id)
  pole_entity.ghost_type = ghost and "electric-pole" or nil
  local connector = { owner = pole_entity, is_ghost = ghost or false, real_connections = {}, connections = {} }
  pole_entity.get_wire_connector = function() return connector end
  return pole_entity, connector
end

for _, ghost in ipairs({ false, true }) do
  test((ghost and "ghost" or "real") .. " copper prune preserves payload and outside peers and removes both origins", function()
    local source, connector = pole(1, ghost)
    local wanted, wanted_connector = pole(2, ghost)
    local extra, extra_connector = pole(3, ghost)
    local outside, outside_connector = pole(4, ghost)
    local wires = { { target = wanted_connector }, { target = extra_connector }, { target = outside_connector } }
    if ghost then connector.connections = wires else connector.real_connections = wires end
    local origins = {}
    connector.disconnect_from = function(target, origin)
      assert(target == extra_connector)
      origins[origin] = (origins[origin] or 0) + 1
      return true
    end
    local data = { entity_id = 1, circuit_connections = {
      { source_circuit_id = 1, target_circuit_id = 1, target_entity_id = 2 },
    } }
    assert(Deserializer.prune_pole_copper({ data }, { source, wanted, extra }) == 2)
    assert(origins[11] == 1 and origins[22] == 1)
    assert(outside.valid)
  end)
end

test("constant combinator logistic filter metadata survives capture and restoration", function()
  package.preload["modules/surface_export/utils/game-utils"] = function()return {} end
  package.preload["modules/surface_export/export_scanners/control-behavior-attributes"] = function()
    return dofile(root .. "export_scanners/control-behavior-attributes.lua")
  end
  local Scanner = dofile(root .. "export_scanners/connection-scanner.lua")
  for _, location in ipairs({"vulcanus", {name="vulcanus"}}) do
    local input = {value={name="turbo-transport-belt",quality="normal",comparator="="},
      min=250,max=500,import_from=location,minimum_delivery_count=20,request_from="planet"}
    local source = entity("constant-combinator", 1)
    source.get_control_behavior = function() return {sections={{is_manual=true,group="",active=false,multiplier=3,filters_count=1,get_slot=function()return input end}}} end
    local captured = Scanner.extract_control_behavior(source)
    local filter = captured.constant_sections[1].filters[1]
    assert(filter.import_from=="vulcanus" and filter.minimum_delivery_count==20 and filter.request_from=="planet")
    local written, written_section, unknown_planet
    local destination = entity("constant-combinator",2)
    destination.get_or_create_control_behavior = function()
      return {sections={},add_section=function()
        written_section={set_slot=function(index,value)
          assert(index==1 and not (unknown_planet and value.import_from))
          written=value
        end}
        return written_section
      end}
    end
    Deserializer.restore_control_behavior(destination,{control_behavior=captured})
    assert(written.import_from=="vulcanus" and written.minimum_delivery_count==20 and written.request_from=="planet")
    assert(written.min==250 and written.max==500 and written.value.name=="turbo-transport-belt")
    assert(written_section.active==false and written_section.multiplier==3)
    unknown_planet=true
    Deserializer.restore_control_behavior(destination,{control_behavior=captured})
    assert(written.import_from==nil and written.min==250,"a planet missing here lost the whole signal")
  end
end)

test("hand-set requests keep every setting, and any loss refuses the transfer", function()
  local Scanner = dofile(root .. "export_scanners/connection-scanner.lua")
  local Requests = dofile(root .. "validators/logistic-requests.lua")
  -- The engine returns an empty slot with no members and a location as an object.
  local function hub(groups, sections)
    local point = setmetatable({logistic_member_index = 0, sections = sections or {}},
      {__index = function(self, key) return key == "sections_count" and #self.sections or nil end})
    function point.add_section(group)
      local section = {is_manual = true, group = group or "", multiplier = 1, active = true, filters_count = 0, slots = groups[group] or {}}
      function section.get_slot(i) return section.slots[i] or {} end
      function section.set_slot(i, filter)
        local copy = {}
        for key, value in pairs(filter) do copy[key] = value end
        if copy.import_from then copy.import_from = {name = copy.import_from} end
        section.slots[i] = copy
        section.filters_count = math.max(section.filters_count, i)
      end
      for i in pairs(section.slots) do section.filters_count = math.max(section.filters_count, i) end
      if group then groups[group] = section.slots end
      point.sections[#point.sections + 1] = section
      return section
    end
    function point.remove_section(i) table.remove(point.sections, i) return true end
    local made = entity("space-platform-hub", 1)
    made.force = {name = "player", get_logistic_group = function(name)
      assert(type(name) == "string" and name ~= "")
      return groups[name] and {filters = groups[name]}
    end}
    made.get_logistic_point = function(index) if index then return point end return {point} end
    return made, point
  end
  local function item(name, quality) return {type = "item", name = name, quality = quality or "normal", comparator = "="} end
  local source, original = hub({})
  original.add_section()
  local wanted = original.add_section()
  wanted.set_slot(1, {value = item("iron-plate"), min = 100, max = 200, import_from = "nauvis", request_from = "all", minimum_delivery_count = 50})
  wanted.set_slot(3, {value = item("copper-plate", "rare"), min = 5})
  wanted.multiplier, wanted.active = 2.5, false
  original.add_section("shared").set_slot(2, {value = item("stone"), min = 7, request_from = "all"})
  -- The section the game builds has its own order and is checked elsewhere.
  table.insert(original.sections, 1, {is_manual = false, filters_count = 1, get_slot = function() error("not a hand-set request") end})
  local record = {entity_id = 1, name = source.name, position = source.position, logistic_sections = Scanner.extract_logistic_sections(source)}
  local reading = assert(Requests.read(source, record))
  local lists
  local function arrive(groups)
    local copy, point = hub(groups or {}, {})
    point.add_section()
    local found = {}
    Deserializer.restore_logistic_sections(copy, record, found)
    lists = found.player
    return copy, point
  end
  local copy, point = arrive()
  local detail = Requests.check(copy, record, reading, lists.joined)
  assert(not detail, detail)
  assert(lists.created.shared and not next(lists.joined), "a new list was not recorded as brought by the ship")
  local slot = point.sections[2].get_slot(1)
  assert(slot.request_from == "all" and slot.minimum_delivery_count == 50 and slot.import_from.name == "nauvis")
  local function refuses(text, unknown, alter)
    local damaged, live = arrive()
    alter(live, damaged)
    local reason, missing = Requests.check(damaged, record, reading, lists.joined)
    assert(reason and reason:find(text, 1, true) and missing == unknown, text .. ": " .. tostring(reason))
  end
  local words = {request_from = "source", minimum_delivery_count = "minimum delivery", min = "minimum", max = "maximum"}
  for field, value in pairs({request_from = "planet", minimum_delivery_count = 49, min = 99, max = 201}) do
    refuses("differs in its section 2 slot 1 " .. words[field] .. ": original ", false, function(p) p.sections[2].slots[1][field] = value end)
    if field ~= "min" then refuses("slot 1 " .. words[field], false, function(p) p.sections[2].slots[1][field] = nil end) end
  end
  refuses("slot 1 planet: original nauvis, copy none", false, function(p) p.sections[2].slots[1].import_from = nil end)
  refuses("slot 3 quality: original rare, copy normal", false, function(p) p.sections[2].slots[3].value = item("copper-plate") end)
  refuses("slot 3 item: original copper-plate, copy iron-ore", false, function(p) p.sections[2].slots[3].value = item("iron-ore", "rare") end)
  refuses("section 2 next used slot: original 3, copy 2", false, function(p) local s = p.sections[2] s.slots[2], s.slots[3] = s.slots[3], nil end)
  refuses("section 2 number of used slots: original 2, copy 1", false, function(p) p.sections[2].slots[3] = nil end)
  refuses("multiplier", false, function(p) p.sections[2].multiplier = 1 end)
  refuses("section 2 on switch: original no, copy yes", false, function(p) p.sections[2].active = true end)
  refuses("section 3 list name: original shared, copy other", false, function(p) p.sections[3].group = "other" end)
  refuses("section 3 slot 2 minimum: original 7, copy 8", false, function(p) p.sections[3].slots[2].min = 8 end)
  refuses("section 3 number of used slots", false, function(p) p.sections[3].slots[2] = nil end)
  refuses("number of sections: original 3, copy 2", false, function(p) table.remove(p.sections) end)
  refuses("could not be read", true, function(p) p.sections[2].slots[1] = {min = 100} end)
  assert(logged("incomplete slot"))
  refuses("could not be read", true, function(p) p.sections[2].get_slot = function() error("lost read") end end)
  assert(logged("lost read"))
  refuses("space-platform-hub at (1.0, 0.0) is missing from the copy", true, function(_, entity) entity.valid = false end)
  detail, slot = Requests.check(copy, record, nil)
  assert(detail and slot == true, "missing source reading accepted")
  -- The ship joins a list the destination already has and leaves it as it was.
  local shared = {}
  hub(shared).get_logistic_point(0).add_section("shared").set_slot(1, {value = item("wood"), min = 8})
  copy, point = arrive(shared)
  detail = Requests.check(copy, record, reading, lists.joined)
  assert(not detail, detail)
  assert(lists.joined.shared and not next(lists.created), "a refusal would delete the destination's list")
  assert(#shared.shared == 1 and shared.shared[1].min == 8 and shared.shared[1].value.name == "wood", "the destination's list was changed")
  assert(point.sections[3].get_slot(1).min == 8)
  detail = Requests.check(copy, record, reading)
  assert(detail and detail:find("section 3", 1, true), "a different list passed without proof that the destination had it")
  point.sections[3].multiplier = 9
  detail = Requests.check(copy, record, reading, lists.joined)
  assert(detail and detail:find("differs in its section 3 multiplier", 1, true), "the ship's own multiplier was not checked")
  -- Without an answer about the name the section is left out, and the check refuses.
  copy, point = hub({}, {})
  copy.force.get_logistic_group = function() error("lost lookup") end
  Deserializer.restore_logistic_sections(copy, record, {})
  detail = Requests.check(copy, record, reading, {})
  assert(#point.sections == 2 and detail:find("differs in its number of sections: original 3, copy 2", 1, true), tostring(detail))
  source.get_logistic_point = function() error("lost point") end
  reading, detail = Requests.read(source, record)
  assert(not reading and detail:find("could not be read", 1, true) and logged("lost point"), "failed source read accepted as no requests")
end)

test("constant combinators share a new list, join an existing one and never write it", function()
  local Scanner = dofile(root .. "export_scanners/connection-scanner.lua")
  local Requests = dofile(root .. "validators/logistic-requests.lua")
  local function signal(name, amount) return {value = {type = "item", name = name, quality = "normal", comparator = "="}, min = amount} end
  local function combinator(groups, id, owner)
    local control = {sections = {}, writes = 0}
    function control.add_section(name)
      name = name or ""
      local slots = name ~= "" and groups[name] or {}
      if name ~= "" then groups[name] = slots end
      local section = setmetatable({is_manual = true, group = name, multiplier = 1, active = true},
        {__index = function(_, key) return key == "filters_count" and #slots or nil end})
      function section.get_slot(i) return slots[i] or {} end
      function section.set_slot(i, filter) control.writes = control.writes + 1 slots[i] = signal(filter.value.name, filter.min) end
      control.sections[#control.sections + 1] = section
      return section
    end
    function control.remove_section(i) table.remove(control.sections, i) end
    local made = entity("constant-combinator", id)
    made.force = {name = owner or "player", get_logistic_group = function(name) return groups[name] and {} end}
    made.get_logistic_point = function() error("a combinator has no logistic point") end
    made.get_control_behavior = function() return control end
    made.get_or_create_control_behavior = made.get_control_behavior
    return made, control
  end
  local home, ships = {}, {}
  for id = 1, 2 do
    local made, control = combinator(home, id)
    control.add_section().set_slot(1, signal("iron-plate", id))
    control.add_section("fuel").multiplier = id
    if id == 1 then control.sections[2].set_slot(1, signal("coal", 100)) end
    ships[id] = made
  end
  local records = {}
  for id, made in ipairs(ships) do
    records[id] = {entity_id = id, name = made.name, position = made.position, control_behavior = Scanner.extract_control_behavior(made)}
  end
  local function arrive(groups)
    local found, copies = {}, {}
    for id, record in ipairs(records) do
      local copy, control = combinator(groups, id)
      control.add_section()
      Deserializer.restore_control_behavior(copy, record, found)
      local detail = Requests.check(copy, record, assert(Requests.read(ships[id], record)), found.player.joined)
      assert(not detail, detail)
      copies[id] = {entity = copy, control = control}
    end
    return found.player, copies
  end
  local away = {}
  local lists, copies = arrive(away)
  assert(lists.created.fuel and not next(lists.joined) and away.fuel[1].min == 100)
  assert(copies[1].control.writes == 2 and copies[2].control.writes == 1, "the second combinator wrote the list again")
  copies[1].control.sections[1].set_slot(1, signal("iron-plate", 5))
  local detail = Requests.check(copies[1].entity, records[1], assert(Requests.read(ships[1], records[1])), lists.joined)
  assert(detail and detail:find("constant-combinator at (1.0, 0.0) differs in its section 1 slot 1 minimum: original 1, copy 5", 1, true), tostring(detail))
  away = {fuel = {signal("coal", 200)}}
  lists, copies = arrive(away)
  assert(lists.joined.fuel and not next(lists.created) and away.fuel[1].min == 200, "the destination's list was overwritten")
  assert(copies[1].control.writes == 1 and copies[2].control.sections[2].multiplier == 2)
  -- Saved sections next to old ones would count twice.
  local stuck, kept = combinator({}, 1)
  kept.add_section()
  kept.remove_section = function() return false end
  Deserializer.restore_control_behavior(stuck, records[1], {})
  assert(#kept.sections == 1 and logged("sections of constant-combinator could not be cleared"))
  -- Each force has lists of its own. A name one force has can be new to another.
  local found, blue = {}, {}
  for id, owner in ipairs({"player", "blue"}) do
    local copy = combinator(id == 1 and away or blue, id, owner)
    Deserializer.restore_control_behavior(copy, records[1], found)
  end
  assert(found.player.joined.fuel and found.blue.created.fuel and away.fuel[1].min == 200 and blue.fuel[1].min == 100,
    "one force's list decided for another force")
  -- A player can remove every section. A new combinator starts with one.
  local bare = combinator({}, 3)
  local saved = {entity_id = 3, name = bare.name, control_behavior = Scanner.extract_control_behavior(bare)}
  local copy, control = combinator({}, 3)
  control.add_section()
  Deserializer.restore_control_behavior(copy, saved, {})
  assert(#control.sections == 0 and not Requests.check(copy, saved, assert(Requests.read(bare, saved)), {}))
end)

print(string.format("Lua restore behavior: %d/%d passed", passed, passed))
