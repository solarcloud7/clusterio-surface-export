local root = "docker/seed-data/external_plugins/surface_export/module/"
local noop = function() end

local UPDATABLE = {["assembling-machine"] = true, ["ammo-turret"] = true}
local FORCE = {name = "player"}
local live, specs = {}, setmetatable({}, {__mode = "k"})
local next_unit = 0
local during_restore

local function place(spec)
	next_unit = next_unit + 1
	spec.unit_number = next_unit
	spec.valid = true
	spec.force = FORCE
	spec.updatable = UPDATABLE[spec.type] == true
	spec.get_item_count = function() return 0 end
	local script = spec.script == true
	local entity
	spec.destroy = function()
		spec.valid = false
		for i, candidate in ipairs(live) do
			if candidate == entity then table.remove(live, i) break end
		end
	end
	entity = setmetatable({}, {
		__index = function(_, key)
			if key == "active" then return spec.updatable and not script and not spec.circuit and not spec.frozen end
			if key == "is_updatable" then return spec.updatable end
			if key == "disabled_by_script" then return script end
			if key == "disabled_by_control_behavior" then return spec.circuit == true end
			return spec[key]
		end,
		__newindex = function(_, key, value)
			assert(key == "disabled_by_script", "unexpected write to " .. tostring(key))
			if spec.updatable then script = value end
		end,
	})
	specs[entity] = spec
	live[#live + 1] = entity
	return entity
end

local surface = {valid = true, name = "lab", find_entities_filtered = function(filter)
	local found = {}
	for _, candidate in ipairs(live) do
		local p, a = candidate.position, filter.area
		if a and p.x >= a[1][1] and p.x <= a[2][1] and p.y >= a[1][2] and p.y <= a[2][2] then
			found[#found + 1] = candidate
		end
	end
	return found
end}

local player = {valid = true, admin = true, index = 1, force = FORCE, surface = surface, print = noop, play_sound = noop}
local box = {collision_box = {left_top = {x = -0.4, y = -0.4}, right_bottom = {x = 0.4, y = 0.4}}}
local env = setmetatable({
	storage = {surface_export_config = {debug_mode = true}},
	game = {
		tick = 1,
		surfaces = {lab = surface},
		get_player = function(index) return index == 1 and player or nil end,
		get_entity_by_unit_number = function(unit_number)
			for _, candidate in ipairs(live) do
				if candidate.unit_number == unit_number then return candidate end
			end
		end,
	},
	rendering = {draw_rectangle = function() return {id = 1} end, get_object_by_id = noop},
	prototypes = {entity = setmetatable({}, {__index = function() return box end})},
	helpers = {table_to_json = function() return "{}" end},
	log = noop,
}, {__index = _G})

local modules = {
	["utils/version-compat"] = {},
	["utils/util"] = {BELT_ENTITY_TYPES = {["transport-belt"] = true}, QUALITY_NORMAL = "normal"},
	["export_scanners/entity-scanner"] = {
		is_exportable_entity = function() return true end,
		serialize_entity = function(entity)
			return {entity_id = entity.unit_number, name = entity.name, type = entity.type,
				position = {x = entity.position.x, y = entity.position.y},
				wired = entity.disabled_by_control_behavior, unheated = entity.frozen}
		end,
	},
	["export_scanners/inventory-scanner"] = {},
	["export_scanners/fluid-registry"] = {new = function() return {} end, list = function() return {} end},
	["validators/cargo-counter"] = {},
	["core/deserializer"] = {
		create_entity = function(_, record)
			return place({name = record.name, type = record.type, frozen = record.unheated,
				position = {x = record.position.x, y = record.position.y}})
		end,
		restore_entity_state = noop,
		restore_deferred_control_behavior = function() return 0 end,
		restore_inventories = noop,
	},
	["import_phases/belt_restoration"] = {capture_side_groups = noop},
	["import_phases/entity_state_restoration"] = {restore_all = function(records, entity_map)
		for _, record in ipairs(records) do
			specs[entity_map[record.entity_id]].circuit = record.wired == true
		end
		if during_restore then during_restore(records, entity_map) end
	end},
	["import_phases/active_state_restoration"] = {restore_held_items_only = noop, queue_mining_progress = noop,
		with_full_room = function(_, fill) return fill() end},
	["import_phases/fluid_restoration"] = {restore = noop},
}
env.require = function(name)
	local short = name:match("^modules/surface_export/(.*)$")
	return assert(short and modules[short], "unexpected module " .. name)
end
modules["utils/game-utils"] = assert(loadfile(root .. "utils/game-utils.lua", "t", env))()
modules["interfaces/gui/selection-lab-exec"] = assert(loadfile(root .. "interfaces/gui/selection-lab-exec.lua", "t", env))()
local SelectionLab = assert(loadfile(root .. "interfaces/gui/selection-lab.lua", "t", env))()
env.require = function() error("Require cannot be used outside control.lua parsing") end

local STATES = {
	running = {type = "assembling-machine"},
	stopped = {type = "assembling-machine", script = true},
	circuit = {type = "assembling-machine", circuit = true},
	both = {type = "assembling-machine", script = true, circuit = true},
	unheated = {type = "assembling-machine", frozen = true},
	turret = {type = "ammo-turret"},
	turret_stopped = {type = "ammo-turret", script = true},
	turret_circuit = {type = "ammo-turret", circuit = true},
	belt = {type = "transport-belt"},
}
local BUILT = {running = false, stopped = true, circuit = false, both = true, unheated = false,
	turret = false, turret_stopped = true, turret_circuit = false, belt = false}

local function row(y, order)
	local entities = {}
	for i, name in ipairs(order) do
		local state = STATES[name]
		entities[#entities + 1] = place({name = name, type = state.type, script = state.script, circuit = state.circuit,
			frozen = state.frozen, position = {x = i - 0.5, y = y + 0.5}})
	end
	return entities
end

local function at(x, y)
	local found
	for _, candidate in ipairs(live) do
		if candidate.position.x == x and candidate.position.y == y then
			assert(not found, string.format("two entities at (%s,%s)", x, y))
			found = candidate
		end
	end
	return assert(found, string.format("no entity at (%s,%s)", x, y))
end

local function assert_row(y, order, when, originals)
	for i, name in ipairs(order) do
		local entity = at(i - 0.5, y + 0.5)
		assert(entity.name == name, string.format("%s: expected %s at column %d, found %s", when, name, i, tostring(entity.name)))
		if originals then assert(entity ~= originals[i], when .. ": " .. name .. " must be a new entity") end
		assert(entity.disabled_by_script == BUILT[name],
			string.format("%s: %s must read disabled_by_script == %s", when, name, tostring(BUILT[name])))
		local state = STATES[name]
		local runs = UPDATABLE[state.type] == true and not (state.script or state.circuit or state.frozen)
		assert(entity.active == runs, string.format("%s: %s must read active == %s, as it was built", when, name, tostring(runs)))
	end
end

local function drive(mode, y, entities)
	return SelectionLab.handle({player_index = 1, surface = surface, item = "selection-lab-tool", entities = entities or {},
		area = {left_top = {x = 0, y = y}, right_bottom = {x = 9, y = y + 1}}}, mode)
end

local SOURCE = {"running", "stopped", "circuit", "both", "unheated", "turret", "turret_stopped", "turret_circuit", "belt"}
local source = row(0, SOURCE)
player.admin = false
assert(drive("copy", 0, source) == nil, "a player who is not an administrator copied machines")
player.admin = true
assert(drive("copy", 0, source).outcome == "copied")
assert_row(0, SOURCE, "source after copy")

local stopped_while_restored = {}
during_restore = function(records, entity_map)
	for i, kept in ipairs(records) do
		stopped_while_restored[SOURCE[i]] = entity_map[kept.entity_id].disabled_by_script
	end
end
assert(drive("paste", 10).outcome == "pasted")
during_restore = nil
assert_row(10, SOURCE, "copy then paste", source)
assert_row(0, SOURCE, "source after paste")
for _, name in ipairs(SOURCE) do
	assert(stopped_while_restored[name] == (name ~= "belt"),
		name .. " must be stopped while the paste restores it, unless it cannot be stopped")
end

local record = {}
for i, kept in ipairs(env.storage.selection_lab[1].export.records) do record[SOURCE[i]] = kept.lab_active end
assert(record.running == true and record.turret == true, "an enabled entity is recorded enabled")
assert(record.stopped == false and record.turret_stopped == false and record.both == false,
	"a script-disabled entity is recorded disabled, also when its circuit condition stops it too")
assert(record.circuit == true and record.turret_circuit == true and record.unheated == true,
	"an entity that reads inactive without a script having disabled it must be recorded enabled")
assert(record.belt == false, "an entity that cannot be stopped keeps its false record")
print("PASS copy and paste: the record holds the script state, and each pasted entity is disabled by script only if its source was")

local BLOCKERS = {"turret_circuit", "circuit", "belt", "running", "both", "stopped", "turret_stopped", "turret", "unheated"}
local blockers = row(20, BLOCKERS)
local forced = drive("force", 20)
assert(forced.outcome == "force_pasted" and forced.blockers_replaced == #BLOCKERS, "the forced paste must replace every blocker")
for _, blocker in ipairs(blockers) do assert(not blocker.valid, "a replaced blocker must be gone") end
assert_row(20, SOURCE, "forced paste")
local undone = SelectionLab.undo({player_index = 1})
assert(undone.outcome == "undone" and undone.removed == #SOURCE and undone.resurrected == #BLOCKERS
	and undone.restore_failures == 0, "undo must remove the paste and re-create every blocker")
assert_row(20, BLOCKERS, "forced paste then undo", blockers)
local redone = SelectionLab.redo({player_index = 1})
assert(redone.outcome == "force_repasted" and redone.blockers_replaced == #BLOCKERS, "redo must replace every re-created blocker")
assert_row(20, SOURCE, "redo of the forced paste")
assert(SelectionLab.undo({player_index = 1}).outcome == "undone")
assert_row(20, BLOCKERS, "redo then undo", blockers)
print("PASS forced paste, undo and redo: each re-created blocker is disabled by script only if it was before it was replaced")

env.storage.selection_lab[1].export = {anchor = {x = 0, y = 0}, surface = "lab", tick = 1, records = {
	{entity_id = "old-false", name = "old-false", type = "assembling-machine", position = {x = 0.5, y = 0.5}, lab_active = false},
	{entity_id = "old-true", name = "old-true", type = "assembling-machine", position = {x = 1.5, y = 0.5}, lab_active = true},
	{entity_id = "no-field", name = "no-field", type = "assembling-machine", position = {x = 2.5, y = 0.5}},
}}
assert(drive("paste", 30).outcome == "pasted")
assert(at(0.5, 30.5).disabled_by_script == true, "a kept record that says false still pastes disabled by script")
assert(at(1.5, 30.5).disabled_by_script == false, "a kept record that says true pastes enabled")
assert(at(2.5, 30.5).disabled_by_script == false, "a record without the field pastes enabled")
print("PASS kept records: a selection a save already holds pastes the state it recorded")
