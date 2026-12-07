local root = "docker/seed-data/external_plugins/surface_export/module/"
local real_require = require
require = function()
  return setmetatable({}, { __index = function() return function() end end })
end
local ExportPipeline = dofile(root .. "core/export-pipeline.lua")
require = real_require

local passed = 0
local function test(name, run)
  local ok, err = xpcall(run, debug.traceback)
  if not ok then error(name .. ": " .. tostring(err)) end
  passed = passed + 1
  print("PASS " .. name)
end

local STEP = { [0] = { 0, -1 }, [4] = { 1, 0 }, [8] = { 0, 1 }, [12] = { -1, 0 } }
local MAX_DISTANCE = 11

local function ug(x, y, direction, kind)
  return { name = "turbo-underground-belt", type = "underground-belt", position = { x = x, y = y },
    direction = direction, belt_to_ground_type = kind }
end

local function tunnel_step(direction, kind)
  local step = STEP[direction]
  if kind == "input" then return step[1], step[2] end
  return -step[1], -step[2]
end

local function build(order)
  local placed, flipped = {}, {}
  for _, wanted in ipairs(order) do
    if wanted.type == "underground-belt" then
      local made = { name = wanted.name, x = wanted.position.x, y = wanted.position.y,
        direction = wanted.direction, kind = wanted.belt_to_ground_type, wanted = wanted }
      local dx, dy = tunnel_step(made.direction, made.kind)
      for distance = 1, MAX_DISTANCE do
        local other = placed[(made.x + dx * distance) .. "," .. (made.y + dy * distance)]
        if other and other.name == made.name then
          local ox, oy = tunnel_step(other.direction, other.kind)
          if ox == -dx and oy == -dy then
            if other.kind == made.kind and not other.partner then
              made.kind = made.kind == "input" and "output" or "input"
              made.direction = (made.direction + 8) % 16
            end
            if other.kind ~= made.kind then
              if other.partner then other.partner.partner = nil end
              other.partner, made.partner = made, other
            end
          end
          break
        end
      end
      placed[made.x .. "," .. made.y] = made
    end
  end
  for _, made in pairs(placed) do
    if made.kind ~= made.wanted.belt_to_ground_type or made.direction ~= made.wanted.direction then
      flipped[#flipped + 1] = made.x .. "," .. made.y
    end
  end
  table.sort(flipped)
  return flipped
end

local function inputs_first(entities)
  local order = {}
  for _, entity in ipairs(entities) do order[#order + 1] = entity end
  table.sort(order, function(a, b)
    local pa = a.belt_to_ground_type == "input" and 2 or 3
    local pb = b.belt_to_ground_type == "input" and 2 or 3
    if pa ~= pb then return pa < pb end
    if a.position.x ~= b.position.x then return a.position.x < b.position.x end
    return a.position.y < b.position.y
  end)
  return order
end

local row = {
  ug(-13.5, -83.5, 4, "output"), ug(-12.5, -83.5, 4, "input"), ug(-7.5, -83.5, 4, "output"),
  ug(-6.5, -83.5, 4, "input"), ug(-1.5, -83.5, 4, "output"), ug(-0.5, -83.5, 12, "output"),
  ug(4.5, -83.5, 12, "input"), ug(5.5, -83.5, 12, "output"), ug(10.5, -83.5, 12, "input"),
  ug(11.5, -83.5, 12, "output"), ug(16.5, -83.5, 12, "input"),
}
local column = {
  ug(34.5, 235.5, 8, "input"), ug(34.5, 239.5, 8, "output"), ug(34.5, 242.5, 0, "output"),
  ug(34.5, 246.5, 0, "input"),
}

test("inputs placed before outputs flip the two belts the transfer reversed (control)", function()
  local flipped = build(inputs_first(row))
  assert(#flipped == 2 and flipped[1] == "-0.5,-83.5" and flipped[2] == "4.5,-83.5", table.concat(flipped, " "))
  flipped = build(inputs_first(column))
  assert(#flipped == 2 and flipped[1] == "34.5,242.5" and flipped[2] == "34.5,246.5", table.concat(flipped, " "))
end)

test("the export's placement order keeps every underground belt of the row as it was", function()
  local flipped = build(ExportPipeline.sort_entities_for_placement(row))
  assert(#flipped == 0, table.concat(flipped, " "))
end)

test("the export's placement order keeps every underground belt of the column as it was", function()
  local flipped = build(ExportPipeline.sort_entities_for_placement(column))
  assert(#flipped == 0, table.concat(flipped, " "))
end)

test("underground belts of both kinds are placed together, by position, after rails and before other entities", function()
  local order = ExportPipeline.sort_entities_for_placement({
    { name = "inserter", type = "inserter", position = { x = -20, y = 0 } },
    { name = "pipe-to-ground", type = "pipe-to-ground", position = { x = -30, y = 0 } },
    ug(3.5, 0.5, 4, "output"), ug(-2.5, 0.5, 4, "input"), ug(3.5, -4.5, 4, "input"),
    { name = "straight-rail", type = "straight-rail", position = { x = 50, y = 0 } },
  })
  local seen = {}
  for _, entity in ipairs(order) do seen[#seen + 1] = entity.type .. "@" .. entity.position.x .. "," .. entity.position.y end
  assert(table.concat(seen, " ") == "straight-rail@50,0 underground-belt@-2.5,0.5 underground-belt@3.5,-4.5 "
    .. "underground-belt@3.5,0.5 pipe-to-ground@-30,0 inserter@-20,0", table.concat(seen, " "))
end)

print(string.format("%d underground placement order tests passed", passed))
