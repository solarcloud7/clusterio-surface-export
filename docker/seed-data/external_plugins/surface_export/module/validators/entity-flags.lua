local GameUtils = require("modules/surface_export/utils/game-utils")
local check_hand = require("modules/surface_export/validators/inserter-hand")
local LogisticRequests = require("modules/surface_export/validators/logistic-requests")
local by_type = {}
for field, kind in pairs(require("modules/surface_export/core/entity-flags")) do
  by_type[kind] = by_type[kind] or {}
  table.insert(by_type[kind], field)
end
for _, fields in pairs(by_type) do table.sort(fields) end
local EntityFlags = {}

-- Read back from the engine independently of safe_get and the setter. A required
-- false must survive both boundaries, even when every cargo count matches.
local function compare(entity, record, field, source, capture)
  local label = string.format("LuaEntity.%s on %s #%s", field, tostring(record.name), tostring(record.entity_id))
  local data = record.specific_data
  if type(data) ~= "table" or type(data[field]) ~= "boolean" then
    return label .. " is unknown in the payload", true
  end
  if not (entity and entity.valid) or entity.type ~= record.type then
    return label .. " has no matching live entity", true
  end
  if not capture then
    if type(source) ~= "table" or type(source[field]) ~= "boolean" then
      return label .. " has no independent source reading. Update both servers and export again.", true
    end
    if source[field] ~= data[field] then
      return label .. " changed between source measurement and import", false
    end
  end
  local ok, actual = pcall(function() return entity[field] end)
  if not ok or type(actual) ~= "boolean" then
    local detail = label .. " could not be read: " .. tostring(actual)
    log("[Transfer] " .. detail)
    return detail, true
  end
  if actual ~= data[field] then
    return label .. " differs: payload=" .. tostring(data[field]) .. " live=" .. tostring(actual), false
  end
  if capture then source[field] = actual end
end

-- Read both worlds from the same live slot API. Do not infer rounds from stack
-- counts or assume the serializer included every occupied magazine slot.
local function read_magazines(entity)
  local inv = entity.get_inventory(defines.inventory.chest)
  assert(inv and inv.valid, "unreadable chest")
  local slots = {}
  for i = 1, #inv do
    local stack = inv[i]
    if stack.valid_for_read and stack.name == "firearm-magazine" then
      local rounds = stack.ammo
      assert(type(rounds) == "number", "missing rounds in slot " .. i)
      slots["slot_" .. i] = { ammo = rounds, quality = stack.quality.name, count = stack.count }
    end
  end
  return slots
end

local function check_magazines(entity, record, source, capture)
  local ok, live = pcall(read_magazines, entity)
  if not ok then return "LuaItemStack.ammo unreadable: " .. tostring(live), true end
  local payload = {}
  for _, inventory in ipairs(record.specific_data and record.specific_data.inventories or {}) do
    for _, stack in ipairs(inventory.items or {}) do
      if stack.name == "firearm-magazine" then
        local key = "slot_" .. tostring(stack.slot)
        if not stack.slot or payload[key] or type(stack.ammo) ~= "number" then
          return "LuaItemStack.ammo missing or ambiguous in payload", true
        end
        payload[key] = stack
      end
    end
  end
  if capture then source.magazines = live end
  if not source or type(source.magazines) ~= "table" then return "Missing source magazine readings", true end
  for key, item in pairs(source.magazines) do
    local actual, saved = live[key], payload[key]
    if not actual or not saved then return "Missing magazine " .. key, true end
    for _, field in ipairs({"quality", "count", "ammo"}) do
      if item[field] == nil or saved[field] ~= item[field] then
        return "Magazine " .. key .. " " .. field .. " differs from source in payload", item[field] == nil
      end
      if actual[field] ~= item[field] then
        return "LuaItemStack." .. field .. " " .. key .. " differs: payload=" .. tostring(item[field])
          .. " live=" .. tostring(actual[field]), false
      end
    end
  end
  for key in pairs(live) do if not source.magazines[key] then return "Unmeasured magazine " .. key, true end end
  for key in pairs(payload) do if not source.magazines[key] then return "Unexpected magazine " .. key, true end end
end

-- The restore writes insert_plan. Read the requests the engine actually exposes
-- on this ghost, independently of the writable plan and of other ghosts.
local function valid_request(item)
  return type(item) == "table" and type(item.name) == "string" and type(item.quality) == "string"
    and type(item.count) == "number" and item.count > 0 and item.count % 1 == 0
end

local function read_ghost(entity)
  local items = {}
  for _, item in pairs(entity.item_requests) do
    local quality = item.quality
    if type(quality) ~= "string" then quality = quality.name end
    local row = { name = item.name, quality = quality, count = item.count }
    assert(valid_request(row), "invalid request")
    items[#items + 1] = row
  end
  table.sort(items, function(a, b)
    if a.name ~= b.name then return a.name < b.name end
    if a.quality ~= b.quality then return a.quality < b.quality end
    return a.count < b.count
  end)
  -- Match the position precision used when placing an exported entity.
  local pos = GameUtils.round_position(entity.position, 2)
  return { name = entity.ghost_name, x = pos.x, y = pos.y, plan = #entity.insert_plan, requests = items, size = #items }
end

local function check_ghost(entity, record, source, capture)
  local label = "LuaEntity.item_requests on entity-ghost #" .. tostring(record.entity_id)
  if not (entity and entity.valid and entity.type == "entity-ghost" and record.type == entity.type) then
    return label .. " has no matching live ghost", true
  end
  local ok, live = pcall(read_ghost, entity)
  if not ok then return label .. " unreadable: " .. tostring(live), true end
  local data = record.specific_data
  if type(data) ~= "table" or type(data.ghost_name) ~= "string" or type(live.name) ~= "string" then
    return label .. " missing ghost identity", true
  end
  if capture then source.ghost = live end
  local original = type(source) == "table" and source.ghost
  if type(original) ~= "table" or type(original.name) ~= "string" or type(original.plan) ~= "number"
      or type(original.x) ~= "number" or type(original.y) ~= "number"
      or type(original.requests) ~= "table" or original.size ~= table_size(original.requests) then
    return label .. " missing source reading", true
  end
  for i = 1, original.size do
    if not valid_request(original.requests[i]) then return label .. " incomplete source request", true end
  end
  if data.ghost_name ~= original.name or live.name ~= original.name or live.x ~= original.x or live.y ~= original.y then
    return label .. " changed ghost or position", false
  end
  if live.size ~= original.size then
    return label .. " differs: source=" .. original.size .. " live=" .. live.size, false
  end
  for i, item in ipairs(live.requests) do
    local wanted = original.requests[i]
    if item.name ~= wanted.name or item.quality ~= wanted.quality or item.count ~= wanted.count then
      return label .. " differs for " .. wanted.name .. "/" .. wanted.quality, false
    end
  end
  if live.plan ~= original.plan then return label .. " changed insert plan length", false end
  if (original.plan > 0 or data.insert_plan ~= nil) and type(data.insert_plan) ~= "table" then
    return label .. " missing insert plan", true
  end
  if data.insert_plan and #data.insert_plan ~= original.plan then return label .. " changed plan in payload", false end
end

-- The named lists the destination already had. The copy uses those as they are.
local function joined_lists(entity, groups)
  local lists = groups and entity and entity.valid and groups[entity.force.name]
  return lists and lists.joined
end

local function check_tag(entity, record, source)
  local label = "LuaEntity.name_tag on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  local tag = type(source) == "table" and source.name_tag
  if type(tag) ~= "string" or tag == "" or record.name_tag ~= tag then
    return label .. " missing or inconsistent source tag", true
  end
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then
    return label .. " has no matching live entity", true
  end
  local ok, owner, actual = pcall(function() return game.get_entity_by_tag(tag), entity.name_tag end)
  if not ok then return label .. " ownership unreadable: " .. tostring(owner), true end
  if owner ~= nil and owner ~= entity then
    return label .. " collision: " .. tag .. " belongs to another entity", false
  end
  if owner ~= entity or actual ~= tag then return label .. " was not restored", false end
end

-- A new lab, radar or roboport gets a random name, so a lost one never reads as missing.
local function check_backer_name(entity, record, source)
  local label = "LuaEntity.backer_name on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  local name = type(source) == "table" and source.backer_name
  if type(name) ~= "string" then return label .. " missing source reading", true end
  if type(record.backer_name) ~= "string" then return label .. " missing from the payload", true end
  if record.backer_name ~= name then return label .. " differs from source in payload", false end
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then
    return label .. " has no matching live entity", true
  end
  local ok, live = pcall(function() return entity.backer_name end)
  if not ok or type(live) ~= "string" then return label .. " unreadable: " .. tostring(live), true end
  if live ~= name then return label .. " differs: source=" .. name .. " live=" .. live, false end
end

local function check_energy(entity, record, source, capture)
  local label = "LuaEntity.energy on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then
    return label .. " has no matching live entity", true
  end
  local ok, live = pcall(function() return entity.energy end)
  if not ok or type(live) ~= "number" then return label .. " unreadable: " .. tostring(live), true end
  local saved = type(record.specific_data) == "table" and record.specific_data.energy
  if type(saved) ~= "number" then return label .. " missing from the payload", true end
  if capture then source.energy = live end
  local original = type(source) == "table" and source.energy
  if type(original) ~= "number" then return label .. " missing source reading", true end
  if saved ~= original then return label .. " differs from source in payload", false end
  if live ~= original then return string.format("%s differs: source=%.17g live=%.17g", label, original, live), false end
end

-- The payload names the fuel. The game returns its prototype.
local function read_burner(burner)
  local item, fuel, heat = burner.currently_burning, burner.remaining_burning_fuel, burner.heat
  assert(type(fuel) == "number" and type(heat) == "number", "missing fuel or heat")
  local function name(prototype) return type(prototype) == "string" and prototype or prototype.name end
  return {currently_burning = item and name(item.name) .. "/" .. name(item.quality) or false,
    remaining_burning_fuel = fuel, heat = heat}
end

-- One entry per slot an order names, such as "speed-module/normal 4:0 x1".
local function plan_text(plan)
  local rows = {}
  for _, order in pairs(plan or {}) do
    local item = tostring(order.id.name) .. "/" .. tostring(order.id.quality or "normal")
    for _, slot in pairs(order.items.in_inventory or {}) do
      rows[#rows + 1] = string.format("%s %d:%d x%d", item, slot.inventory, slot.stack, slot.count or 1)
    end
    if (order.items.grid_count or 0) > 0 then rows[#rows + 1] = item .. " grid x" .. order.items.grid_count end
  end
  table.sort(rows)
  return table.concat(rows, ", ")
end

local function orders_text(orders)
  local upgrade = orders and orders.upgrade
  return {upgrade_target = upgrade and upgrade.name .. "/" .. upgrade.quality or false,
    to_be_deconstructed = orders ~= nil and orders.removal == true}
end

local function packs_text(packs)
  local rows = {}
  for _, pack in ipairs(packs) do rows[#rows + 1] = string.format("%s/%s:%.17g", pack.name, pack.quality or "normal", tonumber(pack.durability)) end
  table.sort(rows)
  return {packs = table.concat(rows, " ")}
end

local function limits_text(entity)
  local rows = {}
  for i = 1, entity.get_max_inventory_index() do
    local inventory = entity.get_inventory(i)
    local bar = inventory and GameUtils.read_limit(inventory)
    if bar then rows[#rows + 1] = entity.get_inventory_name(i) .. ":" .. bar end
  end
  table.sort(rows)
  return {limits = table.concat(rows, " ")}
end

local function saved_limits(record)
  local rows = {}
  for _, inventory in ipairs((record.specific_data or {}).inventories or {}) do
    if inventory.bar then rows[#rows + 1] = inventory.type .. ":" .. inventory.bar end
  end
  table.sort(rows)
  return {limits = table.concat(rows, " ")}
end

local function floor_text(tiles)
  local rows = {}
  for _, tile in pairs(tiles) do
    rows[#rows + 1] = string.format("%d,%d:%.9g", tile.position.x, tile.position.y, tile.damage)
  end
  table.sort(rows)
  return table.concat(rows, " ")
end

-- Every field must equal the original's, apart from the differences the owner accepted. The settings that
-- the game lists in a blueprint are compared for the whole ship, in ship-settings.
local required = {
  {
    key = "damage", member = "LuaEntity", fields = {"health"},
    recorded = function() return false end,
    applies = function(entity) return entity.health ~= nil and entity.health < entity.max_health end,
    read = function(entity) return {health = string.format("%.9g", entity.health)} end,
    saved = function(record) return {health = string.format("%.9g", record.health)} end,
    -- The hub repairs itself, and so does whatever heals.
    accepts = function(_, wanted, live, entity)
      return tonumber(live) > tonumber(wanted) and (entity.type == "space-platform-hub" or (entity.prototype.healing_per_tick or 0) > 0)
    end,
  },
  {
    -- A blueprint leaves these out. A link that leaves the ship belongs to the mod that made it.
    key = "links", member = "LuaEntity", fields = {"linked_belt_neighbour", "proxy_target_entity", "proxy_target_inventory"},
    applies = function(owner) return owner.type == "linked-belt" or owner.type == "proxy-container" end,
    read = function(entity)
      local function place(target)
        if not target or target.surface ~= entity.surface then return false end
        local at = GameUtils.round_position(target.position, 2)
        return string.format("%s %.2f %.2f", target.name, at.x, at.y)
      end
      if entity.type == "linked-belt" then
        return {linked_belt_neighbour = place(entity.linked_belt_neighbour), proxy_target_entity = false, proxy_target_inventory = false}
      end
      return {linked_belt_neighbour = false, proxy_target_entity = place(entity.proxy_target_entity),
        proxy_target_inventory = entity.proxy_target_inventory}
    end,
  },
  {
    -- A blueprint leaves these out too. On a built inserter core/entity-flags.lua covers them.
    key = "ghost_lanes", member = "LuaEntity", fields = {"pickup_from_left_lane", "pickup_from_right_lane"},
    recorded = function() return false end,
    applies = function(entity) return entity.type == "entity-ghost" and entity.ghost_type == "inserter" end,
    read = function(entity)
      return {pickup_from_left_lane = entity.pickup_from_left_lane, pickup_from_right_lane = entity.pickup_from_right_lane}
    end,
  },
  {
    key = "order", member = "LuaEntity", fields = {"proxy_target", "insert_plan", "removal_plan"},
    applies = function(owner) return owner.type == "item-request-proxy" end,
    read = function(entity)
      local target = entity.proxy_target
      local at = target and GameUtils.round_position(target.position, 2)
      return {proxy_target = target and string.format("%s %.2f %.2f", target.name, at.x, at.y) or false,
        insert_plan = plan_text(entity.insert_plan), removal_plan = plan_text(entity.removal_plan)}
    end,
    saved = function(record)
      local data = record.specific_data
      local at = data.target_position
      return {proxy_target = data.target_name and string.format("%s %.2f %.2f", data.target_name, at.x, at.y) or false,
        insert_plan = plan_text(data.insert_plan), removal_plan = plan_text(data.removal_plan)}
    end,
  },
  {
    key = "work_orders", member = "LuaEntity", fields = {"upgrade_target", "to_be_deconstructed"},
    recorded = function(record) return record.orders ~= nil end,
    applies = function(entity) return GameUtils.read_orders(entity) ~= nil end,
    read = function(entity) return orders_text(GameUtils.read_orders(entity)) end,
    saved = function(record) return orders_text(record.orders) end,
  },
  {
    key = "inventory_limits", member = "LuaInventory", fields = {"limits"},
    -- A proxy container shows the inventory of its target, which has its own record.
    recorded = function(record) return record.type ~= "proxy-container" and saved_limits(record).limits ~= "" end,
    applies = function(entity)
      if entity.type == "proxy-container" then return false end
      local ok, found = pcall(limits_text, entity)
      return not ok or found.limits ~= "" -- what cannot be read is reported by read below
    end,
    read = limits_text, saved = saved_limits,
  },
  {
    key = "started_packs", member = "LuaEntity.get_stored_durability", fields = {"packs"},
    applies = function(owner) return owner.type == "lab" end,
    read = function(entity) return packs_text(GameUtils.read_started_packs(entity)) end,
    saved = function(record) return packs_text(record.specific_data.started_packs) end,
  },
  {
    key = "platform", member = "LuaSpacePlatform", fields = {"name", "damaged_tiles", "weight"},
    applies = function(owner) return owner.type == "space-platform-hub" end,
    read = function(entity)
      local platform = entity.surface.platform
      assert(type(platform.name) == "string", "missing name")
      -- The game weighs the hub and every layer of the floor, nothing else.
      return {name = platform.name, damaged_tiles = floor_text(platform.damaged_tiles), weight = platform.weight}
    end,
    -- The arrival is numbered only while another platform here has its name.
    accepts = function(field, name, live, entity)
      if field ~= "name" or live:sub(1, #name) ~= name or not live:sub(#name + 1):find("^ #%d+$") then return false end
      for _, platform in pairs(entity.force.platforms) do
        if platform.name == name then return true end
      end
      return false
    end,
  },
  {
    key = "burner", member = "LuaBurner", fields = {"currently_burning", "remaining_burning_fuel", "heat"},
    applies = function(entity) return entity.burner ~= nil end,
    recorded = function(record) return type(record.specific_data) == "table" and record.specific_data.burner ~= nil end,
    read = function(entity, lock_heat)
      local live = read_burner(entity.burner)
      if lock_heat then
        assert(live.heat == lock_heat.locked, "heat changed on the locked platform")
        live.heat = lock_heat.before
      end
      return live
    end,
    saved = function(record) return read_burner(record.specific_data.burner) end,
  },
}

local function required_kinds(entity, record, reading)
  local kinds = {}
  for _, kind in ipairs(required) do
    if (kind.recorded or kind.applies)(record) or (entity and entity.valid and kind.applies(entity))
        or (type(reading) == "table" and reading[kind.key] ~= nil) then
      kinds[#kinds + 1] = kind
    end
  end
  return kinds
end

local function check_required(kind, entity, record, source, capture, heat)
  local owner = " on " .. tostring(record.name) .. " #" .. tostring(record.entity_id)
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then
    return kind.member .. owner .. " has no matching live entity", true
  end
  local ok, live = pcall(kind.read, entity, heat)
  if not ok then return kind.member .. owner .. " unreadable: " .. tostring(live), true end
  local saved
  if kind.saved then
    ok, saved = pcall(kind.saved, record)
    if not ok then return kind.member .. owner .. " missing from the payload: " .. tostring(saved), true end
  end
  if capture then source[kind.key] = live end
  local original = type(source) == "table" and source[kind.key]
  local function show(value) return type(value) == "number" and string.format("%.17g", value) or tostring(value) end
  for _, field in ipairs(kind.fields) do
    local label = kind.member .. "." .. field .. owner
    local wanted = type(original) == "table" and original[field]
    if type(original) ~= "table" or wanted == nil then return label .. " missing source reading", true end
    if saved and saved[field] ~= wanted then return label .. " differs from source in payload", false end
    if live[field] == nil then return label .. " unreadable", true end
    if live[field] ~= wanted and not (kind.accepts and kind.accepts(field, wanted, live[field], entity)) then
      return label .. " differs: source=" .. show(wanted) .. " live=" .. show(live[field]), false
    end
  end
end

local function check(entity, record, readings, capture, seen, heat, groups)
  local fields = by_type[record.type] or (entity and entity.valid and by_type[entity.type])
  -- A steel chest lying on the floor is an item without slots.
  local chest = record.type ~= "item-on-ground" and (record.name == "steel-chest" or (entity and entity.valid and entity.name == "steel-chest"))
  local ghost = record.type == "entity-ghost" or (entity and entity.valid and entity.type == "entity-ghost")
  local tag = record.name_tag
  if capture then
    -- A failed safe_get in the scanner must not turn into an absent tag or name.
    for _, field in ipairs({"name_tag", "backer_name"}) do
      local ok, actual = pcall(function() return entity[field] end)
      if not ok then return "LuaEntity." .. field .. " unreadable: " .. tostring(actual), true end
      if actual ~= record[field] then
        return "LuaEntity." .. field .. " on " .. tostring(record.name) .. " #" .. tostring(record.entity_id) .. " differs from source", true
      end
    end
  end
  local key = "entity_" .. tostring(record.entity_id)
  local requests
  if capture then
    -- Ask every entity. The scanner omits a point it could not read.
    local failure
    requests, failure = LogisticRequests.read(entity, record)
    if not requests then return failure, true end
    if #requests == 0 then requests = nil end
  else
    requests = type(readings[key]) == "table" and readings[key].requests or record.logistic_sections
  end
  local tagged = tag ~= nil or (not capture and type(readings[key]) == "table" and readings[key].name_tag ~= nil)
  local named = record.backer_name ~= nil or (not capture and type(readings[key]) == "table" and readings[key].backer_name ~= nil)
  local energy = GameUtils.ENERGY_STORAGE_TYPES[record.type] or (entity and entity.valid and GameUtils.ENERGY_STORAGE_TYPES[entity.type])
    or (not capture and type(readings[key]) == "table" and readings[key].energy ~= nil)
  local kinds = required_kinds(entity, record, not capture and readings[key])
  if not fields and not chest and not ghost and not tagged and not named and not requests and not energy
      and #kinds == 0 then return end
  if not record.entity_id then return "Missing entity identity for required settings", true end
  if capture then
    if readings[key] then return "Duplicate source identity " .. key, true end
    readings[key] = {name_tag = tag, backer_name = record.backer_name, requests = requests}
  else
    if seen[key] then return "Duplicate destination identity " .. key, true end
    seen[key] = true
  end
  if tagged and not capture then
    local detail, unknown = check_tag(entity, record, readings[key])
    if detail then return detail, unknown end
  end
  if named and not capture then
    local detail, unknown = check_backer_name(entity, record, readings[key])
    if detail then return detail, unknown end
  end
  if requests and not capture then
    local detail, unknown = LogisticRequests.check(entity, record, type(readings[key]) == "table" and readings[key].requests,
      joined_lists(entity, groups))
    if detail then return detail, unknown end
  end
  if energy then
    local detail, unknown = check_energy(entity, record, readings[key], capture)
    if detail then return detail, unknown end
  end
  if ghost then
    local detail, unknown = check_ghost(entity, record, readings[key], capture)
    if detail then return detail, unknown end
  end
  for _, kind in ipairs(kinds) do
    local detail, unknown = check_required(kind, entity, record, readings[key], capture, heat)
    if detail then return detail, unknown end
  end
  if chest then
    if not (entity and entity.valid and record.name == entity.name and record.type == entity.type) then
      return "Missing or mismatched steel chest", true
    end
    return check_magazines(entity, record, readings[key], capture)
  end
  for _, field in ipairs(fields or {}) do
    local detail, unknown = compare(entity, record, field, readings[key], capture)
    if detail then return detail, unknown end
  end
  if record.type == "inserter" or (readings[key] and readings[key].hand) then
    return check_hand(entity, record, readings[key], capture)
  end
end

function EntityFlags.capture_source(entity, record, readings, heat)
  return check(entity, record, readings, true, nil, heat)
end

function EntityFlags.check_destination(records, entity_map, readings, groups)
  if readings == nil then readings = {} end
  if type(readings) ~= "table" then return "Invalid entity flag measurements", true end
  local seen = {}
  for _, record in ipairs(records) do
    local detail, unknown = check(entity_map[record.entity_id], record, readings, false, seen, nil, groups)
    if detail then return detail, unknown end
  end
  for key in pairs(readings) do
    if not seen[key] then return "No destination record for measured " .. tostring(key), true end
  end
end

return EntityFlags
