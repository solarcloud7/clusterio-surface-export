-- An automatic request with a minimum of zero still blocks deliveries to a planet.
-- Manual sections have a different lifetime and cannot represent this state.
local Requests = {}

-- asked: receives what the hub still requests.
local function read(hub, asked)
  local enabled = hub.request_missing_construction_materials
  assert(type(enabled) == "boolean", "missing auto-request setting")
  local point = assert(hub.get_requester_point(), "missing hub requester")
  local zeros, found = {}, false
  for _, section in pairs(point.sections) do
    if section.type == defines.logistic_section_type.request_missing_materials_controlled then
      assert(not found and section.active, "unexpected automatic section")
      found = true
      for i = 1, section.filters_count do
        local slot = section.get_slot(i)
        assert(type(slot) == "table", "unreadable construction request")
        local value = slot.value
        -- Leaving a planet clears the cancelled requests. The engine returns such a
        -- slot with no members at all. Any partial slot is still unknown.
        local vacant = next(slot) == nil
        assert(vacant or (value and value.name and value.quality and type(slot.min) == "number"),
          "incomplete construction request")
        if slot.min == 0 then
          -- The saved hub reported "all". Both hubs omit request_from on cancellation
          -- and report "all" again on renewed demand. Other routing is unverified.
          assert(value.comparator == "=" and not slot.max and not slot.import_from
            and not slot.minimum_delivery_count and (slot.request_from == nil or slot.request_from == "all"),
            "unsupported zero request")
          zeros[#zeros + 1] = {name = value.name, quality = value.quality}
        elseif value and asked then
          asked[value.name .. "/" .. value.quality] = true
        end
      end
    end
  end
  assert(enabled == found, "automatic section disagrees with hub setting")
  return {enabled = enabled, size = #zeros, zeros = zeros}
end

function Requests.capture(hub, asked)
  local ok, result = pcall(read, hub, asked)
  if ok then return result end
  return nil, "Hub construction requests unreadable: " .. tostring(result)
end

local function valid(source)
  if type(source) ~= "table" or type(source.enabled) ~= "boolean" or type(source.zeros) ~= "table"
      or source.size ~= #source.zeros or (not source.enabled and source.size > 0) then return false end
  local count = 0
  for i, id in pairs(source.zeros) do
    if type(i) ~= "number" or i < 1 or i > source.size or i % 1 ~= 0 then return false end
    if type(id) ~= "table" or type(id.name) ~= "string" or type(id.quality) ~= "string" then return false end
    count = count + 1
  end
  return count == source.size
end

-- The engine owns this section. Register a single temporary order on the new,
-- empty hub with logistics disabled. Cancel it next tick, before any cargo,
-- real order or ghost is restored. No manual request or physical item is added.
local function begin(hub, zeros)
  local point = hub.get_requester_point()
  assert(point.enabled and not hub.item_request_proxy and hub.get_inventory(defines.inventory.hub_main).is_empty(),
    "expected an empty starter hub")
  point.enabled = false
  assert(point.enabled == false, "could not disable hub logistics")
  hub.request_missing_construction_materials = true
  local orders = {}
  for _, id in ipairs(zeros) do
    orders[#orders + 1] = {id = id, items = {in_inventory = {{inventory = defines.inventory.hub_main, stack = 0, count = 1}}}}
  end
  return assert(hub.surface.create_entity{name = "item-request-proxy", target = hub,
    force = hub.force, position = hub.position, modules = orders}, "could not register construction requests")
end

local function cancel(hub, proxy)
  local point = hub.get_requester_point()
  assert(point.enabled == false and proxy.valid and proxy.proxy_target == hub, "temporary hub order changed")
  assert(proxy.destroy() and not proxy.valid and not hub.item_request_proxy, "could not cancel temporary hub order")
  point.enabled = true
  assert(point.enabled, "could not restore hub logistics")
end

function Requests.restore(job)
  local source = job.platform_data.platform.construction_requests
  if not valid(source) or source.size == 0 then return end
  local phase = job.construction_proxy and cancel or begin
  local ok, result = pcall(phase, job.target_platform.hub, job.construction_proxy or source.zeros)
  if not ok then
    job.construction_error = tostring(result)
    log("[Import] Hub construction request restoration failed: " .. job.construction_error)
    return
  end
  job.construction_proxy = result
  return result ~= nil
end

-- A part that comes from something marked for removal is not requested. The copy's plans were there before its
-- marks, so its hub asked for that part and would keep an empty request, which holds the item back from the
-- planet. Off and on again, the hub writes its list anew. That would also drop the zeros restored above.
function Requests.relist(job)
  local source = job.platform_data.platform and job.platform_data.platform.construction_requests
  if not valid(source) or source.size > 0 or not source.enabled then return end
  local hub = job.target_platform.hub
  hub.request_missing_construction_materials = false
  hub.request_missing_construction_materials = true
end

function Requests.check(job)
  local source = job.platform_data.platform and job.platform_data.platform.construction_requests
  if not valid(source) then return "Missing or incomplete source construction requests", true end
  if job.construction_error or job.construction_proxy then
    return "Hub construction request restoration failed: " .. (job.construction_error or "pending order"), true
  end
  local asked = {}
  local actual, err = Requests.capture(job.target_platform and job.target_platform.valid and job.target_platform.hub, asked)
  if not actual then return err, true end
  if actual.enabled ~= source.enabled then return "Hub auto-request setting changed", false end
  local remaining = {}
  for _, id in ipairs(actual.zeros) do
    local key = id.name .. "/" .. id.quality
    remaining[key] = (remaining[key] or 0) + 1
  end
  for _, id in ipairs(source.zeros) do
    local key = id.name .. "/" .. id.quality
    if (remaining[key] or 0) > 0 then
      remaining[key] = remaining[key] - 1
    -- A planned part that comes from something marked for removal. The mark came back in this tick, and the
    -- hub lowers its request to zero on its next update.
    elseif not asked[key] then
      return "Missing zero construction request: " .. key, false
    end
  end
  for _, left in pairs(remaining) do
    if left > 0 then return "Unexpected zero construction request on destination hub", false end
  end
end

return Requests
