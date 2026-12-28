local root = "docker/seed-data/external_plugins/surface_export/module/"
local created = {}
package.preload["modules/surface_export/core/deserializer"] = function()
  return {
    create_entity = function(_, data) return created[data.entity_id] end,
    restore_entity_state = function() end,
  }
end
package.preload["modules/surface_export/utils/machine-text"] = function() return dofile(root .. "utils/machine-text.lua") end
package.preload["modules/surface_export/export_scanners/entity-scanner"] = function() return {} end
package.preload["modules/surface_export/utils/util"] = function()
  return { QUALITY_NORMAL = "normal", make_quality_key = function(name) return name end }
end
package.preload["modules/surface_export/validators/verification"] = function()
  return dofile(root .. "validators/verification.lua")
end
defines = { direction = { north = 0 } }
storage = {}
local logs = {}
function log(message) logs[#logs + 1] = message end
local EntityCreation = dofile(root .. "import_phases/entity_creation.lua")

local passed = 0
local function test(name, run)
  logs = {}
  local ok, err = xpcall(run, debug.traceback)
  if not ok then error(name .. ": " .. tostring(err)) end
  passed = passed + 1
  print("PASS " .. name)
end

local function record(id, kind, x, y, direction, belt_to_ground_type)
  return { entity_id = id, name = "turbo-" .. kind, type = kind, position = { x = x, y = y }, direction = direction,
    specific_data = belt_to_ground_type and { belt_to_ground_type = belt_to_ground_type } or { items = {} } }
end

local function arrive(data, direction, belt_to_ground_type)
  created[data.entity_id] = { valid = true, active = false, name = data.name, type = data.type,
    position = { x = data.position.x, y = data.position.y }, direction = direction,
    belt_to_ground_type = belt_to_ground_type }
end

local function import(records)
  local job = { job_id = "test", current_index = 0, total_entities = #records, entities_to_create = records, entity_map = {} }
  assert(EntityCreation.process_batch(job, function() return 100 end, function() return false end))
  local result = { success = true }
  local success = EntityCreation.apply_belt_orientation_verdict(job, true, result)
  return success, result
end

local pair = {
  record(1, "underground-belt", -0.5, -83.5, 12, "output"),
  record(2, "underground-belt", 4.5, -83.5, 12, "input"),
  record(3, "transport-belt", 5.5, -82.5, 4),
  record(4, "splitter", 7, -82.5, 8),
}

test("a flipped underground pair fails the validation and names both belts", function()
  arrive(pair[1], 4, "input")
  arrive(pair[2], 4, "output")
  arrive(pair[3], 4)
  arrive(pair[4], 8)
  local success, result = import(pair)
  assert(success == false and result.success == false and result.failedStage == "belts")
  local details = result.mismatchDetails
  assert(details:find("turbo-underground-belt at (-0.5, -83.5): recorded direction 12 output, arrived direction 4 input", 1, true), details)
  assert(details:find("turbo-underground-belt at (4.5, -83.5): recorded direction 12 input, arrived direction 4 output", 1, true), details)
end)

test("belts that arrive as recorded pass", function()
  arrive(pair[1], 12, "output")
  arrive(pair[2], 12, "input")
  arrive(pair[3], 4)
  arrive(pair[4], 8)
  local success, result = import(pair)
  assert(success == true and result.success == true and result.failedStage == nil and result.mismatchDetails == nil)
end)

test("a turned transport belt or splitter fails, and an earlier failure keeps its stage", function()
  arrive(pair[1], 12, "output")
  arrive(pair[2], 12, "input")
  arrive(pair[3], 0)
  arrive(pair[4], 0)
  local job = { job_id = "test", current_index = 0, total_entities = #pair, entities_to_create = pair, entity_map = {} }
  EntityCreation.process_batch(job, function() return 100 end, function() return false end)
  local result = { success = false, failedStage = "items", mismatchDetails = "Item mismatches: x" }
  assert(EntityCreation.apply_belt_orientation_verdict(job, false, result) == false)
  assert(result.failedStage == "items" and result.beltOrientationMismatched == 2)
  assert(result.mismatchDetails:find("^Item mismatches: x; Belt orientation mismatches: 2 belt%(s%)"), result.mismatchDetails)
end)

test("an underground belt that keeps its direction but swaps entrance and exit fails", function()
  arrive(pair[1], 12, "input")
  arrive(pair[2], 12, "input")
  arrive(pair[3], 4)
  arrive(pair[4], 8)
  local success = import(pair)
  assert(success == false)
end)

test("a machine that cannot be created is counted with its items and named fluids", function()
  local lost = { entity_id = 9, name = "chemical-plant", type = "assembling-machine", position = { x = 1, y = 2 }, specific_data = {
    inventories = { { items = { { name = "coal", count = 3 }, { name = "coal", count = 2 } } } },
    items = { { line = 1, items = { { name = "stone", count = 4 } } } },
    held_item = { name = "coal", count = 1 },
    fluidboxes = { { segment_ref = 7, local_amount = 10 }, { segment_ref = 7, local_amount = 2.5 },
      { segment_ref = 8, local_amount = 0 }, { segment_ref = 99, local_amount = 1 } } } }
  local job = { job_id = "test", current_index = 0, total_entities = 1, entities_to_create = { lost }, entity_map = {},
    platform_data = { fluid_segments = { { id = 7, fluid = "water" }, { id = 8, fluid = "steam" } } } }
  EntityCreation.process_batch(job, function() return 100 end, function() return false end)
  local losses = job.failed_entity_losses
  assert(losses.entity_count == 1 and losses.total_items == 10 and losses.items.coal == 6 and losses.items.stone == 4)
  assert(losses.total_fluids == 13.5 and losses.fluids.water == 12.5 and losses.fluids.unknown == 1 and losses.fluids.steam == nil)
  assert(losses.entities[1].items == 10 and losses.entities[1].fluids == 13.5)
  assert(job.first_loss == "chemical-plant at (1.0, 2.0)")
end)

print(string.format("%d belt orientation check tests passed", passed))
