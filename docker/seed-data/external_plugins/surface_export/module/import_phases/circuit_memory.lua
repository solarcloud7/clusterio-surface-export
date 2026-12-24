-- A circuit remembers only what its combinators last put on the wires, so a rebuilt one starts empty.
-- Once the ship runs again, every combinator's rules are cleared for a tick while temporary constant
-- combinators supply the saved outputs. The rules then return and the circuits continue from there.
-- A machine that lets a circuit choose its recipe listens again after that. Without its signal an idle
-- machine drops the recipe and moves its ingredients to the trash slots, even while a script stops it.
local ArrivalWarnings = require("modules/surface_export/core/arrival-warnings")
local CircuitMemory = {}

-- The wires need two ticks to show what was just put back on the belts.
local SETTLE_TICKS = 3
local RULE_RETRY_TICKS = 60
local COMBINATORS = { ["arithmetic-combinator"] = true, ["decider-combinator"] = true, ["selector-combinator"] = true }

function CircuitMemory.remembers(entity_type)
  return COMBINATORS[entity_type] == true
end

function CircuitMemory.read_outputs(entity)
  local outputs = {}
  for _, row in pairs(entity.get_control_behavior().signals_last_tick or {}) do
    outputs[#outputs + 1] = { signal = row.signal, count = row.count }
  end
  return outputs
end

-- An idle machine loses its recipe when its circuit goes quiet. A ghost has none to lose.
function CircuitMemory.takes_recipe(record)
  return record.type ~= "entity-ghost" and (record.control_behavior or {}).circuit_set_recipe == true
end

-- A stopped ship still upgrades its machines, so the place is kept as well.
function CircuitMemory.recipe_item(entity)
  return { entity = entity, recipe = true, surface = entity.surface, position = entity.position, type = entity.type }
end

-- items: unit number -> { entity, outputs } for a combinator, or a recipe item.
function CircuitMemory.start(surface, items, platform_name, transfer_id)
  if not next(items) then return end
  storage.latch_rearm_jobs = storage.latch_rearm_jobs or {}
  storage.latch_rearm_jobs[surface.index] = { version = 3, stage = "supply", at_tick = game.tick + SETTLE_TICKS,
    platform_name = platform_name, transfer_id = transfer_id, items = items }
end

function CircuitMemory.schedule(job)
  local items = {}
  for _, record in ipairs(job.entities_to_create or {}) do
    local recipe = CircuitMemory.takes_recipe(record)
    local entity = (recipe or COMBINATORS[record.type]) and record.entity_id and job.entity_map and job.entity_map[record.entity_id]
    if entity and entity.valid and entity.get_or_create_control_behavior() then
      items[entity.unit_number] = recipe and CircuitMemory.recipe_item(entity)
        or { entity = entity, outputs = record.specific_data and record.specific_data.output_signals or {} }
    end
  end
  CircuitMemory.start(job.target_surface, items, job.platform_name, job.transfer_id)
end

-- An export meanwhile would capture cleared rules and the temporary combinators.
function CircuitMemory.pending_on_surface(surface_index)
  for _, record in pairs(storage.latch_rearm_jobs or {}) do
    for _, item in pairs(record.items or {}) do
      if item.entity and item.entity.valid and item.entity.surface.index == surface_index then return true end
    end
  end
  return false
end

local function supply(item)
  local entity, wires = item.entity, defines.wire_connector_id
  local source = entity.surface.create_entity({ name = "constant-combinator", position = entity.position,
    force = entity.force, create_build_effect_smoke = false })
  item.source = source
  local section = source.get_or_create_control_behavior().get_section(1)
  for i, output in ipairs(item.outputs) do
    local signal = output.signal
    local quality = signal.quality or "normal"
    section.set_slot(i, { min = output.count, value = { type = signal.type or "item", name = signal.name,
      quality = type(quality) == "string" and quality or quality.name } })
  end
  for from, to in pairs({ [wires.circuit_red] = wires.combinator_output_red, [wires.circuit_green] = wires.combinator_output_green }) do
    local target = entity.get_wire_connector(to, false)
    if target and target.connection_count > 0 then source.get_wire_connector(from, true).connect_to(target, false) end
  end
end

local STAGES = {}

function STAGES.supply(record)
  record.stage = "resume"
  for _, item in pairs(record.items) do
    if item.outputs and item.entity.valid then
      -- Short of power, a combinator skips ticks. A full buffer lasts through every stage.
      if item.entity.electric_buffer_size then item.entity.energy = item.entity.electric_buffer_size end
      local control = item.entity.get_control_behavior()
      item.rules = control.parameters
      -- A selector without rules passes its largest input on. One that counts into no signal is silent.
      control.parameters = item.entity.type == "selector-combinator" and { operation = "count" } or nil
      if item.outputs[1] then supply(item) end
    end
  end
end

function STAGES.resume(record)
  record.unwritten = 0
  for _, item in pairs(record.items) do
    if item.rules and item.entity.valid then
      local ok, err = pcall(function() item.entity.get_control_behavior().parameters = item.rules end)
      if ok then item.rules = nil else record.unwritten, record.last_error = record.unwritten + 1, tostring(err) end
    end
  end
  record.stage = "finish"
end

-- Removing a source takes its signals off the wire at once, so this comes one tick after the rules return.
function STAGES.finish(record)
  for _, item in pairs(record.items) do
    if item.source and item.source.valid then item.source.destroy() end
    item.source = nil
  end
  if record.unwritten == 0 then
    for _, item in pairs(record.items) do
      if item.recipe and item.surface.valid then
        local machine = item.entity.valid and item.entity
          or item.surface.find_entities_filtered({ position = item.position, type = item.type })[1]
        if machine then machine.get_or_create_control_behavior().circuit_set_recipe = true end
      end
    end
    record.stage = "done"
    return
  end
  -- Never abandon cleared rules. Exports stay blocked until the original ones are back.
  record.retries = (record.retries or 0) + 1
  if record.retries == 1 then
    log("[CircuitMemory] " .. record.unwritten .. " combinator(s) on " .. tostring(record.platform_name)
      .. " refused their rules, trying again: " .. record.last_error)
    local refusing = {}
    for _, item in pairs(record.items) do
      if item.rules and item.entity.valid then refusing[#refusing + 1] = item.entity end
    end
    if refusing[1] then ArrivalWarnings.send(record.transfer_id, "circuit_rules", refusing) end
  end
  record.stage, record.at_tick = "resume", game.tick + RULE_RETRY_TICKS
end

local function put_rules_back(record)
  record.stage, record.at_tick = "resume", game.tick
end

-- While the server recovers, nothing new starts. A started restore ends, or its temporary signals stay on the wires.
function CircuitMemory.process_tick(recovering)
  for key, record in pairs(storage.latch_rearm_jobs or {}) do
    if record.version ~= 3 then
      -- Saved by an earlier plugin version, possibly while its temporary rules were in place.
      local untouched = record.version == 2 and (record.stage == "preflight" or record.stage == "seed")
      for _, item in ipairs(record.items) do
        if untouched then item.outputs = item.captured_outputs
        elseif not item.parameters_restored then item.rules = item.captured_parameters end
      end
      record.version = 3
      if untouched then record.stage = "supply" else put_rules_back(record) end
    end
    local held = record.transfer_id and (storage.destination_holds or {})[record.transfer_id]
    if not held and not (recovering and record.stage == "supply") and game.tick >= (record.at_tick or 0) then
      local stage = record.stage
      local ok, err = pcall(STAGES[stage], record)
      if not ok then
        log("[CircuitMemory] " .. tostring(record.platform_name) .. " " .. stage .. " failed: " .. tostring(err))
        put_rules_back(record)
        if stage == "supply" then ArrivalWarnings.send(record.transfer_id, "circuit_memory") end
      end
      if record.stage == "done" then storage.latch_rearm_jobs[key] = nil end
    end
  end
end

return CircuitMemory
