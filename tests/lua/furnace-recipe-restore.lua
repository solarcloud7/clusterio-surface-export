local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/utils/util"] = function() return { QUALITY_NORMAL = "normal" } end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return {} end
package.preload["modules/surface_export/import_phases/connection_restoration"] = function()
  return dofile(root .. "import_phases/connection_restoration.lua")
end

defines = {
  inventory = { chest = 1 },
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

print(string.format("%d furnace recipe restore tests passed", passed))
