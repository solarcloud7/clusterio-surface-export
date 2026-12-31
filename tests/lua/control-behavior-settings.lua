local root = "docker/seed-data/external_plugins/surface_export/module/"
package.preload["modules/surface_export/core/entity-flags"] = function() return dofile(root .. "core/entity-flags.lua") end
package.preload["modules/surface_export/utils/ghost-settings"] = function() return {} end
package.preload["modules/surface_export/utils/machine-text"] = function() return dofile(root .. "utils/machine-text.lua") end
package.preload["modules/surface_export/utils/util"] = function() return { QUALITY_NORMAL = "normal" } end
package.preload["modules/surface_export/utils/game-utils"] = function() return {} end
package.preload["modules/surface_export/export_scanners/inventory-scanner"] = function() return {} end
package.preload["modules/surface_export/import_phases/connection_restoration"] = function()
	return dofile(root .. "import_phases/connection_restoration.lua")
end
package.preload["modules/surface_export/core/deserializer-items"] = function()
	return dofile(root .. "core/deserializer-items.lua")
end
package.preload["modules/surface_export/core/deserializer-behaviors"] = function()
	return dofile(root .. "core/deserializer-behaviors.lua")
end
package.preload["modules/surface_export/export_scanners/control-behavior-attributes"] = function()
	return dofile(root .. "export_scanners/control-behavior-attributes.lua")
end

defines = {
	inventory = { chest = 1 },
	wire_connector_id = { pole_copper = 1 },
	wire_origin = { player = 11, script = 22 },
}
local last_log
function log(message) last_log = message end

local Attributes = require("modules/surface_export/export_scanners/control-behavior-attributes")
local Scanner = dofile(root .. "export_scanners/connection-scanner.lua")
local Deserializer = dofile(root .. "core/deserializer.lua")

local UNREADABLE = {}
local function behavior(class_name, values, refuse_write)
	local writes = {}
	local object = setmetatable({}, {
		__index = function(_, key)
			if key == "object_name" then return class_name end
			if key == "writes" then return writes end
			local value = values[key]
			if value == UNREADABLE then error("Owner entity does not have " .. key) end
			return value
		end,
		__newindex = function(_, key, value)
			if refuse_write and refuse_write[key] then error("write refused: " .. key) end
			writes[#writes + 1] = key
			values[key] = value
		end,
	})
	return object
end
local function entity(name, cb)
	return {
		valid = true, name = name, type = name,
		get_control_behavior = function() return cb end,
		get_or_create_control_behavior = function() return cb end,
	}
end
local function same(a, b)
	if type(a) ~= "table" or type(b) ~= "table" then return a == b end
	for key, value in pairs(a) do if not same(value, b[key]) then return false end end
	for key in pairs(b) do if a[key] == nil then return false end end
	return true
end

do
	local slots = {
		[1] = {name = "iron-plate"},
		[3] = {name = "iron-plate", quality = "normal", comparator = "="},
		[5] = {name = "copper-plate", quality = "rare", comparator = "≥"},
	}
	local arm = entity("inserter")
	arm.position, arm.filter_slot_count = {x=1, y=2}, 5
	arm.get_filter = function(i) return slots[i] end
	local restored = {}
	arm.set_filter = function(i, filter) restored[i] = filter end
	local filters = Scanner.extract_entity_filters(arm)
	assert(#filters == 3 and filters[1].quality == nil and filters[3].quality == "rare")
	Deserializer.restore_entity_filters(arm, {entity_filters=filters})
	assert(same(restored, slots), "inserter filters changed slot, item, quality or comparison")
	arm.get_filter = function(i) if i == 2 then error("injected") end return slots[i] end
	-- The ship's settings are read separately, so a filter missing here refuses the transfer.
	assert(same(Scanner.extract_entity_filters(arm), filters), "one failed slot lost the others")
	arm.filter_slot_count = nil
	assert(#Scanner.extract_entity_filters(arm) == 0)
end

local INSERTER = "LuaInserterControlBehavior"
local source_values = {
	circuit_set_filters = true,
	circuit_read_hand_contents = false,
	circuit_enable_disable = false,
	circuit_hand_read_mode = 1,
	circuit_condition = { comparator = "<", constant = 3, first_signal = { type = "item", name = "iron-plate" } },
	input_networks = { red = false, green = true },
	circuit_stack_control_signal = nil,
	circuit_set_stack_size = UNREADABLE,
	logistic_condition = { holder = { __self = io.stdout } },
}
local captured = Scanner.extract_control_behavior(entity("bulk-inserter", behavior(INSERTER, source_values)))
assert(captured.circuit_set_filters == true, "a setting that is on must be exported")
assert(captured.circuit_read_hand_contents == false and captured.circuit_enable_disable == false,
	"a setting that is off must be exported as false, not left out")
assert(captured.circuit_hand_read_mode == 1 and captured.input_networks.red == false)
assert(captured.circuit_set_stack_size == nil, "an attribute the engine refuses to read must be left out")
assert(captured.logistic_condition == nil, "a value holding a game object must be left out")
assert(#captured.cleared_signals == 1 and captured.cleared_signals[1] == "circuit_stack_control_signal",
	"a signal that reads nil must be recorded as cleared")
print("PASS export: reads every listed attribute, keeps false, records cleared signals, drops unreadable and non-plain values")

local destination_values = {
	circuit_set_filters = false,
	circuit_read_hand_contents = true,
	circuit_enable_disable = true,
	circuit_stack_control_signal = { type = "virtual", name = "signal-S" },
}
local destination = behavior(INSERTER, destination_values)
Deserializer.restore_control_behavior(entity("bulk-inserter", destination), { control_behavior = captured })
assert(destination_values.circuit_set_filters == true, "a setting that is on must be written")
assert(destination_values.circuit_read_hand_contents == false and destination_values.circuit_enable_disable == false,
	"a setting that is off must be written over a destination that has it on")
assert(destination_values.circuit_stack_control_signal == nil, "a cleared signal must be cleared on the destination")
assert(same(destination_values.circuit_condition, source_values.circuit_condition))
print("PASS import: writes every exported setting, false included, and clears cleared signals")

local refused = behavior(INSERTER, {}, { circuit_enable_disable = true })
Deserializer.restore_control_behavior(entity("bulk-inserter", refused), { control_behavior = captured })
local wrote = {}
for _, name in ipairs(refused.writes) do wrote[name] = true end
assert(wrote.circuit_condition and wrote.input_networks and not wrote.circuit_enable_disable,
	"a refused write must not stop the settings before or after it")
print("PASS import: a write the engine refuses does not stop the remaining settings")

local MACHINE = "LuaAssemblingMachineControlBehavior"
local machine_source = { circuit_set_recipe = true, circuit_read_working = true, circuit_read_contents = false }
local machine_data = { control_behavior = Scanner.extract_control_behavior(entity("crusher", behavior(MACHINE, machine_source))) }
assert(machine_data.control_behavior.circuit_set_recipe == true)
local machine_values = { circuit_set_recipe = false }
local machine = entity("crusher", behavior(MACHINE, machine_values))
Deserializer.restore_control_behavior(machine, machine_data)
assert(machine_values.circuit_read_working == true, "an ordinary machine setting is written with the others")
assert(machine_values.circuit_set_recipe == false, "the circuit-set recipe must not be switched on before the machine's contents are restored")
assert(Deserializer.restore_deferred_control_behavior(machine, machine_data) == 1)
assert(machine_values.circuit_set_recipe == true, "the circuit-set recipe must be written by the deferred step")
assert(Deserializer.restore_deferred_control_behavior(machine, { control_behavior = { circuit_read_working = true } }) == 0)
assert(Deserializer.restore_deferred_control_behavior(machine, {}) == 0)
print("PASS import: the circuit-set recipe waits for the deferred step")

local DEFERRED = { circuit_set_recipe = true }
local classes = 0
for class_name, names in pairs(Attributes) do
	classes = classes + 1
	local values = {}
	for index, name in ipairs(names) do
		values[name] = (index % 3 == 0) and false or (index % 3 == 1) and { marker = class_name .. "." .. name } or index
	end
	local data = { control_behavior = Scanner.extract_control_behavior(entity("probe", behavior(class_name, values))) }
	local arrived = {}
	local target = entity("probe", behavior(class_name, arrived))
	Deserializer.restore_control_behavior(target, data)
	for _, name in ipairs(names) do
		if DEFERRED[name] then
			assert(arrived[name] == nil, class_name .. "." .. name .. " must wait for the deferred step")
		else
			assert(same(arrived[name], values[name]), class_name .. "." .. name .. " did not arrive as exported")
		end
	end
	Deserializer.restore_deferred_control_behavior(target, data)
	for _, name in ipairs(names) do
		assert(same(arrived[name], values[name]), class_name .. "." .. name .. " did not arrive after the deferred step")
	end
end
assert(classes >= 40, "expected every control-behaviour class in the table, got " .. classes)
print(string.format("PASS round trip: every attribute of all %d control-behaviour classes arrives as exported", classes))

local unknown = Scanner.extract_control_behavior(entity("future-entity", behavior("LuaFutureControlBehavior", {
	circuit_enable_disable = true, read_contents = true, brand_new_setting = true,
})))
assert(unknown == nil and last_log:find("LuaFutureControlBehavior", 1, true), "a class missing from the table must be named in the log")
print("PASS export: a control-behaviour class missing from the table is named in the log")

local old_payload = { control_behavior = {
	circuit_condition = { comparator = ">", constant = 1 },
	read_contents = true,
	empty_slots_signal_cleared = true,
	speaker_parameters = { playback_volume = 1 },
} }
local old_values = { empty_slots_signal = { type = "virtual", name = "signal-E" } }
Deserializer.restore_control_behavior(entity("steel-chest", behavior("LuaContainerControlBehavior", old_values)), old_payload)
assert(old_values.read_contents == true and old_values.circuit_condition.comparator == ">")
assert(old_values.empty_slots_signal == nil, "an older export's cleared-signal flag is still honoured")
assert(old_values.parameters.playback_volume == 1, "an older export's speaker parameters are still written")
print("PASS import: an export made before this change restores as before")

package.preload["modules/surface_export/utils/util"] = nil
package.loaded["modules/surface_export/utils/util"] = { QUALITY_NORMAL = "normal" }
package.loaded["modules/surface_export/utils/game-utils"] = { safe_get = function(object, key) return object[key] end }
package.loaded["modules/surface_export/export_scanners/inventory-scanner"] = { extract_all_inventories = function() return {} end }
package.loaded["modules/surface_export/import_phases/furnace_progress"] = {}
package.preload["modules/surface_export/export_scanners/entity-handlers-world"] = function()
	return dofile(root .. "export_scanners/entity-handlers-world.lua")
end
local Handlers = dofile(root .. "export_scanners/entity-handlers.lua")
for _, controlled in ipairs({true, false}) do
	local source = entity("programmable-speaker", nil)
	source.parameters = {
		playback_volume = 0.375, playback_mode = "local", allow_polyphony = false,
		volume_controlled_by_signal = controlled, volume_signal_id = {type = "virtual", name = "signal-C"},
	}
	source.alert_parameters = { show_alert = true, icon_signal_id = {type = "virtual", name = "signal-B"} }
	local data = Handlers["programmable-speaker"](source)
	assert(same(data.speaker_parameters, source.parameters), "speaker parameters missing from entity record")
	local copy = entity("programmable-speaker", nil)
	copy.get_control_behavior = function() error("entity parameters do not require a control behavior") end
	Deserializer.restore_entity_state(copy, {specific_data = data})
	assert(same(copy.parameters, source.parameters) and same(copy.alert_parameters, source.alert_parameters))
	local cb = behavior("LuaProgrammableSpeakerControlBehavior", {
		parameters = {playback_volume = 0}, circuit_parameters = {instrument_id = 1},
	})
	local settings = Scanner.extract_control_behavior(entity("programmable-speaker", cb))
	assert(settings.speaker_parameters == nil and settings.circuit_parameters.instrument_id == 1)
end
print("PASS speaker playback and signal settings belong to the entity, independently of the circuit")

local function turret(slots, dense, slot_error)
	return {
		valid = true, name = "railgun-turret", type = "ammo-turret",
		priority_targets = dense,
		ignore_unprioritised_targets = true,
		get_priority_target = function(slot)
			if slot_error then error("slot read refused") end
			return slots[slot]
		end,
		get_control_behavior = function() return nil end,
	}
end
local big, huge = { name = "big-metallic-asteroid" }, { name = "huge-metallic-asteroid" }
local sparse = Handlers.turret(turret({ [2] = big, [4] = huge }, { big, huge })).priority_targets
assert(#sparse == 2 and sparse[1].index == 2 and sparse[1].name == big.name and sparse[2].index == 4 and sparse[2].name == huge.name,
	"a target keeps the slot it was in")
local unread = Handlers.turret(turret({}, { big, huge }, true)).priority_targets
assert(#unread == 2 and unread[1].index == 1 and unread[2].index == 2 and unread[2].name == huge.name,
	"when slots cannot be read the targets are exported in order")
print("PASS export: a turret target keeps its slot, and falls back to list order when slots cannot be trusted")

local function target_sink(refuse_slot)
	local written = {}
	return written, {
		valid = true, name = "railgun-turret", type = "ammo-turret",
		set_priority_target = function(slot, name)
			if refuse_slot and slot == refuse_slot then error("slot refused") end
			written[slot] = name
		end,
	}
end
local written, sink = target_sink()
Deserializer.restore_entity_state(sink, { specific_data = { priority_targets = sparse } })
assert(written[2] == big.name and written[4] == huge.name and written[1] == nil, "targets are written to their own slots")
written, sink = target_sink(4)
Deserializer.restore_entity_state(sink, { specific_data = { priority_targets = sparse } })
assert(written[1] == big.name and written[2] == huge.name,
	"when a slot write is refused every target is written again in order")
print("PASS import: turret targets go to their own slots, or in order when a slot is refused")
