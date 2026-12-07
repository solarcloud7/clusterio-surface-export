local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/utils/util"] = function()
  return { QUALITY_NORMAL = "normal", make_quality_key = function(name, quality) return name .. "@" .. quality end }
end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return {} end
package.preload["modules/surface_export/import_phases/connection_restoration"] = function()
  return dofile(root .. "import_phases/connection_restoration.lua")
end

defines = {
  inventory = { chest = 1, crafter_input = "crafter_input", crafter_output = "crafter_output",
    assembling_machine_dump = "assembling_machine_dump" },
  direction = { north = 0 },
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
local function errors()
  local found = {}
  for _, message in ipairs(logs) do
    if message:find("[Deserializer Error]", 1, true) then found[#found + 1] = message end
  end
  return found
end

local function machine(kind)
  local calls = { set_recipe = 0, writes = {} }
  local fields = { valid = true, type = kind, name = kind == "furnace" and "electric-furnace" or kind,
    position = { x = 0.5, y = 0.5 }, direction = 0, crafting_progress = 0 }
  fields.set_recipe = function(recipe)
    calls.set_recipe = calls.set_recipe + 1
    if kind == "furnace" then error("Entity is not assembling-machine.") end
    fields.recipe = recipe
  end
  fields.get_recipe = function()
    if fields.recipe then return { name = fields.recipe }, { name = "normal" } end
    return nil
  end
  local entity = setmetatable({}, {
    __index = fields,
    __newindex = function(_, key, value) calls.writes[key] = value; fields[key] = value end,
  })
  return entity, calls
end

local function surface_for(entity)
  return { create_entity = function() return entity end }
end

local function record(kind)
  return { name = kind == "furnace" and "electric-furnace" or kind, type = kind, position = { x = 0.5, y = 0.5 },
    direction = 0, specific_data = { recipe = "iron-plate", crafting_progress = 0.75 } }
end

test("creating a furnace does not ask the engine to set its recipe", function()
  local furnace, calls = machine("furnace")
  assert(Deserializer.create_entity(surface_for(furnace), record("furnace")) == furnace)
  assert(calls.set_recipe == 0, "set_recipe was called on a furnace")
  assert(#errors() == 0, table.concat(errors(), "\n"))
end)

test("restoring a furnace's state neither sets its recipe nor writes a crafting progress the engine discards", function()
  local furnace, calls = machine("furnace")
  Deserializer.restore_entity_state(furnace, record("furnace"))
  assert(calls.set_recipe == 0, "set_recipe was called on a furnace")
  assert(calls.writes.crafting_progress == nil, "crafting_progress was written to a furnace with no recipe")
  assert(#errors() == 0, table.concat(errors(), "\n"))
end)

test("an assembling machine still gets its recipe and crafting progress", function()
  local assembler, calls = machine("assembling-machine")
  local data = record("assembling-machine")
  Deserializer.create_entity(surface_for(assembler), data)
  assert(calls.set_recipe == 1)
  Deserializer.restore_entity_state(assembler, data)
  assert(calls.set_recipe == 1, "the recipe already set was set again")
  assert(calls.writes.crafting_progress == 0.75)
  assert(#errors() == 0, table.concat(errors(), "\n"))
end)

test("a rocket silo still gets its recipe and crafting progress", function()
  local silo, calls = machine("rocket-silo")
  local data = record("rocket-silo")
  data.specific_data.recipe = "rocket-part"
  Deserializer.restore_entity_state(silo, data)
  assert(calls.set_recipe == 1 and calls.writes.crafting_progress == 0.75)
end)

-- Dump slots: the game refuses script writes to them, so their contents go back into the recipe's slots.
local function item(name) return { name = name } end
local crushing = {
  ["oxide-asteroid-crushing"] = { categories = { "crushing" },
    products = { item("ice"), item("oxide-asteroid-chunk") }, ingredients = { item("oxide-asteroid-chunk") } },
  ["advanced-oxide-asteroid-crushing"] = { categories = { "crushing" },
    products = { item("ice"), item("calcite"), item("oxide-asteroid-chunk") }, ingredients = { item("oxide-asteroid-chunk") } },
  ["ice-recycling"] = { categories = { "recycling" }, products = { item("ice") }, ingredients = { item("ice") } },
}
prototypes = { get_recipe_filtered = function(filters)
  local side = filters[1].filter == "has-product-item" and "products" or "ingredients"
  local wanted, found = filters[1].elem_filters[1].name, {}
  for name, recipe in pairs(crushing) do
    for _, entry in ipairs(recipe[side]) do if entry.name == wanted then found[name] = recipe end end
  end
  return found
end }
local function crusher(recipe)
  local e = { valid = true, type = "assembling-machine", name = "crusher", position = { x = -22.5, y = 165 },
    recipe = recipe, held = { crafter_input = {}, crafter_output = {} },
    prototype = { crafting_categories = { crushing = true } },
    force = { recipes = setmetatable({}, { __index = function() return { enabled = true } end }) } }
  e.set_recipe = function(name) e.recipe = name end
  e.get_recipe = function() if e.recipe then return { name = e.recipe } end end
  e.get_inventory = function(inv_name)
    if not e.held[inv_name] then return { insert = function() return 0 end } end
    return {
      insert = function(stack)
        local side = inv_name == "crafter_output" and "products" or "ingredients"
        local takes = false
        for _, entry in ipairs(e.recipe and crushing[e.recipe][side] or {}) do
          if entry.name == stack.name then takes = true end
        end
        if not takes then return 0 end
        local have = e.held[inv_name][stack.name] or 0
        local added = math.min(stack.count, 50 - have)
        e.held[inv_name][stack.name] = have + added
        return added
      end,
      find_item_stack = function() return nil end,
    }
  end
  return e
end
local function dump_record(items, circuit)
  return { specific_data = { inventories = { { type = "assembling_machine_dump", items = items } } },
    control_behavior = circuit and { circuit_set_recipe = true } or nil }
end
local function losses() return { total = 0, items = {}, entities = {} } end
local function logged(text)
  for _, message in ipairs(logs) do if message:find(text, 1, true) then return true end end
  return false
end

test("a circuit-controlled machine without a recipe gets one that holds its dump leftovers", function()
  local e, lost = crusher(nil), losses()
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 },
    { name = "oxide-asteroid-chunk", count = 3, quality = "normal", slot = 2 } }, true), lost)
  assert(e.recipe == "oxide-asteroid-crushing", "expected the simplest craftable recipe, got " .. tostring(e.recipe))
  assert(e.held.crafter_output.ice == 28 and e.held.crafter_output["oxide-asteroid-chunk"] == 3)
  assert(lost.total == 0)
  assert(logged("crusher at (-22.5, 165): 28 ice from its dump slots put in its recipe slots (recipe oxide-asteroid-crushing set"))
end)

test("a machine with a recipe takes its dump leftovers into its recipe slots; what does not fit is recorded as surplus", function()
  local e, lost = crusher("oxide-asteroid-crushing"), losses()
  e.held.crafter_output.ice = 40
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 },
    { name = "calcite", count = 2, quality = "normal", slot = 2 } }, true), lost)
  assert(e.recipe == "oxide-asteroid-crushing" and e.held.crafter_output.ice == 50)
  assert(lost.total == 20 and lost.items["ice@normal"] == 18 and lost.items["calcite@normal"] == 2)
  assert(lost.dump_items["ice@normal"] == 18 and lost.dump_items["calcite@normal"] == 2)
  assert(lost.entities[1].item == "ice" and lost.entities[1].actual == 10 and lost.entities[1].expected == 28)
  assert(lost.entities[1].slot == "assembling_machine_dump")
  assert(logged("18 of 28 ice from its dump slots fit no slot of the machine; left behind as surplus and not counted"))
end)

test("a machine without a recipe and without circuit control is not given a recipe", function()
  local e, lost = crusher(nil), losses()
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 } }, false), lost)
  assert(e.recipe == nil and lost.total == 28 and lost.dump_items["ice@normal"] == 28)
  assert(logged("28 of 28 ice from its dump slots fit no slot of the machine; left behind as surplus and not counted"))
end)

print(string.format("%d recipe and dump slot restore tests passed", passed))
