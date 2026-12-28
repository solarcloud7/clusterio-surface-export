-- The game keeps positions in steps of 1/256 of a tile. Every position on a ship must be saved exactly.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local cache = {["utils/version-compat"] = {}, ["import_phases/furnace_progress"] = {},
	["export_scanners/connection-scanner"] = setmetatable({}, {__index = function() return function() return {} end end}),
	["export_scanners/inventory-scanner"] = {extract_item_properties = function(stack) return {name = stack.name, count = stack.count} end,
		extract_inserter_held_item = noop, extract_all_inventories = function() return {} end, extract_fluidboxes = noop}}
local env = setmetatable({log = noop, storage = {}, defines = {inventory = {}}, table_size = function(t) local n = 0 for _ in pairs(t) do n = n + 1 end return n end}, {__index = _G})
env.require = function(path)
	local name = path:gsub("^modules/surface_export/", "")
	if not cache[name] then
		local file = loadfile(root .. name .. ".lua", "t", env)
		cache[name] = file and file() or {}
	end
	return cache[name]
end
local Scanner = env.require("modules/surface_export/export_scanners/entity-scanner")
local Flags = env.require("modules/surface_export/validators/entity-flags")

local function entity(fields)
	for key, value in pairs({valid = true, direction = 0, force = {name = "player"}, quality = {name = "normal"},
		get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_control_behavior = noop, get_max_inventory_index = function() return 0 end}) do
		if fields[key] == nil then fields[key] = value end
	end
	fields.prototype = {name = fields.name}
	return fields
end
local function same(what, saved, x, y)
	assert(saved.x == x and saved.y == y, string.format("%s: saved %.8f, %.8f instead of %.8f, %.8f", what, saved.x, saved.y, x, y))
end

for step = 0, 255 do
	local x, y = 5 + step / 256, -6 - step / 256
	local machine = Scanner.serialize_entity(entity({name = "car", type = "car", unit_number = 1, position = {x = x, y = y}}))
	same("a machine", machine.position, x, y)
	local floor = Scanner.scan_items_on_ground({find_entities_filtered = function()
		return {entity({position = {x = x, y = y}, stack = {valid_for_read = true, name = "wood", count = 1}})}
	end})
	same("an item on the ground", floor[1].position, x, y)
	local hand = Scanner.serialize_entity(entity({name = "inserter", type = "inserter", unit_number = 2, position = {x = 0.5, y = 0.5},
		pickup_position = {x = x, y = y}, drop_position = {x = y, y = x}})).specific_data
	same("where an inserter takes from", hand.pickup_position, x, y)
	same("where an inserter drops to", hand.drop_position, y, x)
	local order = entity({name = "item-request-proxy", type = "item-request-proxy", position = {x = x, y = y}, insert_plan = {}, removal_plan = {}, item_requests = {},
		proxy_target = entity({name = "car", type = "car", position = {x = x, y = y}})})
	local record = Scanner.serialize_entity(order)
	same("what an item order belongs to", record.specific_data.target_position, x, y)
	-- The check before the release writes the saved and the live place the same way.
	local flags = {}
	local detail = Flags.capture_source(order, record, flags)
	assert(not detail, "step " .. step .. ": " .. tostring(detail))
end
print("PASS every position in steps of 1/256 is saved exactly")
