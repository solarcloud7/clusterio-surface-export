local Util = require("modules/surface_export/utils/util")
local FluidRegistry = require("modules/surface_export/export_scanners/fluid-registry")
local GameUtils = require("modules/surface_export/utils/game-utils")

local InventoryScanner = {}

InventoryScanner.fluid_registry = nil

local IDENTITY_FIELDS = { name = true, count = true, quality = true }

local OPTIONAL_READS = { "health", "durability", "ammo", "spoil_percent", "custom_description", "grid" }
-- Everything extract_item_properties can record beside the name, count and quality.
local STATE_FIELDS = { "health", "durability", "ammo", "spoil_percent", "custom_description", "grid",
  "label", "nested_inventory", "entity_data", "export_string" }
local item_kinds = {}

local function read_attribute(stack, key)
  return stack[key]
end

local function item_kind(stack)
  local kind = item_kinds[stack.name]
  if kind then return kind end
  kind = {
    exportable = stack.is_blueprint or stack.is_blueprint_book or stack.is_upgrade_item
      or stack.is_deconstruction_item or stack.is_item_with_tags,
    labelled = stack.is_item_with_label,
    with_inventory = stack.is_item_with_inventory,
    with_entity_data = stack.prototype.type == "item-with-entity-data",
    ammo = stack.prototype.type == "ammo",
  }
  item_kinds[stack.name] = kind
  return kind
end

function InventoryScanner.forget_item_kinds()
  item_kinds = {}
end

local function extract_item_properties(stack)
  local item_entry = {
    name = stack.name,
    count = stack.count,
    quality = (stack.quality and stack.quality.name) or Util.QUALITY_NORMAL
  }
  local kind = item_kind(stack)

  if kind.exportable then
    item_entry.export_string = stack.export_stack()
    assert(type(item_entry.export_string) == "string", "Unreadable item export for " .. stack.name)
  end

  for _, key in ipairs(OPTIONAL_READS) do
    if key == "ammo" and kind.ammo then
      local rounds = stack.ammo
      assert(type(rounds) == "number", "Unreadable ammunition on " .. stack.name)
      item_entry.ammo = rounds
    else
      -- Optional members may throw on inapplicable stacks. Never cache a failed read.
      local read_success, value = pcall(read_attribute, stack, key)
      if not read_success then
        if key == "health" or key == "grid" or key == "spoil_percent"
            or (key == "custom_description" and stack.is_item_with_tags)
            or (key == "durability" and (stack.prototype.type == "repair-tool" or stack.prototype.type == "tool")) then
          error("Unreadable " .. key .. " on " .. stack.name .. ": " .. tostring(value))
        end
      elseif key == "grid" then
        if value and value.equipment then
          item_entry.grid = InventoryScanner.extract_equipment_grid(value)
        end
      elseif value then
        item_entry[key] = value
      end
    end
  end

  if kind.labelled then
    local label_success, label_data = pcall(function()
      return {
        text = stack.label,
        color = stack.label_color,
        allow_manual_change = stack.allow_manual_label_change
      }
    end)
    if not label_success then error("Unreadable label on " .. stack.name .. ": " .. tostring(label_data)) end
    if label_success and label_data then
      item_entry.label = label_data
    end
  end

  if kind.with_inventory then
    local sub_inventory = stack.get_inventory(defines.inventory.item_main)
    if sub_inventory and sub_inventory.valid then
      item_entry.nested_inventory = InventoryScanner.extract_nested_inventory(sub_inventory)
    end
  end

  if kind.with_entity_data then
    local entity_data_ok, entity_data_values = pcall(function()
      return {
        entity_label = stack.entity_label,
        entity_color = stack.entity_color,
        entity_enable_logistics_while_moving = stack.entity_enable_logistics_while_moving,
        entity_logistic_sections = stack.entity_logistic_sections,
        entity_logistics_enabled = stack.entity_logistics_enabled,
        entity_request_from_buffers = stack.entity_request_from_buffers,
        entity_driver_is_gunner = stack.entity_driver_is_gunner,
        entity_auto_target_with_gunner = stack.entity_auto_target_with_gunner,
        entity_auto_target_without_gunner = stack.entity_auto_target_without_gunner,
      }
    end)
    if entity_data_ok then
      item_entry.entity_data = entity_data_values
    else
      error("Unreadable packed entity data on " .. stack.name .. ": " .. tostring(entity_data_values))
    end
  end

  return item_entry
end

InventoryScanner.extract_item_properties = extract_item_properties

-- What the game makes of a blueprint's text. It adds an empty request section beside one that is switched off.
local function pasted_text(name, text)
  local inventory = game.create_inventory(1)
  inventory[1].set_stack({ name = name })
  local pasted = inventory[1].import_stack(text) == 0 and inventory[1].valid_for_read and inventory[1].export_stack()
  inventory.destroy()
  return pasted
end

-- Allows only what the game itself changes when a value is written.
function InventoryScanner.same_reading(item, field, wanted, seen)
  if wanted == seen then return true end
  if type(wanted) ~= type(seen) then return false end
  if field == "spoil_percent" then
    -- Factorio stores spoilage as a tick, so a written share can read back one tick later.
    return math.abs(wanted - seen) * prototypes.item[item.name].get_spoil_ticks(item.quality) < 1.01
  end
  return field == "export_string" and pasted_text(item.name, wanted) == seen
end

-- A named request list shows the destination's own entries (owner decision 2026-12-21).
function InventoryScanner.shares_list(a, b)
  return type(a.group) == "string" and a.group ~= "" and a.group == b.group
end

-- Player gear saved by a published version can still wait for its owner. It lacks these readings.
local ADDED_SINCE_2_0 = { inhibit_movement_bonus = true, entity_driver_is_gunner = true,
  entity_auto_target_with_gunner = true, entity_auto_target_without_gunner = true }

local function values_equal(a, b)
  if a == b then return true end
  if type(a) ~= "table" or type(b) ~= "table" then return false end
  local shared = InventoryScanner.shares_list(a, b)
  for key, value in pairs(a) do
    if not (shared and key == "filters") and not InventoryScanner.same_reading(a, key, value, b[key])
        and not values_equal(value, b[key]) then return false end
  end
  for key in pairs(b) do
    if a[key] == nil and not ADDED_SINCE_2_0[key] then return false end
  end
  return true
end

function InventoryScanner.has_state(item)
  for _, field in ipairs(STATE_FIELDS) do
    if item[field] ~= nil and not (field == "health" and item.health == 1) then return true end
  end
  return false
end

function InventoryScanner.verify_item_state(stack, expected)
  local actual = extract_item_properties(stack)
  for _, field in ipairs(STATE_FIELDS) do
    local value, seen = expected[field], actual[field]
    -- A belt's record has no name of its own.
    if value ~= nil and not InventoryScanner.same_reading(actual, field, value, seen) and not values_equal(value, seen) then
      error("Placed stack readback differs for " .. stack.name .. "." .. field)
    end
  end
end

function InventoryScanner.new_item_state_cache()
  return { inventory = game.create_inventory(1), defaults = {} }
end

function InventoryScanner.release_item_state_cache(cache)
  if cache and cache.inventory and cache.inventory.valid then
    cache.inventory.destroy()
  end
end

function InventoryScanner.export_string_keeps_identity(scratch, name, quality, count, export_string)
  if not (scratch and scratch.inventory and scratch.inventory.valid) then
    return false, "no scratch inventory"
  end
  local slot = scratch.inventory[1]
  local wanted_quality = quality or Util.QUALITY_NORMAL
  local set_ok, set_error = pcall(function()
    slot.clear()
    slot.set_stack({ name = name, quality = wanted_quality, count = count })
  end)
  if not set_ok then return false, tostring(set_error) end
  if not slot.valid_for_read then return false, "scratch stack did not take" end

  local import_ok, import_result = pcall(function() return slot.import_stack(export_string) end)
  if not import_ok then
    Util.pcall_warn("[InventoryScanner] scratch clear", function() slot.clear() end)
    return false, tostring(import_result)
  end

  local seen = "empty"
  local keeps = false
  if slot.valid_for_read then
    local seen_quality = (slot.quality and slot.quality.name) or Util.QUALITY_NORMAL
    seen = string.format("%s (%s) x%d, import_stack returned %s", slot.name, seen_quality, slot.count,
      tostring(import_result))
    keeps = import_result == 0
      and slot.name == name and seen_quality == wanted_quality and slot.count == count
  end
  Util.pcall_warn("[InventoryScanner] scratch clear", function() slot.clear() end)
  return keeps, seen
end

local function default_properties(cache, name, quality)
  local key = name .. "\0" .. quality
  local cached = cache.defaults[key]
  if cached ~= nil then
    return cached or nil
  end

  local slot = cache.inventory[1]
  local set_success, set_error = pcall(function()
    slot.set_stack({ name = name, quality = quality, count = 1 })
  end)
  if not set_success then
    log(string.format(
      "[inventory-scanner] fresh-default stack for %s (%s) failed: %s — every property of that item is captured",
      name, quality, tostring(set_error)))
  end

  local defaults = false
  if set_success and slot.valid_for_read then
    defaults = extract_item_properties(slot)
    slot.clear()
  end
  cache.defaults[key] = defaults
  return defaults or nil
end

function InventoryScanner.capture_item_state(stack, cache)
  local quality = (stack.quality and stack.quality.name) or Util.QUALITY_NORMAL
  local defaults = default_properties(cache, stack.name, quality)
  local actual = extract_item_properties(stack)

  local state = nil
  for key, value in pairs(actual) do
    if not IDENTITY_FIELDS[key] and not values_equal(value, defaults and defaults[key]) then
      state = state or {}
      state[key] = value
    end
  end
  return state
end

function InventoryScanner.extract_all_inventories(entity)
  if not entity or not entity.valid then
    return {}
  end

  local inventories = {}
  local visited_inventories = {}

  local max_inv_index = entity.get_max_inventory_index()
  
  for inv_index = 1, max_inv_index do
    local inventory = entity.get_inventory(inv_index)

    local limit = inventory and inventory.valid and GameUtils.read_limit(inventory)
    if inventory and inventory.valid and (limit or not inventory.is_empty()) then
      if not visited_inventories[inventory] then
        visited_inventories[inventory] = true

        local inv_type_name = entity.get_inventory_name(inv_index)

        local inv_data = {
          type = inv_type_name,
          bar = limit or nil,
          items = {}
        }

        for i = 1, #inventory do
          local stack = inventory[i]
          if stack and stack.valid_for_read then
              local item_entry = extract_item_properties(stack)
              item_entry.slot = i
              table.insert(inv_data.items, item_entry)
          end
        end

        if #inv_data.items > 0 or inv_data.bar then
          table.insert(inventories, inv_data)
        end
      end
    end
  end

  return inventories
end

function InventoryScanner.extract_equipment_grid(grid)
  if not grid or not grid.valid then
    return {}
  end

  local equipment = {}

  for _, equip in ipairs(grid.equipment) do
    local equip_data = {
      name = equip.name,
      position = equip.position,
      energy = equip.energy,
      shield = (equip.max_shield and equip.max_shield > 0) and equip.shield or nil,
      ghost_name = equip.type == "equipment-ghost" and equip.ghost_name or nil,
      to_be_removed = equip.to_be_removed or nil,
      quality = equip.quality and equip.quality.name or Util.QUALITY_NORMAL
    }
    if equip.type == "electric-energy-interface-equipment" then
      equip_data.power = {electric_buffer_size = equip.electric_buffer_size,
        power_production = equip.power_production, power_usage = equip.power_usage}
    end

    if equip.burner then
      local burner = equip.burner
      local eq_burning = burner.currently_burning
      local eq_burning_name = eq_burning and eq_burning.name or nil
      if eq_burning_name ~= nil and type(eq_burning_name) ~= "string" then eq_burning_name = eq_burning_name.name end
      local eq_burning_quality = eq_burning and eq_burning.quality or nil
      if eq_burning_quality ~= nil and type(eq_burning_quality) ~= "string" then eq_burning_quality = eq_burning_quality.name end
      equip_data.burner = {
        currently_burning = eq_burning_name and {
          name = eq_burning_name,
          quality = eq_burning_quality or Util.QUALITY_NORMAL
        } or nil,
        remaining_burning_fuel = burner.remaining_burning_fuel
      }
      
      if burner.inventory and burner.inventory.valid then
        equip_data.burner.inventory = InventoryScanner.extract_nested_inventory(burner.inventory)
      end
      
      if burner.burnt_result_inventory and burner.burnt_result_inventory.valid then
        equip_data.burner.burnt_result_inventory = InventoryScanner.extract_nested_inventory(burner.burnt_result_inventory)
      end
    end
    
    table.insert(equipment, equip_data)
  end

  return {
    equipment = equipment,
    inhibit_movement_bonus = grid.inhibit_movement_bonus,
  }
end

function InventoryScanner.extract_nested_inventory(inventory)
  if not inventory or not inventory.valid then
    return {}
  end

  local items = {}

  for i = 1, #inventory do
    local stack = inventory[i]
    if stack and stack.valid_for_read then
      local item_entry = extract_item_properties(stack)
      table.insert(items, item_entry)
    end
  end

  return items
end

function InventoryScanner.extract_belt_items(entity)
  if not entity or not entity.valid then
    return {}
  end

  local lines = {}

  local max_lines = entity.get_max_transport_line_index()
  for line_index = 1, max_lines do
    local line = entity.get_transport_line(line_index)
    if line and line.valid then
      local detailed = line.get_detailed_contents()
      local items = {}
      for _, item_data in ipairs(detailed) do
        local stack = item_data.stack
        if stack and stack.valid_for_read then
          table.insert(items, {
            name = stack.name,
            count = stack.count,
            quality = stack.quality and stack.quality.name or Util.QUALITY_NORMAL
          })
        end
      end
      if #items > 0 then
        table.insert(lines, { line = line_index, items = items })
      end
    end
  end

  return lines
end

function InventoryScanner.extract_inserter_held_item(entity)
  if not entity or not entity.valid then
    return nil
  end

  local held_stack = entity.held_stack
  if held_stack and held_stack.valid_for_read then
    return extract_item_properties(held_stack)
  end

  return nil
end

function InventoryScanner.extract_fluidboxes(entity)
  if not entity or not entity.valid then
    return nil
  end
  local registry = InventoryScanner.fluid_registry
  if not registry then
    error("[InventoryScanner] fluid capture without an armed FluidRegistry (single-discipline violation)")
  end
  return FluidRegistry.capture_entity(registry, entity)
end


return InventoryScanner
