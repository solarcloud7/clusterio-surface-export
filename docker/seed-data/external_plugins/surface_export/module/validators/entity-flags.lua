local GameUtils = require("modules/surface_export/utils/game-utils")
local check_hand = require("modules/surface_export/validators/inserter-hand")
local LogisticRequests = require("modules/surface_export/validators/logistic-requests")
local MachineText = require("modules/surface_export/utils/machine-text")
local ORIGINAL, SAVED = "the original's readings", "the saved ship"
local WORDS = {
  pickup_from_left_lane = "pickup from the left lane", pickup_from_right_lane = "pickup from the right lane",
  linked_belt_neighbour = "linked belt", proxy_target_entity = "target", proxy_target_inventory = "target inventory",
  proxy_target = "target", insert_plan = "items to put in", removal_plan = "items to take out",
  upgrade_target = "upgrade order", to_be_deconstructed = "removal order",
  limits = "inventory limits", packs = "started science packs",
  name = "platform name", damaged_tiles = "floor damage", weight = "floor weight",
  crafting_progress = "craft progress", bonus_progress = "productivity bonus",
  currently_burning = "burning fuel", remaining_burning_fuel = "remaining fuel", heat = "stored heat",
  temperature = "temperature",
}
local function gone(record) return MachineText.name(record) .. " is missing from the copy", true end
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
  local what = WORDS[field] or field
  local data = record.specific_data
  if type(data) ~= "table" or type(data[field]) ~= "boolean" then
    return MachineText.missing(record, what, SAVED), true
  end
  if not (entity and entity.valid) or entity.type ~= record.type then return gone(record) end
  if not capture then
    if type(source) ~= "table" or type(source[field]) ~= "boolean" then
      return MachineText.missing(record, what, ORIGINAL), true
    end
    if source[field] ~= data[field] then return MachineText.not_saved(record, what), false end
  end
  local ok, actual = pcall(function() return entity[field] end)
  if not ok or type(actual) ~= "boolean" then return MachineText.unread(record, what, actual), true end
  if actual ~= data[field] then
    if capture then return MachineText.not_saved(record, what), false end
    return MachineText.differs(record, what, data[field], actual), false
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
  if not ok then return MachineText.unread(record, "magazines", live), true end
  local payload = {}
  for _, inventory in ipairs(record.specific_data and record.specific_data.inventories or {}) do
    for _, stack in ipairs(inventory.items or {}) do
      if stack.name == "firearm-magazine" then
        local key = "slot_" .. tostring(stack.slot)
        if not stack.slot or payload[key] or type(stack.ammo) ~= "number" then
          return MachineText.missing(record, "rounds of each magazine", SAVED), true
        end
        payload[key] = stack
      end
    end
  end
  if capture then source.magazines = live end
  if not source or type(source.magazines) ~= "table" then return MachineText.missing(record, "magazines", ORIGINAL), true end
  local function slot_of(key) return "magazine in slot " .. key:match("%d+") end
  for key, item in pairs(source.magazines) do
    local actual, saved = live[key], payload[key]
    if not saved then return MachineText.missing(record, slot_of(key), SAVED), true end
    if not actual then return MachineText.missing(record, slot_of(key), "the copy"), true end
    for _, field in ipairs({"quality", "count", "ammo"}) do
      local what = slot_of(key) .. (field == "ammo" and " (rounds)" or " (" .. field .. ")")
      if item[field] == nil then return MachineText.missing(record, what, ORIGINAL), true end
      if saved[field] ~= item[field] then return MachineText.not_saved(record, what), false end
      if actual[field] ~= item[field] then return MachineText.differs(record, what, item[field], actual[field]), false end
    end
  end
  for _, side in ipairs({live, payload}) do
    for key in pairs(side) do
      if not source.magazines[key] then return MachineText.missing(record, slot_of(key), ORIGINAL), true end
    end
  end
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
  if not (entity and entity.valid and entity.type == "entity-ghost" and record.type == entity.type) then return gone(record) end
  local ok, live = pcall(read_ghost, entity)
  if not ok then return MachineText.unread(record, "requested items", live), true end
  local data = record.specific_data
  if type(data) ~= "table" or type(data.ghost_name) ~= "string" or type(live.name) ~= "string" then
    return MachineText.missing(record, "name", SAVED), true
  end
  if capture then source.ghost = live end
  local original = type(source) == "table" and source.ghost
  if type(original) ~= "table" or type(original.name) ~= "string" or type(original.plan) ~= "number"
      or type(original.x) ~= "number" or type(original.y) ~= "number"
      or type(original.requests) ~= "table" or original.size ~= table_size(original.requests) then
    return MachineText.missing(record, "requested items", ORIGINAL), true
  end
  for i = 1, original.size do
    if not valid_request(original.requests[i]) then return MachineText.missing(record, "requested items", ORIGINAL), true end
  end
  if data.ghost_name ~= original.name or live.name ~= original.name or live.x ~= original.x or live.y ~= original.y then
    return MachineText.name(record) .. " stands elsewhere on the copy, or is another machine there", false
  end
  if live.size ~= original.size then
    return MachineText.differs(record, "number of requested items", original.size, live.size), false
  end
  for i, item in ipairs(live.requests) do
    local wanted = original.requests[i]
    if item.name ~= wanted.name or item.quality ~= wanted.quality or item.count ~= wanted.count then
      local function text(row) return string.format("%s/%s x%d", row.name, row.quality, row.count) end
      return MachineText.differs(record, "requested items", text(wanted), text(item)), false
    end
  end
  if live.plan ~= original.plan then
    return MachineText.differs(record, "number of planned deliveries", original.plan, live.plan), false
  end
  if (original.plan > 0 or data.insert_plan ~= nil) and type(data.insert_plan) ~= "table" then
    return MachineText.missing(record, "planned deliveries", SAVED), true
  end
  if data.insert_plan and #data.insert_plan ~= original.plan then return MachineText.not_saved(record, "planned deliveries"), false end
end

-- The named lists the destination already had. The copy uses those as they are.
local function joined_lists(entity, groups)
  local lists = groups and entity and entity.valid and groups[entity.force.name]
  return lists and lists.joined
end

local function check_tag(entity, record, source)
  local tag = type(source) == "table" and source.name_tag
  if type(tag) ~= "string" or tag == "" then return MachineText.missing(record, "name tag", ORIGINAL), true end
  if record.name_tag ~= tag then return MachineText.not_saved(record, "name tag"), true end
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then return gone(record) end
  local ok, owner, actual = pcall(function() return game.get_entity_by_tag(tag), entity.name_tag end)
  if not ok then return MachineText.unread(record, "name tag", owner), true end
  if owner ~= nil and owner ~= entity then
    return "The name tag " .. tag .. " of " .. MachineText.name(record)
      .. " already belongs to something else on this server. Change one of the two.", false
  end
  if owner ~= entity or actual ~= tag then return MachineText.differs(record, "name tag", tag, actual or false), false end
end

-- A new lab, radar or roboport gets a random name, so a lost one never reads as missing.
local function check_backer_name(entity, record, source)
  local name = type(source) == "table" and source.backer_name
  if type(name) ~= "string" then return MachineText.missing(record, "name", ORIGINAL), true end
  if type(record.backer_name) ~= "string" then return MachineText.missing(record, "name", SAVED), true end
  if record.backer_name ~= name then return MachineText.not_saved(record, "name"), false end
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then return gone(record) end
  local ok, live = pcall(function() return entity.backer_name end)
  if not ok or type(live) ~= "string" then return MachineText.unread(record, "name", live), true end
  if live ~= name then return MachineText.differs(record, "name", name, live), false end
end

local function check_energy(entity, record, source, capture)
  local what = "stored energy"
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then return gone(record) end
  local ok, live = pcall(function() return entity.energy end)
  if not ok or type(live) ~= "number" then return MachineText.unread(record, what, live), true end
  local saved = type(record.specific_data) == "table" and record.specific_data.energy
  if type(saved) ~= "number" then return MachineText.missing(record, what, SAVED), true end
  if capture then source.energy = live end
  local original = type(source) == "table" and source.energy
  if type(original) ~= "number" then return MachineText.missing(record, what, ORIGINAL), true end
  if saved ~= original then return MachineText.not_saved(record, what), false end
  if live ~= original then return MachineText.differs(record, what, original, live), false end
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
    key = "damage", what = "health", fields = {"health"},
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
    key = "links", what = "link", fields = {"linked_belt_neighbour", "proxy_target_entity", "proxy_target_inventory"},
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
    key = "ghost_lanes", what = "pickup lanes", fields = {"pickup_from_left_lane", "pickup_from_right_lane"},
    recorded = function() return false end,
    applies = function(entity) return entity.type == "entity-ghost" and entity.ghost_type == "inserter" end,
    read = function(entity)
      return {pickup_from_left_lane = entity.pickup_from_left_lane, pickup_from_right_lane = entity.pickup_from_right_lane}
    end,
  },
  {
    key = "order", what = "items to put in or take out", fields = {"proxy_target", "insert_plan", "removal_plan"},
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
    key = "work_orders", what = "orders", fields = {"upgrade_target", "to_be_deconstructed"},
    recorded = function(record) return record.orders ~= nil end,
    applies = function(entity) return GameUtils.read_orders(entity) ~= nil end,
    read = function(entity) return orders_text(GameUtils.read_orders(entity)) end,
    saved = function(record) return orders_text(record.orders) end,
  },
  {
    key = "inventory_limits", what = "inventory limits", fields = {"limits"},
    -- A proxy container shows the inventory of its target, which has its own record.
    recorded = function(record) return record.type ~= "proxy-container" and saved_limits(record).limits ~= "" end,
    applies = function(entity)
      if entity.type == "proxy-container" then return false end
      -- intentional probe; an inventory that cannot be read has to be compared too, and read below reports the error.
      local ok, found = pcall(limits_text, entity)
      return not ok or found.limits ~= ""
    end,
    read = limits_text, saved = saved_limits,
  },
  {
    key = "started_packs", what = "started science packs", fields = {"packs"},
    applies = function(owner) return owner.type == "lab" end,
    read = function(entity) return packs_text(GameUtils.read_started_packs(entity)) end,
    saved = function(record) return packs_text(record.specific_data.started_packs) end,
  },
  {
    -- The progress of a furnace comes back after the release, when its craft has started again.
    key = "craft", what = "running craft", fields = {"crafting_progress", "bonus_progress"},
    applies = function(owner) return GameUtils.CRAFT_TYPES[owner.type] end,
    read = GameUtils.read_craft,
    saved = function(record)
      return {crafting_progress = record.specific_data.crafting_progress, bonus_progress = record.specific_data.bonus_progress}
    end,
    shown = tonumber,
  },
  {
    key = "temperature", what = "temperature", fields = {"temperature"},
    recorded = function(record) return type(record.specific_data) == "table" and record.specific_data.temperature ~= nil end,
    applies = function(entity) return GameUtils.read_temperature(entity) ~= nil end,
    read = function(entity) return {temperature = GameUtils.read_temperature(entity)} end,
    saved = function(record) return {temperature = record.specific_data.temperature} end,
    accepts = function(_, wanted, live) return GameUtils.same_temperature(tonumber(wanted), tonumber(live)) end,
    shown = tonumber,
  },
  {
    key = "platform", what = "name or floor", fields = {"name", "damaged_tiles", "weight"},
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
    key = "burner", what = "fuel or heat", fields = {"currently_burning", "remaining_burning_fuel", "heat"},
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
  if not (entity and entity.valid and entity.name == record.name and entity.type == record.type) then return gone(record) end
  local ok, live = pcall(kind.read, entity, heat)
  if not ok then return MachineText.unread(record, kind.what, live), true end
  local saved
  if kind.saved then
    ok, saved = pcall(kind.saved, record)
    if not ok then return MachineText.missing(record, kind.what, SAVED, saved), true end
  end
  if capture then source[kind.key] = live end
  local original = type(source) == "table" and source[kind.key]
  for _, field in ipairs(kind.fields) do
    local what = WORDS[field] or field
    local wanted = type(original) == "table" and original[field]
    if type(original) ~= "table" or wanted == nil then return MachineText.missing(record, what, ORIGINAL), true end
    if saved and saved[field] ~= wanted then return MachineText.not_saved(record, what), false end
    if live[field] == nil then return MachineText.unread(record, what, "the game returned nothing"), true end
    if live[field] ~= wanted and not (kind.accepts and kind.accepts(field, wanted, live[field], entity)) then
      local shown = kind.shown or function(value) return value end
      return MachineText.differs(record, what, shown(wanted), shown(live[field])), false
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
    for field, what in pairs({name_tag = "name tag", backer_name = "name"}) do
      local ok, actual = pcall(function() return entity[field] end)
      if not ok then return MachineText.unread(record, what, actual), true end
      if actual ~= record[field] then return MachineText.not_saved(record, what), true end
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
  if not record.entity_id then return MachineText.missing(record, "number", SAVED), true end
  local twice = MachineText.name(record) .. " was saved twice. Send the ship again."
  if capture then
    if readings[key] then return twice, true end
    readings[key] = {name_tag = tag, backer_name = record.backer_name, requests = requests}
  else
    if seen[key] then return twice, true end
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
    if not (entity and entity.valid and record.name == entity.name and record.type == entity.type) then return gone(record) end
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

-- Replaces what capture_source found, for every machine that holds heat in one tick.
function EntityFlags.capture_temperature(entity, record, readings)
  local ok, live = pcall(GameUtils.read_temperature, entity)
  if not (ok and live) then return MachineText.unread(record, "temperature", ok and "the game returned nothing" or live) end
  record.specific_data.temperature = live
  local reading = readings["entity_" .. tostring(record.entity_id)]
  if reading then reading.temperature = {temperature = live} end
end

function EntityFlags.check_destination(records, entity_map, readings, groups)
  if readings == nil then readings = {} end
  if type(readings) ~= "table" then return "The readings of the original cannot be used. Update both servers and send the ship again.", true end
  local seen = {}
  for _, record in ipairs(records) do
    local detail, unknown = check(entity_map[record.entity_id], record, readings, false, seen, nil, groups)
    if detail then return detail, unknown end
  end
  for key in pairs(readings) do
    if not seen[key] then
      log("[Check] No saved record for the measured " .. tostring(key))
      return "Something that was measured on the original is missing from the saved ship. Send the ship again.", true
    end
  end
end

return EntityFlags
