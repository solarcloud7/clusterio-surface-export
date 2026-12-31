local Util = require("modules/surface_export/utils/util")
local InventoryScanner = require("modules/surface_export/export_scanners/inventory-scanner")
local MachineText = require("modules/surface_export/utils/machine-text")

local DeserializerItems = {}

local function safe_call(context, func)
  local ok, err = pcall(func)
  if not ok then
    log(string.format("[Deserializer Error] %s: %s", context, tostring(err)))
  end
  return ok
end

function DeserializerItems.new_item_state_session()
  return { applied = 0, declined = 0, failed = 0, logged = 0 }
end

function DeserializerItems.release_item_state_session(session)
  if session and session.scratch then
    Util.pcall_warn("[Deserializer] item-state scratch release", function()
      InventoryScanner.release_item_state_cache(session.scratch)
    end)
    session.scratch = false
  end
end

local function session_scratch(session)
  if session.scratch == nil then
    local ok, cache = pcall(InventoryScanner.new_item_state_cache)
    session.scratch = ok and cache or false
    if not ok then
      log(string.format("[Deserializer] item-state scratch unavailable (%s) — every export_string is declined; "
        .. "the plain stack is still placed", tostring(cache)))
    end
  end
  return session.scratch or nil
end

local function restore_item_scalar_properties(stack, item_data)
  if not stack or not stack.valid_for_read then return end

  if item_data.health and stack.health then
    stack.health = item_data.health
  end
  if item_data.durability and stack.durability then
    stack.durability = item_data.durability
  end
  if item_data.ammo and stack.ammo then
    stack.ammo = item_data.ammo
  end
  if item_data.spoil_percent and stack.spoil_percent then
    stack.spoil_percent = item_data.spoil_percent
  end
  if item_data.label and stack.is_item_with_label then
    -- An unlabelled stack reads nil, but the setter accepts only strings.
    if item_data.label.text ~= nil then stack.label = item_data.label.text end
    if item_data.label.color then
      stack.label_color = item_data.label.color
    end
    if item_data.label.allow_manual_change ~= nil then
      stack.allow_manual_label_change = item_data.label.allow_manual_change
    end
  end
  if item_data.custom_description and stack.custom_description then
    stack.custom_description = item_data.custom_description
  end
  if item_data.entity_data and stack.prototype.type == "item-with-entity-data" then
    local values = item_data.entity_data
    safe_call(string.format("item entity-data for %s", stack.name), function()
      for _, field in ipairs({ "entity_label", "entity_color", "entity_enable_logistics_while_moving", "entity_logistics_enabled",
        "entity_request_from_buffers", "entity_logistic_sections", "entity_driver_is_gunner", "entity_auto_target_with_gunner",
        "entity_auto_target_without_gunner" }) do
        if values[field] ~= nil then stack[field] = values[field] end
      end
    end)
  end
end

local function restore_export_string_with_session(stack, item, session)
  local name = stack.name
  local quality = (stack.quality and stack.quality.name) or Util.QUALITY_NORMAL
  local count = stack.count

  local scratch = session_scratch(session)
  local keeps, seen = false, "no scratch inventory"
  if scratch then
    keeps, seen = InventoryScanner.export_string_keeps_identity(scratch, name, quality, count, item.export_string)
  end
  if not keeps then
    session.declined = session.declined + 1
    restore_item_scalar_properties(stack, item)
    session.logged = session.logged + 1
    if session.logged <= 10 then
      log(string.format("[Deserializer] ITEM STATE DECLINED export_string for %s (%s) x%d: the scratch preflight "
        .. "read %s — the live stack keeps the plain item and its scalar properties, and was not written",
        name, quality, count, tostring(seen)))
    end
    return false
  end

  local ok, result = pcall(function() return stack.import_stack(item.export_string) end)
  if ok and result == 0 then
    -- The text of a blueprint leaves out whether its label may be changed by hand.
    restore_item_scalar_properties(stack, item)
    session.applied = session.applied + 1
    return true
  end
  session.failed = session.failed + 1
  session.logged = session.logged + 1
  if session.logged <= 10 then
    log(string.format("[Deserializer] ITEM STATE export_string WRITE FAILED for %s: %s", name,
      ok and ("import_stack returned " .. tostring(result)) or tostring(result)))
  end
  return false
end

local function restore_export_string_stack(stack, item, session)
  if not (stack and stack.valid_for_read) then
    log(string.format("[Deserializer] ITEM STATE export_string skipped for '%s': the plain stack did not take, "
      .. "so there is nothing to write the string onto", tostring(item.name)))
    return false
  end
  if session then return restore_export_string_with_session(stack, item, session) end

  local name = stack.name
  local transient = DeserializerItems.new_item_state_session()
  local ok, applied = pcall(restore_export_string_with_session, stack, item, transient)
  DeserializerItems.release_item_state_session(transient)
  if not ok then error(applied, 0) end
  if transient.declined + transient.failed > 0 then
    log(string.format("[Deserializer] ITEM STATE for %s on a restore with no session: declined %d failed %d — "
      .. "the guard ran, but these counts reach no import metrics",
      name, transient.declined, transient.failed))
  end
  return applied
end

local function place_plain_stack(stack, item)
  local stack_params = { name = item.name, count = item.count }
  if item.quality and item.quality ~= Util.QUALITY_NORMAL then
    stack_params.quality = item.quality
  end
  return pcall(function() stack.set_stack(stack_params) end)
end

function DeserializerItems.restore_item_properties(stack, item_data, item_state)
  if not stack or not stack.valid_for_read then return end

  restore_item_scalar_properties(stack, item_data)

  if item_data.grid then
    -- A new packed vehicle has no grid until one is made.
    local grid = stack.grid or (stack.prototype.type == "item-with-entity-data" and stack.create_grid())
    DeserializerItems.restore_equipment_grid(grid, item_data.grid, item_state)
  end
  if item_data.nested_inventory and stack.is_item_with_inventory then
    local sub_inventory = stack.get_inventory(defines.inventory.item_main)
    if sub_inventory and sub_inventory.valid then
      DeserializerItems.restore_nested_inventory(sub_inventory, item_data.nested_inventory, item_state)
    end
  end
end

-- Every placed item is read back whole. One that lost anything counts as failed, which refuses the transfer.
local function restore_placed_stack(stack, item, item_state)
  if not InventoryScanner.has_state(item) or not stack or not stack.valid_for_read then return true end
  local session = item_state or DeserializerItems.new_item_state_session()
  local before = session.declined + session.failed
  local restore = item.export_string and restore_export_string_stack or DeserializerItems.restore_item_properties
  local ok, err = pcall(function()
    restore(stack, item, session)
    if session.declined + session.failed == before then InventoryScanner.verify_item_state(stack, item) end
  end)
  if not ok then
    session.failed = session.failed + 1
    session.logged = session.logged + 1
    if session.logged <= 10 then log("[Deserializer] ITEM STATE of " .. stack.name .. " differs: " .. tostring(err)) end
  end
  local complete = session.declined + session.failed == before
  if not item_state then DeserializerItems.release_item_state_session(session) end
  return complete, err or "its contents were declined"
end

function DeserializerItems.place_stack(stack, item, item_state)
  if not stack or stack.valid_for_read then return false, "the slot is occupied" end
  local placed_ok, placed_err = place_plain_stack(stack, item)
  if not placed_ok then return false, placed_err end
  if not (stack.valid_for_read and stack.name == item.name and stack.count == item.count) then
    if stack.valid_for_read then stack.clear() end
    return false, "the slot did not take the whole stack"
  end
  local restored, restore_err = restore_placed_stack(stack, item, item_state)
  if restored then return true end
  stack.clear()
  if stack.valid_for_read then
    log(string.format("[Deserializer] '%s' could not be fully restored and its stack could not be removed; keeping it: %s",
      tostring(item.name), tostring(restore_err)))
    return true
  end
  return false, "properties could not be restored: " .. tostring(restore_err), true
end

-- The game refuses every script write to a machine's dump slots (insert and set_stack, with or without a
-- recipe). Their contents go back into the slots the machine does take them in: the product slots of its
-- recipe, then its ingredient slots. A machine whose circuit took its recipe away has neither, so it gets
-- a recipe that holds the items. Its circuit control is written back after validation and decides again,
-- and the game then moves the items wherever that decision puts them, as it did on the source.
-- What no slot of the machine takes is surplus (owner decision): it is logged, recorded with the machine
-- under dump_items, and the import takes it out of the expected totals.
local function dump_recipes_for(entity, items)
  local machine_categories = entity.prototype.crafting_categories or {}
  local found, order, counted = {}, {}, {}
  for _, item in ipairs(items) do
    if not counted[item.name] then
      counted[item.name] = {}
      for _, filter in ipairs({ "has-product-item", "has-ingredient-item" }) do
        local recipes = prototypes.get_recipe_filtered({
          { filter = filter, elem_filters = { { filter = "name", name = item.name } } },
        })
        for name, recipe in pairs(recipes) do
          local craftable = false
          for _, category in pairs(recipe.categories) do
            if machine_categories[category] then craftable = true end
          end
          local force_recipe = entity.force.recipes[name]
          if craftable and force_recipe and force_recipe.enabled and not counted[item.name][name] then
            counted[item.name][name] = true
            if not found[name] then
              found[name] = { name = name, holds = 0, slots = #recipe.products + #recipe.ingredients }
              order[#order + 1] = found[name]
            end
            found[name].holds = found[name].holds + 1
          end
        end
      end
    end
  end
  table.sort(order, function(a, b)
    if a.holds ~= b.holds then return a.holds > b.holds end
    if a.slots ~= b.slots then return a.slots < b.slots end
    return a.name < b.name
  end)
  return order
end

-- What fit nowhere. Only the first 50 are listed one by one.
local function record_overflow(losses, entity, item, placed, slot)
  local quality, lost = item.quality or Util.QUALITY_NORMAL, item.count - placed
  local key = Util.make_quality_key(item.name, quality)
  losses.items[key] = (losses.items[key] or 0) + lost
  losses.total = losses.total + lost
  if #losses.entities < 50 then
    table.insert(losses.entities, { name = entity.name, position = entity.position, item = item.name,
      quality = quality, lost = lost, actual = placed, expected = item.count, slot = slot })
  end
  return key
end

local function restore_dump_items(entity, entity_data, inv_data, overflow_losses, item_state)
  local where = string.format("%s at (%s, %s)", entity.name, tostring(entity.position.x), tostring(entity.position.y))
  local recipe_set
  local control = entity_data.control_behavior
  if not entity.get_recipe() and control and control.circuit_set_recipe then
    local first = inv_data.items[1]
    local quality = first and first.quality ~= Util.QUALITY_NORMAL and first.quality or nil
    for _, candidate in ipairs(dump_recipes_for(entity, inv_data.items)) do
      local set_ok, set_err = pcall(entity.set_recipe, candidate.name, quality)
      if not set_ok then
        log(string.format("[Import] %s: recipe %s could not be set for its dump leftovers: %s",
          where, candidate.name, tostring(set_err)))
      end
      local now = entity.get_recipe()
      if now and now.name == candidate.name then
        recipe_set = candidate.name
        break
      end
    end
  end

  for _, item in ipairs(inv_data.items) do
    local placed = 0
    -- Such an item needs a slot of its own, where what it holds can be put back and read again.
    local whole = item.export_string or item.grid or item.label or item.custom_description or item.nested_inventory or item.entity_data
    for _, inv_name in ipairs({ "crafter_output", "crafter_input" }) do
      local inventory = entity.get_inventory(defines.inventory[inv_name])
      if inventory and whole then
        -- The machine itself refuses the slots of its other ingredients.
        for i = 1, #inventory do
          if placed == 0 and DeserializerItems.place_stack(inventory[i], item, item_state) then placed = item.count end
        end
      elseif inventory and not whole and placed < item.count then
        -- A leftover can join a stack that is already there, so its state goes in with it.
        local ok, inserted = pcall(inventory.insert, { name = item.name, count = item.count - placed, quality = item.quality,
          health = item.health, durability = item.durability, ammo = item.ammo, spoil_percent = item.spoil_percent })
        if not ok then
          log(string.format("[Import] %s: %s refused %s from its dump slots: %s",
            where, inv_name, item.name, tostring(inserted)))
        elseif type(inserted) == "number" and inserted > 0 then
          placed = placed + inserted
        end
      end
    end
    if placed > 0 then
      log(string.format("[Import] %s: %d %s from its dump slots put in its recipe slots%s",
        where, placed, item.name,
        recipe_set and string.format(" (recipe %s set for them; its circuit decides again once it runs)", recipe_set) or ""))
    end
    if placed < item.count then
      local lost = item.count - placed
      log(string.format("[Import] %s: %d of %d %s from its dump slots fit no slot of the machine; "
        .. "left behind as surplus and not counted", where, lost, item.count, item.name))
      if overflow_losses then
        local key = record_overflow(overflow_losses, entity, item, placed, "assembling_machine_dump")
        overflow_losses.dump_items = overflow_losses.dump_items or {}
        overflow_losses.dump_items[key] = (overflow_losses.dump_items[key] or 0) + lost
      end
    end
  end
end

-- A recycler can hold more of a product than one slot takes from a script. The rest goes into its free slots.
local function place_rest(inventory, item, placed, item_state)
  for i = 1, #inventory do
    if placed >= item.count then break end
    local slot = inventory[i]
    if not slot.valid_for_read then
      local part = {}
      for key, value in pairs(item) do part[key] = value end
      part.count = item.count - placed
      if place_plain_stack(slot, part) and slot.valid_for_read then
        restore_placed_stack(slot, part, item_state)
        placed = placed + slot.count
      end
    end
  end
  return placed
end

function DeserializerItems.restore_inventories(entity, entity_data, overflow_losses, item_state)
  if not entity.valid or not entity_data.specific_data or entity_data.specific_data.inventories == nil then
    return
  end

  local sorted_inventories = {}
  for _, inv_data in ipairs(entity_data.specific_data.inventories) do
    if inv_data.type == "crafter_modules" then
      table.insert(sorted_inventories, 1, inv_data)
    else
      table.insert(sorted_inventories, inv_data)
    end
  end
  local dump_data
  for _, inv_data in ipairs(sorted_inventories) do
    if inv_data.type == "assembling_machine_dump" and entity.type == "assembling-machine" then
      dump_data = inv_data
      goto continue
    end
    local inv_index = defines.inventory[inv_data.type]
    if not inv_index then
      log(string.format("[FactorioSurfaceExport] Warning: Unknown inventory type '%s' for entity %s", inv_data.type, entity.name))
      goto continue
    end

    local inventory = entity.get_inventory(inv_index)

    if inventory then
      inventory.clear()
      local recycled = entity.type == "furnace" and inv_index == defines.inventory.crafter_output
      local function partial(item, count)
        log(string.format("[FactorioSurfaceExport] Warning: set_stack partial for slot %d: %d/%d of %s into %s",
          item.slot, count, item.count, item.name, entity.name))
        if overflow_losses then record_overflow(overflow_losses, entity, item, count) end
      end
      local rests = {}

      for _, item in ipairs(inv_data.items) do
        if item.export_string then
          local slot_index = nil
          if item.slot and item.slot <= #inventory and not inventory[item.slot].valid_for_read then
            slot_index = item.slot
          else
            for i = 1, #inventory do
              if not inventory[i].valid_for_read then
                slot_index = i
                break
              end
            end
          end

          if slot_index then
            local stack = inventory[slot_index]
            local placed_ok, placed_err = place_plain_stack(stack, item)
            if not placed_ok then
              log(string.format("[FactorioSurfaceExport] Warning: Skipped unknown item '%s' for %s (mod missing?): "
                .. "%s — its export_string is dropped with it, and the absent item fails the census",
                item.name, entity.name, tostring(placed_err)))
            else
              restore_placed_stack(stack, item, item_state)
            end
          else
            log(string.format("[Deserializer] No free slot in %s for '%s' — the item is dropped and the absent "
              .. "item fails the census", entity.name, tostring(item.name)))
          end
        else
          local stack_params = {
            name = item.name,
            count = item.count
          }
          if item.quality and item.quality ~= Util.QUALITY_NORMAL then
            stack_params.quality = item.quality
          end

          local ok, err = pcall(function()
            -- A furnace can buffer more than one ordinary stack in its single input slot.
            -- set_stack clips the buffer to the item stack size before cargo validation.
            local buffer = entity.type == "furnace" and inv_index == defines.inventory.crafter_input and #inventory == 1
            if buffer or not item.slot or item.slot > #inventory then return inventory.insert(stack_params) end
            inventory[item.slot].set_stack(stack_params)
          end)

          if not ok then
            log(string.format("[FactorioSurfaceExport] Warning: Skipped unknown item '%s' for %s (mod missing?): %s",
              item.name, entity.name, tostring(err)))
          elseif item.slot and item.slot <= #inventory then
            local slot = inventory[item.slot]
            if slot.valid_for_read then
              restore_placed_stack(slot, item, item_state)
            end
            local count = slot.valid_for_read and slot.count or 0
            if count < item.count then
              if recycled then rests[#rests + 1] = { item = item, placed = count } else partial(item, count) end
            end
          else
            local inserted = err
            if type(inserted) == "number" and inserted < item.count then
              log(string.format("[FactorioSurfaceExport] Warning: Only inserted %d/%d of %s into %s",
                inserted, item.count, item.name, entity.name))
            end

            if inserted > 0 then
              local inserted_stack = inventory.find_item_stack(item.name)
              restore_placed_stack(inserted_stack, item, item_state)
            end
          end
        end
      end
      -- Only now is it known which slots stay free.
      for _, rest in ipairs(rests) do
        local count = place_rest(inventory, rest.item, rest.placed, item_state)
        if count < rest.item.count then partial(rest.item, count) end
      end
      -- Slots behind the limit may be filled, so it comes last.
      if inv_data.bar then
        safe_call(string.format("inventory limit of %s", entity.name), function() inventory.set_bar(inv_data.bar) end)
      end
    end
    ::continue::
  end
  if dump_data then
    restore_dump_items(entity, entity_data, dump_data, overflow_losses, item_state)
  end
end

function DeserializerItems.restore_equipment_grid(grid, grid_data, item_state)
  if not grid or not grid.valid then
    return
  end

  grid.clear()

  local equipment_list = grid_data.equipment or grid_data

  for _, equip_data in ipairs(equipment_list) do
    local equipment = grid.put({
      name = equip_data.ghost_name or equip_data.name,
      position = equip_data.position,
      quality = equip_data.quality,
      ghost = equip_data.ghost_name ~= nil
    })
    if equipment and equip_data.to_be_removed then grid.order_removal(equipment) end

    if equipment then
      -- Only mods and scripts set these. The energy below has to fit the buffer.
      for field, value in pairs(equip_data.power or {}) do
        safe_call(string.format("equipment %s for %s", field, tostring(equip_data.name)), function() equipment[field] = value end)
      end

      if equip_data.energy then
        safe_call(string.format("equipment energy for %s", tostring(equip_data.name)),
          function() equipment.energy = equip_data.energy end)
      end

      if equip_data.shield then
        safe_call(string.format("equipment shield for %s", tostring(equip_data.name)),
          function() equipment.shield = equip_data.shield end)
      end

      if equip_data.burner and equipment.burner then
        local burner = equipment.burner

        local eq_burning = equip_data.burner.currently_burning
        if eq_burning then
          local fuel_name = type(eq_burning) == "table" and eq_burning.name or eq_burning
          local fuel_quality = (type(eq_burning) == "table" and eq_burning.quality) or Util.QUALITY_NORMAL
          if fuel_name and prototypes.item[fuel_name] then
            safe_call(string.format("equipment burner currently_burning for %s", tostring(equip_data.name)),
              function() burner.currently_burning = { name = fuel_name, quality = fuel_quality } end)
          elseif fuel_name then
            log(string.format("[Deserializer] Skipped equipment burner currently_burning '%s' for %s (unknown item, mod missing?)",
              tostring(fuel_name), tostring(equip_data.name)))
          end
        end

        if equip_data.burner.remaining_burning_fuel then
          safe_call(string.format("equipment burner remaining_burning_fuel for %s", tostring(equip_data.name)),
            function() burner.remaining_burning_fuel = equip_data.burner.remaining_burning_fuel end)
        end

        if equip_data.burner.inventory and burner.inventory and burner.inventory.valid then
          DeserializerItems.restore_nested_inventory(burner.inventory, equip_data.burner.inventory, item_state)
        end

        if equip_data.burner.burnt_result_inventory and burner.burnt_result_inventory and burner.burnt_result_inventory.valid then
          DeserializerItems.restore_nested_inventory(burner.burnt_result_inventory, equip_data.burner.burnt_result_inventory, item_state)
        end
      end
    end
  end
  if grid_data.inhibit_movement_bonus ~= nil then grid.inhibit_movement_bonus = grid_data.inhibit_movement_bonus end
end

function DeserializerItems.restore_nested_inventory(inventory, items_data, item_state)
  if not inventory or not inventory.valid or not items_data then
    return
  end

  inventory.clear()

  -- Each item gets its own slot, so two of the same kind keep their own contents.
  for _, item in ipairs(items_data) do
    local stack = inventory.find_empty_stack()
    local placed_ok, placed_err = false, "no free slot"
    if stack then placed_ok, placed_err = place_plain_stack(stack, item) end
    if not placed_ok then
      log(string.format("[Deserializer] Failed to place nested item '%s' x%d: %s",
        tostring(item.name), item.count or 0, tostring(placed_err)))
    elseif item.export_string then
      restore_export_string_stack(stack, item, item_state)
    else
      DeserializerItems.restore_item_properties(stack, item, item_state)
    end
  end
end

function DeserializerItems.create_ground_item(surface, item_data)
  local stack = { name = item_data.name, count = item_data.count, quality = item_data.quality }
  local function create(position, attempt)
    local ok, entity = pcall(function()
      return surface.create_entity({ name = "item-on-ground", position = position, stack = stack })
    end)
    if ok then return entity and entity.valid and entity or nil end
    log(string.format("[Deserializer] create_ground_item '%s' x%s errored on %s: %s",
      tostring(item_data.name), tostring(item_data.count), attempt, tostring(entity)))
  end
  local entity = create(item_data.position, "first attempt")
  if not entity then
    -- The game puts no new item exactly where another one lies, but it can be moved there.
    local pos = surface.find_non_colliding_position("item-on-ground", item_data.position, 8, 0.25)
    entity = pos and create(pos, "retry")
    if entity then
      log(string.format("[Deserializer] No room for %s. Placed next to it and moved there", MachineText.name(item_data)))
      entity.teleport(item_data.position)
    end
  end
  if not (entity and entity.valid) then return nil end

  local complete, err = restore_placed_stack(entity.stack, item_data)
  if complete then return entity end
  -- The caller counts it as lost, which refuses the transfer.
  log(string.format("[Deserializer] ground item '%s' could not be fully restored: %s",
    tostring(item_data.name), tostring(err)))
  entity.destroy()
  return nil
end

return DeserializerItems
