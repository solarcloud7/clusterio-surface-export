local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/core/entity-flags"] = function() return dofile(root .. "core/entity-flags.lua") end
package.preload["modules/surface_export/utils/ghost-settings"] = function() return {} end
package.preload["modules/surface_export/utils/machine-text"] = function() return dofile(root .. "utils/machine-text.lua") end
package.preload["modules/surface_export/utils/util"] = function()
  return { QUALITY_NORMAL = "normal", make_quality_key = function(name, quality) return name .. "@" .. quality end }
end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return {has_state = function() return false end} end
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

test("restoring a furnace's state does not set its recipe", function()
  local furnace, calls = machine("furnace")
  Deserializer.restore_entity_state(furnace, record("furnace"))
  assert(calls.set_recipe == 0, "set_recipe was called on a furnace")
  assert(#errors() == 0, table.concat(errors(), "\n"))
end)

test("an assembling machine still gets its recipe and crafting progress", function()
  local assembler, calls = machine("assembling-machine")
  local data = record("assembling-machine")
  Deserializer.create_entity(surface_for(assembler), data)
  Deserializer.restore_entity_state(assembler, data)
  assert(assembler.recipe == "iron-plate" and calls.writes.crafting_progress == 0.75)
end)

test("a rocket silo still gets its recipe and crafting progress", function()
  local silo, calls = machine("rocket-silo")
  local data = record("rocket-silo")
  data.specific_data.recipe = "rocket-part"
  Deserializer.restore_entity_state(silo, data)
  assert(silo.recipe == "rocket-part" and calls.writes.crafting_progress == 0.75)
end)

test("a craft that was saved as text arrives as the same number", function()
  for _, kind in ipairs({ "assembling-machine", "rocket-silo" }) do
    local copy, calls = machine(kind)
    local data = record(kind)
    data.specific_data.crafting_progress = string.format("%a", 59 / 60)
    data.specific_data.bonus_progress = string.format("%a", 0.1 + 0.2)
    copy.bonus_progress = 0
    Deserializer.restore_entity_state(copy, data)
    assert(calls.writes.crafting_progress == 59 / 60, "the progress changed on the way")
    assert(calls.writes.bonus_progress == 0.1 + 0.2, "the bonus changed on the way")
  end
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

test("a furnace input larger than one item stack reaches the cargo check intact", function()
  local slot = {}
  local input = {slot}
  function input.clear() slot.valid_for_read, slot.count = false, 0 end
  function input.insert(item)
    slot.valid_for_read, slot.quality, slot.count = true, item.quality, math.min(item.count, 164)
    return slot.count
  end
  function slot.set_stack(item) input.insert(item); slot.count = math.min(slot.count, 100) end
  local f, lost = machine("furnace"), losses()
  f.get_inventory = function() return input end
  local data = { specific_data = { inventories = { { type = "crafter_input",
    items = { { slot = 1, name = "iron-plate", count = 164, quality = "rare" } } } } } }
  Deserializer.restore_inventories(f, data, lost)
  assert(slot.count == 164 and slot.quality == "rare" and lost.total == 0)
end)

-- Measured in Factorio 2.1.25: a script write gives an output slot at most one stack. A blocked recycler can hold 250.
test("a recycler gets products above one stack back in its free slots", function()
  local function restore(kind, size)
    local output = { clear = function() end }
    for i = 1, size do
      local slot = { valid_for_read = false }
      function slot.set_stack(stack)
        slot.valid_for_read, slot.name, slot.quality, slot.count = true, stack.name, stack.quality or "normal", math.min(stack.count, 100)
      end
      output[i] = slot
    end
    local f, lost, held = machine(kind), losses(), {}
    f.get_inventory = function() return output end
    Deserializer.restore_inventories(f, { specific_data = { inventories = { { type = "crafter_output", items = {
      { slot = 1, name = "steel-plate", count = 249, quality = "rare" }, { slot = 2, name = "concrete", count = 124, quality = "normal" },
      { slot = 4, name = "pipe", count = 25, quality = "normal" } } } } } }, lost)
    for i, slot in ipairs(output) do held[i] = slot.valid_for_read and slot.name .. "/" .. slot.quality .. "=" .. slot.count or "-" end
    return table.concat(held, " "), lost
  end
  local held, lost = restore("furnace", 8)
  assert(held == "steel-plate/rare=100 concrete/normal=100 steel-plate/rare=100 pipe/normal=25 steel-plate/rare=49 concrete/normal=24 - -", held)
  assert(lost.total == 0)
  held, lost = restore("furnace", 5)
  assert(lost.total == 24 and lost.items["concrete@normal"] == 24, "what no slot took was not reported: " .. held)
  held, lost = restore("assembling-machine", 8)
  assert(lost.total == 173, "slots of other machines belong to one product: " .. held)
end)

test("a circuit-controlled machine without a recipe gets one that holds its dump leftovers", function()
  local e, lost = crusher(nil), losses()
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 },
    { name = "oxide-asteroid-chunk", count = 3, quality = "normal", slot = 2 } }, true), lost)
  assert(e.recipe == "oxide-asteroid-crushing", "expected the simplest craftable recipe, got " .. tostring(e.recipe))
  assert(e.held.crafter_output.ice == 28 and e.held.crafter_output["oxide-asteroid-chunk"] == 3)
  assert(lost.total == 0)
end)

test("a machine with a recipe takes its dump leftovers into its recipe slots; what does not fit is recorded as surplus", function()
  local e, lost = crusher("oxide-asteroid-crushing"), losses()
  e.held.crafter_output.ice = 40
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 },
    { name = "calcite", count = 2, quality = "normal", slot = 2 } }, true), lost)
  assert(e.recipe == "oxide-asteroid-crushing" and e.held.crafter_output.ice == 50)
  assert(lost.total == 20 and lost.items["ice@normal"] == 18 and lost.items["calcite@normal"] == 2)
  assert(lost.dump_items["ice@normal"] == 18 and lost.dump_items["calcite@normal"] == 2)
end)

test("a leftover with contents of its own gets a slot of its own", function()
  local e, lost, slot = crusher("oxide-asteroid-crushing"), losses(), { valid_for_read = false }
  local other = { valid_for_read = false, set_stack = function() return false end, clear = function() end }
  slot.set_stack = function(stack) slot.valid_for_read, slot.name, slot.count = true, stack.name, stack.count return true end
  slot.clear = function() slot.valid_for_read = false end
  local function restore()
    e.get_inventory = function() return { other, slot, insert = function() error("the contents would be lost") end } end
    Deserializer.restore_inventories(e, dump_record({ { name = "power-armor", count = 1, label = "Mine", slot = 1 } }, true), lost)
  end
  restore()
  assert(slot.valid_for_read and slot.name == "power-armor" and lost.total == 0)
  restore()
  assert(lost.total == 1, "a leftover without a free slot was not reported")
end)

test("a machine without a recipe and without circuit control is not given a recipe", function()
  local e, lost = crusher(nil), losses()
  Deserializer.restore_inventories(e, dump_record({ { name = "ice", count = 28, quality = "normal", slot = 1 } }, false), lost)
  assert(e.recipe == nil and lost.total == 28 and lost.dump_items["ice@normal"] == 28)
end)

package.preload["modules/surface_export/utils/game-utils"] = function() return { ACTIVATABLE_ENTITY_TYPES = {} } end
package.preload["modules/surface_export/core/deserializer"] = function() return Deserializer end
local sent = {}
package.preload["modules/clusterio/api"] = function()
  return { send_json = function(channel, message) sent[#sent + 1] = { channel = channel, message = message } end }
end
package.preload["modules/surface_export/core/arrival-warnings"] = function() return dofile(root .. "core/arrival-warnings.lua") end
package.preload["modules/surface_export/import_phases/furnace_progress"] = function()
  return dofile(root .. "import_phases/furnace_progress.lua")
end
local Active = dofile(root .. "import_phases/active_state_restoration.lua")
local scanner = require("modules/surface_export/export_scanners/inventory-scanner")
scanner.extract_all_inventories = function() return {} end
scanner.extract_fluidboxes = function() return {} end
do
  local utils = require("modules/surface_export/utils/game-utils")
  local real = assert(loadfile(root .. "utils/game-utils.lua", "t", setmetatable({ require = function() return {} end }, { __index = _G })))()
  utils.QUALITY_NORMAL, utils.ENERGY_STORAGE_TYPES = "normal", {}
  utils.CRAFT_TYPES, utils.read_craft, utils.safe_get = real.CRAFT_TYPES, real.read_craft, function(entity, key) return entity[key] end
  utils.read_temperature = real.read_temperature
end
package.preload["modules/surface_export/export_scanners/entity-handlers-world"] = function()
  return dofile(root .. "export_scanners/entity-handlers-world.lua")
end
local handlers = dofile(root .. "export_scanners/entity-handlers.lua")
storage = {}

test("an assembling machine and a rocket silo save their craft as text, and a furnace as a number", function()
  local source = { crafting_progress = 59 / 60, bonus_progress = 0, position = { x = 1, y = 2 }, get_recipe = function() end }
  for _, kind in ipairs({ "assembling-machine", "rocket-silo", "furnace" }) do
    source.type, source.name = kind, kind
    local saved = handlers.handle_entity(source, kind)
    if kind == "furnace" then
      assert(saved.crafting_progress == 59 / 60 and saved.bonus_progress == nil)
    else
      assert(type(saved.crafting_progress) == "string" and tonumber(saved.crafting_progress) == 59 / 60, kind)
      assert(tonumber(saved.bonus_progress) == 0, "an empty bonus must be saved too")
    end
  end
end)

local function furnace(quality)
  storage, game = {}, { tick = 100 }
  prototypes.recipe = { steel = { ingredients = { { type = "item", name = "iron-plate", amount = 5 } } } }
  local source = { crafting_progress = 0.75, get_recipe = function()
    return {name = "steel", ingredients = prototypes.recipe.steel.ingredients}, {name = quality or "normal"}
  end }
  local data = { entity_id = 1, specific_data = handlers.furnace(source) }
  local f = { valid = true, type = "furnace", name = "electric-furnace", position = { x = 3, y = 7 },
    active = false, crafting_progress = 0, count = 5, capacity = 100, unit_number = 31, surface = { platform = { index = 7 } } }
  local input = {}
  function input.insert(stack)
    assert(stack.name == "iron-plate")
    local added = math.min(stack.count, f.capacity - f.count)
    f.count, f.quality = f.count + added, stack.quality
    return added
  end
  function input.remove(stack) f.count = f.count - stack.count return stack.count end
  function f.get_inventory(id) assert(id == defines.inventory.crafter_input) return input end
  function f.is_crafting() return f.started ~= nil end
  function f.get_recipe() if f.started then return { name = f.started }, { name = f.started_quality or "normal" } end end
  f.saved = data.specific_data
  function f.restore(active, standalone)
    local id = "transfer"
    if standalone then id = nil end
    Active.restore({ data }, { f }, { active }, id)
  end
  return f
end

-- Lets the game run. The service looks at every tick, unless the server recovers.
local function run(ticks)
  for _ = 1, ticks do
    game.tick = game.tick + 1
    Active.service_pending_progress()
  end
end

test("a same-name recipe with different ingredients cannot create cargo after validation", function()
  for _, change in ipairs({{amount = 10}, {name = "copper-plate"}, {type = "fluid"}}) do
    local f = furnace()
    f.count = 0
    for key, value in pairs(change) do prototypes.recipe.steel.ingredients[1][key] = value end
    assert(not pcall(f.restore, true), "changed recipe was accepted")
    assert(f.count == 0 and not storage.pending_furnace_progress)
  end
end)

test("legacy furnace data cannot authorize a transfer refund but remains readable as a standalone import", function()
  local f = furnace()
  f.saved.furnace_ingredients = nil
  assert(not pcall(f.restore, false) and f.count == 5)
  f.restore(true, true)
  assert(f.count == 5 and not storage.pending_furnace_progress)
end)

test("a paused recovery loop cannot run down a held furnace's restart window", function()
  local f = furnace()
  f.restore(true)
  storage.destination_holds = {transfer = {}}
  Active.service_pending_progress()
  game.tick = game.tick + 500
  storage.destination_holds.transfer = nil
  Active.service_pending_progress()
  f.started = "steel"
  game.tick = game.tick + 1
  Active.service_pending_progress()
  assert(f.crafting_progress == 0.75)
end)

test("held furnace resumes a rare craft once after release and keeps its existing input", function()
  local f = furnace("rare")
  f.restore(true)
  assert(f.count == 10 and f.quality == "rare")
  storage.destination_holds = { transfer = {} }
  game.tick = 700
  Active.service_pending_progress()
  assert(f.crafting_progress == 0)
  storage.destination_holds.transfer = nil
  f.started, f.started_quality, f.crafting_progress = "steel", "rare", 0.01
  Active.service_pending_progress()
  assert(f.crafting_progress == 0.75)
  f.crafting_progress = 0.1
  Active.service_pending_progress()
  assert(f.crafting_progress == 0.1, "the next craft got the same progress twice")
end)

test("a different recipe or quality cannot inherit progress, even on a later craft", function()
  for _, other in ipairs({{"steel", "normal"}, {"copper-plate", "rare"}}) do
    local f = furnace("rare")
    f.restore(true)
    f.started, f.started_quality = other[1], other[2]
    Active.service_pending_progress()
    f.started, f.started_quality = "steel", "rare"
    Active.service_pending_progress()
    assert(f.crafting_progress == 0)
  end
end)

test("mixed recipes abort preparation without a partial refund", function()
  local f = furnace()
  prototypes.recipe.steel.ingredients[2] = { type = "fluid", name = "water", amount = 10 }
  assert(not pcall(f.restore, true) and f.count == 5)
end)

-- A furnace whose input has no room for the ingredients of its craft, as on the original while it crafted.
local function full_furnace()
  local f = furnace("rare")
  f.capacity, f.quality = 7, "rare"
  f.restore(true)
  assert(f.count == 5, "the input holds " .. f.count)
  return f
end
local function start(f)
  f.started, f.started_quality, f.crafting_progress, f.count = "steel", "rare", 0.01, f.count - 5
end

test("a furnace with a full input gets the ingredients of its craft when it starts again", function()
  local f = full_furnace()
  storage.destination_holds = { transfer = {} }
  run(100)
  storage.destination_holds.transfer = nil
  run(1)
  assert(f.count == 5 and f.crafting_progress == 0)
  start(f)
  run(1)
  assert(f.count == 5 and f.quality == "rare" and f.crafting_progress == 0.75, "it holds " .. f.count .. " at " .. f.crafting_progress)
  f.count = 0
  run(120)
  assert(f.count == 0 and not storage.owed_furnace_inputs, "the ingredients came twice")
end)

test("a full furnace that cannot start keeps its claim until its input has room", function()
  local f = full_furnace()
  run(5000)
  assert(f.count == 5 and not storage.pending_furnace_progress)
  f.count = 0
  storage.locked_platforms = { [7] = { kind = "export" } }
  run(60)
  assert(f.count == 0, "a locked ship was changed")
  storage.locked_platforms[7] = nil
  run(60)
  assert(f.count == 5 and not storage.owed_furnace_inputs, "it holds " .. f.count)
  f = full_furnace()
  f.valid = false
  run(60)
  assert(not storage.owed_furnace_inputs, "a removed furnace is still looked at")
end)

test("a second transfer takes along the ingredients that a full furnace still waits for", function()
  for _, wait in ipairs({ 1, 400 }) do
    local f = full_furnace()
    run(wait)
    storage.locked_platforms = { [7] = { kind = "transfer" } }
    f.get_recipe = function() end
    local saved = handlers.handle_entity(f, "furnace")
    local second = furnace("rare")
    for key in pairs(second.saved) do second.saved[key] = nil end
    for key, value in pairs(saved) do second.saved[key] = value end
    second.capacity, second.quality = 7, "rare"
    second.restore(true)
    start(second)
    run(1)
    assert(second.count == 5 and second.crafting_progress == 0.75, "it holds " .. second.count .. " at " .. second.crafting_progress)
  end
  -- Locked in the tick in which the craft started, so the ingredients are neither in the input nor in the record.
  local f = full_furnace()
  start(f)
  f.get_recipe = function() return { name = "steel", ingredients = prototypes.recipe.steel.ingredients }, { name = "rare" } end
  local ok, reason = pcall(handlers.handle_entity, f, "furnace")
  assert(not ok and reason:find("electric-furnace at (3.0, 7.0)", 1, true), tostring(reason))
end)

test("inactive and timed-out furnaces keep the items, and a faster craft never loses progress", function()
  for _, active in ipairs({false, true}) do
    local f = furnace()
    f.restore(active)
    run(301)
    f.started = "steel"
    Active.service_pending_progress()
    assert(f.count == 10 and f.crafting_progress == 0)
  end
  local f = furnace()
  f.restore(true)
  f.started, f.crafting_progress = "steel", 0.9
  Active.service_pending_progress()
  assert(f.crafting_progress == 0.9)
end)

test("a furnace gets its collected bonus back together with its progress", function()
  local function run(progress, bonus, started)
    local f = furnace("rare")
    f.saved.bonus_progress, f.bonus_progress = 0.4, 0
    f.restore(true)
    storage.destination_holds = { transfer = {} }
    f.started, f.started_quality = started or "steel", "rare"
    f.crafting_progress, f.bonus_progress = progress, bonus
    Active.service_pending_progress()
    assert(f.crafting_progress == progress and f.bonus_progress == bonus, "a held furnace was changed")
    storage.destination_holds.transfer = nil
    Active.service_pending_progress()
    assert(not storage.pending_furnace_progress)
    return f
  end
  local f = run(0.01, 0.005)
  assert(f.crafting_progress == 0.75 and f.bonus_progress == 0.4, "the work the copy did in place of the original's counted twice")
  -- The copy got further than the original was. Only what it collected after that point is added.
  f = run(0.8, 0.4)
  assert(f.crafting_progress == 0.8 and math.abs(f.bonus_progress - 0.425) < 1e-12, "the bonus is " .. f.bonus_progress)
  f = run(0.01, 0.005, "copper-plate")
  assert(f.crafting_progress == 0.01 and f.bonus_progress == 0.005, "another recipe got the bonus")
end)

test("a furnace keeps the quality that its craft had already rolled", function()
  local source = { type = "furnace", name = "recycler", crafting_progress = 0.5, bonus_progress = 0, result_quality = { name = "rare" }, position = { x = 1, y = 2 },
    get_recipe = function() return { name = "steel", ingredients = prototypes.recipe.steel.ingredients }, { name = "normal" } end }
  local function craft(change)
    local f = furnace()
    for key in pairs(f.saved) do f.saved[key] = nil end
    for key, value in pairs(handlers.handle_entity(source, "furnace")) do f.saved[key] = value end
    if change then change(f) end
    f.restore(true)
    assert(f.result_quality == nil, "the game ignores a quality before the craft starts")
    -- The new craft rolls again. The game reads a name back as a quality.
    local rolled = "normal"
    setmetatable(f, { __index = function(_, key) if key == "result_quality" then return { name = rolled } end end,
      __newindex = function(t, key, value)
        if key ~= "result_quality" then rawset(t, key, value) return end
        if value == "unknown" then error("Unknown quality: unknown") end
        rolled = value
      end })
    f.started, f.crafting_progress, f.bonus_progress = "steel", 0.01, 0
    run(1)
    return f, rolled
  end
  local f, rolled = craft()
  assert(rolled == "rare" and f.crafting_progress == 0.5, "the craft makes " .. rolled .. " at " .. f.crafting_progress)
  -- A file of an older version does not say. Then the new roll stays.
  f, rolled = craft(function(old) old.saved.result_quality = nil end)
  assert(rolled == "normal" and f.crafting_progress == 0.5 and not table.concat(logs, "\n"):find("was lost", 1, true), table.concat(logs, "\n"))
  -- The destination may not know the quality. The progress still comes back, and the player is told.
  f, rolled = craft(function(modded) modded.saved.result_quality = "unknown" end)
  assert(rolled == "normal" and f.crafting_progress == 0.5 and table.concat(logs, "\n"):find("Unknown quality", 1, true), table.concat(logs, "\n"))
  -- Sent on before the craft started again, or in the very tick in which it did.
  for _, started in ipairs({ false, true }) do
    f = furnace()
    f.saved.result_quality, f.saved.crafting_progress = "rare", 0.5
    f.restore(true)
    f.result_quality = started and { name = "normal" } or nil
    f.started, f.crafting_progress = started and "steel" or nil, started and 0.01 or 0
    f.get_recipe = function() if started then return { name = "steel", ingredients = prototypes.recipe.steel.ingredients }, { name = "normal" } end end
    local again = handlers.handle_entity(f, "furnace")
    assert(again.result_quality == (started and "rare" or nil), tostring(started) .. " sends " .. tostring(again.result_quality))
  end
end)

-- The game's JSON changes the last digit of about one fraction in six.
local function through_json(value)
  if type(value) == "number" then return tonumber(string.format("%.15g", value)) end
  if type(value) ~= "table" then return value end
  local copy = {}
  for key, field in pairs(value) do copy[key] = through_json(field) end
  return copy
end

test("the progress and the bonus of a furnace arrive to the last digit", function()
  assert(through_json(59 / 60) ~= 59 / 60 and through_json(0.1 + 0.2) ~= 0.1 + 0.2, "the test loses nothing on the way")
  local source = { type = "furnace", name = "recycler", crafting_progress = 59 / 60, bonus_progress = 0.1 + 0.2, position = { x = 1, y = 2 },
    get_recipe = function() return { name = "steel", ingredients = prototypes.recipe.steel.ingredients }, { name = "normal" } end }
  local function send(from, change)
    local sent = through_json(handlers.handle_entity(from, "furnace"))
    local f = furnace()
    for key in pairs(f.saved) do f.saved[key] = nil end
    for key, value in pairs(sent) do f.saved[key] = value end
    if change then change(f.saved) end
    f.restore(true)
    return f
  end
  local function run_on(f)
    f.started, f.crafting_progress, f.bonus_progress = "steel", 0.01, 0
    run(60) -- an idle furnace is looked at once a second
    return f
  end
  local f = run_on(send(source))
  assert(f.crafting_progress == 59 / 60, string.format("the progress is %.17g", f.crafting_progress))
  assert(f.bonus_progress == 0.1 + 0.2, string.format("the bonus is %.17g", f.bonus_progress))
  -- A server with 0.13.0-beta.8 compares these two with numbers. It ignores a field it does not know.
  local saved = handlers.handle_entity(source, "furnace")
  assert(type(saved.crafting_progress) == "number" and type(saved.bonus_progress) == "number", "an older server cannot read the craft")
  -- A file of that version has only the numbers.
  f = run_on(send(source, function(old) old.exact_craft = nil end))
  assert(math.abs(f.crafting_progress - 59 / 60) < 1e-12 and math.abs(f.bonus_progress - 0.3) < 1e-12)
  -- An idle furnace has only the bonus. A copy that waits for its craft may travel again.
  local idle = { type = "furnace", name = "recycler", crafting_progress = 0, bonus_progress = 0.1 + 0.2, position = { x = 1, y = 2 }, get_recipe = function() end,
    previous_recipe = { name = { name = "steel" }, quality = { name = "normal" } } }
  f = send(idle)
  f.get_recipe, f.bonus_progress = function() end, 0
  f = run_on(send(f))
  assert(f.bonus_progress == 0.1 + 0.2, string.format("the bonus on the third server is %.17g", f.bonus_progress))
end)

test("an idle furnace gets its collected bonus back when it starts the same recipe again", function()
  local function idle(recipe)
    local f = furnace()
    local source = { type = "furnace", name = "electric-furnace", crafting_progress = 0, bonus_progress = 0.4, position = { x = 1, y = 2 },
      get_recipe = function() return recipe and { name = "steel" }, recipe and { name = "rare" } end,
      previous_recipe = not recipe and { name = { name = "steel" }, quality = { name = "rare" } } or nil }
    for key in pairs(f.saved) do f.saved[key] = nil end
    for key, value in pairs(handlers.handle_entity(source, "furnace")) do f.saved[key] = value end
    f.bonus_progress = 0
    f.restore(true)
    assert(f.count == 5, "an idle furnace got ingredients it never had")
    return f
  end
  for _, recipe in ipairs({ false, true }) do
    local f = idle(recipe)
    Active.service_pending_progress()
    assert(f.bonus_progress == 0)
    f.started, f.started_quality, f.crafting_progress, f.bonus_progress = "steel", "rare", 0.01, 0.005
    run(60)
    assert(f.crafting_progress == 0.01 and math.abs(f.bonus_progress - 0.405) < 1e-12, "the bonus is " .. f.bonus_progress)
  end
  local f = idle()
  f.started, f.crafting_progress, f.bonus_progress = "copper-plate", 0.01, 0
  logs = {}
  run(60)
  assert(f.bonus_progress == 0 and #logs == 0, "another recipe ends a bonus on the original too")
  f.started, f.started_quality = "steel", "rare"
  run(60)
  assert(f.bonus_progress == 0, "the bonus came back although another recipe had ended it")
end)

-- An idle furnace of a ship that just arrived. Its original had made rare steel before.
local function idle_furnace(bonus)
  local f = furnace()
  for key in pairs(f.saved) do f.saved[key] = nil end
  f.saved.bonus_progress, f.saved.bonus_recipe, f.bonus_progress = bonus, { name = "steel", quality = "rare" }, 0
  f.restore(true)
  logs, sent = {}, {}
  return f
end

test("an idle furnace keeps its bonus until ore arrives, however long that takes, and is asked once per second", function()
  local f, asked = idle_furnace(0.4), 0
  function f.is_crafting() asked = asked + 1 return f.started ~= nil end
  run(36000)
  assert(asked >= 600 and asked <= 1200, "the furnace was asked " .. asked .. " times in 600 seconds")
  f.started, f.started_quality, f.crafting_progress, f.bonus_progress = "steel", "rare", 0.01, 0.005
  run(60)
  assert(math.abs(f.bonus_progress - 0.405) < 1e-12, "the bonus is " .. f.bonus_progress)
  assert(#logs == 0 and #sent == 0, "waiting for ore was reported as a loss: " .. table.concat(logs, "\n"))
  f.bonus_progress = 0.5
  run(60)
  assert(f.bonus_progress == 0.5, "the bonus came back twice")
end)

test("a waiting bonus ends with the machine or with another recipe, also when that craft was short", function()
  local function ends(change)
    local f = idle_furnace(0.4)
    run(60)
    change(f)
    run(60)
    f.valid, f.started, f.started_quality, f.crafting_progress, f.bonus_progress = true, "steel", "rare", 0.01, 0
    f.is_crafting = function() return true end
    run(60)
    assert(f.bonus_progress == 0 and #logs == 0 and #sent == 0, table.concat(logs, "\n"))
  end
  ends(function(f) f.valid = false end)
  ends(function(f) f.previous_recipe = { name = { name = "copper-plate" }, quality = { name = "rare" } } end)
  ends(function(f) f.previous_recipe = { name = { name = "steel" }, quality = { name = "normal" } } end)
  -- Without power, copper ore already changes the recipe, and the craft waits.
  ends(function(f) f.started, f.is_crafting = "copper-plate", function() return false end end)
end)

test("a waiting bonus adds to what the furnace collects itself, and a full one is paid without losing the rest", function()
  local f = idle_furnace(0.4)
  f.previous_recipe, f.bonus_progress = { name = { name = "steel" }, quality = { name = "rare" } }, 0.1
  run(60)
  assert(f.bonus_progress == 0.1, "the game ignores a bonus while the furnace is idle")
  f.started, f.started_quality, f.crafting_progress, f.bonus_progress = "steel", "rare", 0.01, 0.11
  run(60)
  assert(math.abs(f.bonus_progress - 0.51) < 1e-12, "the bonus is " .. f.bonus_progress)
  f = idle_furnace(0.9)
  f.started, f.started_quality, f.crafting_progress, f.bonus_progress = "steel", "rare", 0.5, 0.3
  run(60)
  assert(f.bonus_progress == 1, "the bonus is " .. f.bonus_progress)
  f.bonus_progress = 0.05
  run(60)
  assert(math.abs(f.bonus_progress - 0.25) < 1e-12, "the bonus after the free item is " .. f.bonus_progress)
end)

test("the time to start does not run while the ship is locked or the server recovers", function()
  local f = furnace()
  f.restore(true)
  logs = {}
  run(200)
  storage.locked_platforms = { [7] = { kind = "export" } }
  run(1000)
  storage.locked_platforms[7] = nil
  run(50)
  game.tick = game.tick + 5000
  run(40)
  assert(#storage.pending_furnace_progress == 1 and #logs == 0, "the progress was given up: " .. table.concat(logs, "\n"))
  f.started, f.crafting_progress = "steel", 0.01
  run(1)
  assert(f.crafting_progress == 0.75)
end)

test("a second transfer takes along the bonus that still waits", function()
  local function read(f)
    storage.locked_platforms = { [7] = { kind = "transfer" } }
    run(120)
    f.recipe = f.started and { name = f.started, ingredients = prototypes.recipe.steel.ingredients }
    function f.get_recipe() return f.recipe, f.recipe and { name = f.started_quality or "normal" } end
    return handlers.handle_entity(f, "furnace")
  end
  local f = idle_furnace(0.4)
  local saved = read(f)
  assert(saved.bonus_progress == 0.4 and saved.bonus_recipe.name == "steel" and saved.bonus_recipe.quality == "rare", "the bonus is " .. tostring(saved.bonus_progress))
  local second = furnace()
  for key in pairs(second.saved) do second.saved[key] = nil end
  for key, value in pairs(saved) do second.saved[key] = value end
  second.restore(true)
  second.started, second.started_quality, second.crafting_progress, second.bonus_progress = "steel", "rare", 0.01, 0
  run(60)
  assert(second.bonus_progress == 0.4, "the bonus on the third server is " .. second.bonus_progress)

  -- Locked in the second between its start and the next look.
  f = idle_furnace(0.4)
  f.started, f.started_quality, f.crafting_progress, f.bonus_progress = "steel", "rare", 0.5, 0.1
  saved = read(f)
  assert(saved.crafting_progress == 0.5 and math.abs(saved.bonus_progress - 0.5) < 1e-12 and not saved.bonus_recipe, "the bonus is " .. tostring(saved.bonus_progress))
  f = idle_furnace(0.4)
  f.previous_recipe = { name = { name = "copper-plate" }, quality = { name = "normal" } }
  assert(read(f).bonus_progress == nil, "another recipe had ended this bonus")

  -- Locked before it could start again. Its ingredients are back in its input, so only the bonus travels.
  f = furnace()
  f.saved.bonus_progress, f.bonus_progress = 0.4, 0
  f.restore(true)
  saved = read(f)
  assert(saved.bonus_progress == 0.4 and saved.bonus_recipe.name == "steel" and saved.crafting_progress == 0 and not saved.furnace_ingredients)
  f = furnace()
  f.saved.bonus_progress, f.bonus_progress = 0.4, 0
  f.restore(true)
  f.started, f.crafting_progress, f.bonus_progress = "steel", 0, 0
  saved = read(f)
  assert(saved.crafting_progress == 0.75 and saved.bonus_progress == 0.4 and #saved.furnace_ingredients == 1, "the progress is " .. saved.crafting_progress)
end)

test("a furnace whose progress or bonus is lost is named in the log with its position", function()
  local function lost(what, change, active)
    local f = furnace()
    f.saved.bonus_progress, f.bonus_progress, logs, sent = 0.4, 0, {}, {}
    f.restore(active ~= false)
    storage.pending_furnace_progress[2] = { entity = f, recipe = "steel", quality = "normal", progress = 0.75, bonus = 0.4, stopped = active == false }
    Active.service_pending_progress()
    f = change(f) or f
    Active.service_pending_progress()
    assert(not storage.pending_furnace_progress and table.concat(logs, "\n"):find("electric-furnace at (3.0, 7.0)", 1, true), what .. ": " .. table.concat(logs, "\n"))
    assert(#sent == 1 and sent[1].channel == "surface_export_arrival_warnings" and sent[1].message.transfer_id == "transfer", what .. ": " .. #sent .. " messages")
    local list = sent[1].message.warnings
    assert(#list == 1 and list[1].code == "furnace_progress" and list[1].count == 1, "an upload has no original, so only the transfer's furnace counts")
    assert(list[1].text == "The progress, the productivity bonus or the quality of the craft in electric-furnace at (3.0, 7.0) could not be put back. No items are missing.", list[1].text)
  end
  lost("it never started", function() run(300) end)
  lost("it started something else", function(f) f.started = "copper-plate" end)
  lost("a script keeps it stopped", function() end, false)
  lost("the game cut the bonus", function(f)
    f.started, f.crafting_progress, f.bonus_progress = "steel", 0.01, nil
    setmetatable(f, { __index = function(_, key) if key == "bonus_progress" then return 0 end end, __newindex = function() end })
  end)
end)

test("a machine or drill that cannot be read is named in the log, once", function()
  storage, game = {}, { tick = 100 }
  local function broken(name, field, more)
    local fields = { valid = true, name = name, type = name, position = { x = 4.5, y = -2 } }
    for key, value in pairs(more or {}) do fields[key] = value end
    return setmetatable({}, { __index = function(_, key)
      if key == field then error(field .. " refused") end
      return fields[key]
    end })
  end
  local function count(text)
    local found = 0
    for _, message in ipairs(logs) do if message:find(text, 1, true) then found = found + 1 end end
    return found
  end
  Active.restore({ { entity_id = 1, specific_data = {} } }, { broken("lab", "active") }, {})
  assert(count("lab at (4.5, -2.0)") == 1 and count("active refused") == 1, "a machine stayed switched off without a word")
  for _, field in ipairs({ "mining_target", "active" }) do
    logs, storage.pending_mining_progress = {}, nil
    Active.queue_mining_progress(broken("mining-drill", field), { mining_progress = 0.5 })
    for _ = 1, 3 do Active.service_pending_progress() end
    assert(#storage.pending_mining_progress == 1, "the saved progress was given up after one failed read")
    assert(count("mining-drill at (4.5, -2.0)") == 1 and count(field .. " refused") == 1, table.concat(logs, "\n"))
  end
end)

test("a machine that ran on the original and stays switched off stops the transfer", function()
  storage, game = {}, { tick = 100 }
  local function lab(write, read)
    local off = true
    return setmetatable({}, { __index = function(_, key)
      if key == "active" then
        if read then error("active refused") end
        return not off
      end
      if key == "disabled_by_script" then return off end
      return ({ valid = true, name = "lab", type = "lab", position = { x = 4.5, y = -2 } })[key]
    end, __newindex = function(_, _, value)
      if write == "refused" then error("write refused") end
      if write ~= "ignored" then off = value end
    end })
  end
  local function restore(entity, ran, transfer)
    logs = {}
    return pcall(Active.restore, { { entity_id = 1, specific_data = {} } }, { entity }, { ran }, transfer)
  end
  local healthy = lab()
  assert(restore(healthy, true, "transfer") and healthy.active)
  for _, off in ipairs({ lab("ignored"), lab(nil, "unread") }) do
    assert(restore(off, false, "transfer"), "a machine that was off on the original stopped the transfer")
  end
  for _, broken in ipairs({ lab("refused"), lab("ignored"), lab(nil, "unread") }) do
    local ok, err = restore(broken, true, "transfer")
    assert(not ok and err == "lab at (4.5, -2.0) ran on the original and could not be switched on again on the copy. The server log gives the reason.", tostring(err))
    assert(table.concat(logs, "\n"):find("lab at (4.5, -2.0)", 1, true), "the log does not name the machine")
    assert(restore(broken, true), "an uploaded ship was refused after it was built")
  end
end)

test("a power source keeps its output, use and storage to the last digit", function()
  local at = {x = 0.5, y = 0.5}
  local function source(made, used, holds, energy)
    return {valid = true, name = "electric-energy-interface", type = "electric-energy-interface", position = at, energy = energy,
      power_production = made, power_usage = used, electric_buffer_size = holds, get_max_inventory_index = function() return 0 end}
  end
  local original = source(2500000000 / 3, 0.1, 1e10 / 3, 12)
  local copy = source(1, 0, 10, 0)
  local data = through_json(handlers.handle_entity(original, "electric-energy-interface"))
  Deserializer.restore_entity_state(copy, {name = copy.name, type = copy.type, position = at, specific_data = data})
  for _, field in ipairs({"power_production", "power_usage", "electric_buffer_size", "energy"}) do
    assert(copy[field] == original[field], string.format("%s: %.17g instead of %.17g", field, copy[field], original[field]))
  end
end)

print(string.format("%d recipe, dump slot and furnace progress restore tests passed", passed))
