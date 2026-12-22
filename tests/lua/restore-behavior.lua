local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/core/entity-flags"] = function() return dofile(root .. "core/entity-flags.lua") end
package.preload["modules/surface_export/utils/util"] = function() return { QUALITY_NORMAL = "normal" } end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return {} end
package.preload["modules/surface_export/import_phases/connection_restoration"] = function()
  return dofile(root .. "import_phases/connection_restoration.lua")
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
    source.get_control_behavior = function() return {sections={{group="",active=false,multiplier=3,filters_count=1,get_slot=function()return input end}}} end
    local captured = Scanner.extract_control_behavior(source)
    local filter = captured.constant_sections[1].filters[1]
    assert(filter.import_from=="vulcanus" and filter.minimum_delivery_count==20 and filter.request_from=="planet")
    local written, written_section
    local destination = entity("constant-combinator",2)
    destination.get_or_create_control_behavior = function()
      return {sections={},add_section=function()
        written_section={set_slot=function(index,value)assert(index==1);written=value end}
        return written_section
      end}
    end
    Deserializer.restore_control_behavior(destination,{control_behavior=captured})
    assert(written.import_from=="vulcanus" and written.minimum_delivery_count==20 and written.request_from=="planet")
    assert(written.min==250 and written.max==500 and written.value.name=="turbo-transport-belt")
    assert(written_section.active==false and written_section.multiplier==3)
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
    made.force = {get_logistic_groups = function() local names = {} for name in pairs(groups) do names[#names + 1] = name end return names end}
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
  local record = {entity_id = 1, name = source.name, logistic_sections = Scanner.extract_logistic_sections(source)}
  local reading = assert(Requests.read(source, record))
  local function arrive(groups)
    local copy, point = hub(groups or {}, {})
    point.add_section()
    Deserializer.restore_logistic_sections(copy, record)
    return copy, point
  end
  local copy, point = arrive()
  local detail = Requests.check(copy, record, reading)
  assert(not detail, detail)
  local slot = point.sections[2].get_slot(1)
  assert(slot.request_from == "all" and slot.minimum_delivery_count == 50 and slot.import_from.name == "nauvis")
  local function refuses(text, unknown, alter)
    local damaged, live = arrive()
    alter(live, damaged)
    local reason, missing = Requests.check(damaged, record, reading)
    assert(reason and reason:find(text, 1, true) and missing == unknown, text .. ": " .. tostring(reason))
  end
  for field, value in pairs({request_from = "planet", minimum_delivery_count = 49, min = 99, max = 201}) do
    refuses("slot 1 " .. field, false, function(p) p.sections[2].slots[1][field] = value end)
    if field ~= "min" then refuses("slot 1 " .. field, false, function(p) p.sections[2].slots[1][field] = nil end) end
  end
  refuses("slot 1 import_from", false, function(p) p.sections[2].slots[1].import_from = nil end)
  refuses("slot 3 quality", false, function(p) p.sections[2].slots[3].value = item("copper-plate") end)
  refuses("slot 3 name", false, function(p) p.sections[2].slots[3].value = item("iron-ore", "rare") end)
  refuses("slot index", false, function(p) local s = p.sections[2] s.slots[2], s.slots[3] = s.slots[3], nil end)
  refuses("size", false, function(p) p.sections[2].slots[3] = nil end)
  refuses("multiplier", false, function(p) p.sections[2].multiplier = 1 end)
  refuses("active", false, function(p) p.sections[2].active = true end)
  refuses("group", false, function(p) p.sections[3].group = "other" end)
  refuses("section count", false, function(p) table.remove(p.sections) end)
  refuses("incomplete slot", true, function(p) p.sections[2].slots[1] = {min = 100} end)
  refuses("lost read", true, function(p) p.sections[2].get_slot = function() error("lost read") end end)
  refuses("no matching live entity", true, function(_, entity) entity.valid = false end)
  detail, slot = Requests.check(copy, record, nil)
  assert(detail and slot == true, "missing source reading accepted")
  -- A group that already exists keeps the destination's requests. Different ones refuse.
  local shared = {}
  hub(shared).get_logistic_point(0).add_section("shared").set_slot(2, {value = item("stone"), min = 7, request_from = "all"})
  assert(not Requests.check(arrive(shared), record, reading), "an identical shared group was refused")
  shared.shared[2].min = 8
  detail = Requests.check(arrive(shared), record, reading)
  assert(detail and detail:find("slot 2 min", 1, true), tostring(detail))
  assert(shared.shared[2].min == 8, "the destination's group was changed")
  source.get_logistic_point = function() error("lost point") end
  reading, detail = Requests.read(source, record)
  assert(not reading and detail:find("lost point", 1, true), "failed source read accepted as no requests")
end)

print(string.format("Lua restore behavior: %d/%d passed", passed, passed))
