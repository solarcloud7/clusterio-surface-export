-- The real Gateway guard, Gateway settings upload, circuit memory and blueprint comparison modules.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local env = setmetatable({storage = {}, game = {tick = 100}, log = function() end,
	defines = {entity_status = {working = 1, no_power = 2, low_power = 3}}}, {__index = _G})
local loaded = {["core/async-processor"] = {}, ["interfaces/gui/debug-controls"] = {},
	["interfaces/gui/gateway-transfer"] = {refresh_open = function() end}, ["core/planet-route"] = {recheck = function() end}}
env.require = function(name)
	local key = name:gsub("^modules/surface_export/", "")
	if not loaded[key] then loaded[key] = assert(loadfile(root .. key .. ".lua", "t", env))() end
	return loaded[key]
end
env.helpers = {json_to_table = env.require("core/json").decode}
local function refuses(reason, fn, ...)
	local ok, err = pcall(fn, ...)
	assert(not ok and tostring(err):find(reason, 1, true), "expected '" .. reason .. "', got " .. tostring(err))
end

do
	local guard = env.require("core/gateway-guard")
	local starts, start_error = 0, nil
	local function start()
		starts = starts + 1
		return not start_error, start_error
	end
	for index, case in ipairs({
		{docked = true, aboard = 0},
		{docked = true, aboard_players = {"a", "b"}, aboard_characters = 0, aboard = 2},
		{docked = true, aboard_players = {}, aboard_characters = 1, aboard = 1},
		{docked = true, aboard_players = {"a"}, aboard_characters = 1, aboard = 1},
		{docked = false, refused = "not_docked", aboard = 0},
		{docked = true, in_flight = true, refused = "in_flight", aboard = 0},
	}) do
		case.start_fn, starts = start, 0
		local decision = guard.evaluate(case)
		assert(starts == 0, "case " .. index .. ": asking about a transfer started it")
		assert(decision.allowed == not case.refused and decision.reason == (case.refused or "ok"), "case " .. index .. ": wrong decision")
		assert(decision.passenger_count == case.aboard, "case " .. index .. ": wrong passenger count")
		local result = guard.guard_and_transfer(case)
		assert(result.started == not case.refused and result.reason == decision.reason and starts == (case.refused and 0 or 1),
			"case " .. index .. ": a refused transfer started, or an allowed one did not start once")
	end
	start_error = "boom"
	local failed = guard.guard_and_transfer{docked = true, start_fn = start}
	assert(failed.allowed and not failed.started and failed.start_err == "boom", "a failed start was reported as started")
	print("PASS the Gateway starts only a docked platform that is not in flight, and passengers do not block it")
end

do
	local remote = env.require("interfaces/remote/configure-gateways")
	local staging = env.require("core/gateway-config-staging")
	local begin, chunk, commit = remote.configure_gateways_begin, remote.configure_gateways_chunk, remote.configure_gateways_commit
	local payload = '{"surfexp_gateway_1":{"targets":[]},"surfexp_gateway_2":{"targets":[]}}'
	local checksum = env.require("utils/string-utils").simple_checksum(payload)
	local function staged() return env.storage.surface_export_gateway_staging end
	begin("a", 3, checksum)
	chunk("a", 2, payload:sub(21, 40))
	chunk("a", 1, payload:sub(1, 20))
	assert(chunk("a", 3, payload:sub(41)).received == 3)
	local result = commit("a", '["surfexp_gateway_1"]')
	local config = env.storage.surface_export_config
	assert(config.gateways.surfexp_gateway_1 and config.gateways.surfexp_gateway_2 and config.active_gateways[1] == "surfexp_gateway_1",
		"the uploaded settings were not stored")
	assert(result.ok and result.gateways == 2 and result.bytes == #payload and not staged())
	env.storage.surface_export_config = nil
	begin("b", 2, checksum)
	chunk("b", 1, "part")
	refuses("already received", chunk, "b", 1, "part")
	refuses("must be an integer", chunk, "b", 9, "part")
	refuses("incomplete", commit, "b")
	assert(not staged(), "a refused upload kept its parts")
	begin("c", 1, checksum)
	begin("d", 1, checksum)
	refuses("superseded", chunk, "c", 1, payload)
	chunk("d", 1, payload .. "x")
	refuses("checksum mismatch", commit, "d")
	assert(not env.storage.surface_export_config, "a refused upload changed the Gateway settings")
	begin("e", 1, checksum)
	env.game.tick = env.game.tick + staging.STAGING_MAX_AGE_TICKS
	staging.prune()
	assert(staged(), "a current upload was dropped")
	env.game.tick = env.game.tick + 1
	staging.prune()
	assert(not staged(), "an abandoned upload blocks the next one")
	print("PASS Gateway settings apply only from a complete, current upload with the right checksum")
end

do
	local memory = env.require("import_phases/circuit_memory")
	local wires = {circuit_red = 1, circuit_green = 2, combinator_output_red = 3, combinator_output_green = 4}
	env.defines.wire_connector_id = wires
	local made
	-- One combinator, wired by its red output only.
	local function combinator(id, outputs)
		local rules = {id = id}
		local behavior = {parameters = rules, signals_last_tick = outputs}
		local out = {connection_count = 1}
		local entity = {valid = true, type = "arithmetic-combinator", status = 1, position = {x = id, y = 0}, force = "player",
			unit_number = id, get_control_behavior = function() return behavior end,
			get_or_create_control_behavior = function() return behavior end, get_wire_connector = function(which) return which == wires.combinator_output_red and out or nil end}
		entity.surface = {index = 5, platform = {index = 7}, create_entity = function(spec)
			local source = {valid = true, name = spec.name, position = spec.position, slots = {}, wired = {}}
			source.get_or_create_control_behavior = function()
				return {get_section = function() return {set_slot = function(i, slot) source.slots[i] = slot end} end}
			end
			source.get_wire_connector = function(which) return {connect_to = function(target) source.wired[which] = target return true end} end
			source.destroy = function() source.valid = false end
			made[#made + 1] = source
			return source
		end}
		return entity, behavior, rules, out
	end
	local saved = {{signal = {name = "iron-plate", quality = "rare"}, count = 47}, {signal = {type = "virtual", name = "signal-Q"}, count = -7}}
	local function start()
		made = {}
		local a, a_behavior, a_rules, out = combinator(1, {})
		local b, b_behavior, b_rules = combinator(2, {{signal = {name = "coal"}, count = 9}})
		local m = {valid = true, unit_number = 4, surface = a.surface, position = {x = 4, y = 0}, type = "assembling-machine",
			control = {circuit_set_recipe = false}}
		a.surface.valid = true
		m.get_or_create_control_behavior = function() return m.control end
		a.maker, a.machine, a.electric_buffer_size, a.energy = m, m.control, 71, 4
		env.storage, env.game.tick = {}, 100
		memory.schedule({job_id = "job", platform_name = "ship", target_surface = a.surface, entity_map = {a, b, {valid = true}, m}, entities_to_create = {
			{entity_id = 1, type = a.type, specific_data = {output_signals = saved}}, {entity_id = 2, type = b.type}, {entity_id = 3, type = "lamp"},
			{entity_id = 5, type = "entity-ghost", control_behavior = {circuit_set_recipe = true}},
			{entity_id = 4, type = "assembling-machine", control_behavior = {circuit_set_recipe = true}}}})
		assert(memory.pending_on_surface(5), "another trip would leave the saved outputs behind")
		env.game.tick = 102
		memory.process_tick()
		assert(a_behavior.parameters == a_rules, "circuits continued before the belts could be read")
		return a, a_behavior, a_rules, b_behavior, b_rules, out
	end
	local function tick(n) env.game.tick = env.game.tick + (n or 1) memory.process_tick() end
	local function finished() return next(env.storage.latch_rearm_jobs) == nil end

	local a, ab, ar, bb, br, out = start()
	tick()
	assert(ab.parameters == nil and bb.parameters == nil and #made == 1, "a combinator that remembered nothing kept what it held on the copy")
	assert(memory.pending_on_surface(5) and not memory.pending_on_surface(6), "unfinished circuit memory does not block an export")
	assert(a.energy == 71, "a combinator short of power would skip the ticks that restore it")
	local source = made[1]
	assert(source.name == "constant-combinator" and source.wired[wires.circuit_red] == out and source.wired[wires.circuit_green] == nil,
		"the saved outputs do not reach the wires the combinator writes to")
	local first, second = source.slots[1], source.slots[2]
	assert(first.min == 47 and first.value.type == "item" and first.value.name == "iron-plate" and first.value.quality == "rare")
	assert(second.min == -7 and second.value.type == "virtual" and second.value.name == "signal-Q" and second.value.quality == "normal")
	tick()
	assert(ab.parameters == ar and bb.parameters == br and source.valid and not finished(), "the source left before the rules could read it")
	assert(not a.machine.circuit_set_recipe, "an idle machine drops its recipe while its circuit is still empty")
	tick()
	assert(not source.valid and finished() and not memory.pending_on_surface(5), "a temporary combinator stayed on the ship")
	assert(a.machine.circuit_set_recipe, "the circuit no longer chooses the machine's recipe")

	a, ab, ar = start()
	a.type = "selector-combinator"
	tick()
	assert(ab.parameters.operation == "count", "a selector without rules passes its input on")
	tick()
	assert(ab.parameters == ar)

	-- A stopped ship can still upgrade a machine, and a restarted server recovers first.
	a, ab, ar = start()
	env.game.tick = 200
	memory.process_tick(true)
	assert(ab.parameters == ar, "a restore began while the server was still recovering")
	memory.process_tick()
	local upgraded = {circuit_set_recipe = false}
	a.maker.valid = false
	a.surface.find_entities_filtered = function(where)
		assert(where.type == "assembling-machine" and where.position.x == 4)
		return {{get_or_create_control_behavior = function() return upgraded end}}
	end
	for _ = 1, 2 do env.game.tick = env.game.tick + 1 memory.process_tick(true) end
	assert(ab.parameters == ar and finished(), "a started restore waited for the recovery")
	assert(upgraded.circuit_set_recipe, "an upgraded machine no longer takes its recipe from the circuit")

	-- Losing one combinator or failing half way must never leave another without its rules.
	a, _, _, bb, br = start()
	tick()
	a.valid = false
	tick() tick()
	assert(bb.parameters == br and finished(), "a removed combinator held back the others")
	a, ab, ar, bb, br = start()
	a.surface.create_entity = function() error("no room") end
	tick() tick() tick()
	assert(ab.parameters == ar and bb.parameters == br and finished(), "a failed step left cleared rules")
	print("PASS circuits continue from the saved outputs and every combinator gets its rules back")
end

do
	local diff = env.require("export_scanners/blueprint-diff")
	local ghost = {entity_id = 27, specific_data = {ghost_settings = {}}}
	local function findings()
		return diff.findings_for({name = "arithmetic-combinator", recipe = "iron-plate", wires = {{1, 1, 2, 1}}},
			ghost, "entity-ghost", {x = 0, y = 0}, 27)
	end
	local lost = findings()
	assert(#lost == 1 and lost[1].property == "wires", "a ghost's lost wires were not reported")
	ghost.circuit_connections = {}
	assert(#findings() == 0, "a ghost's saved settings and wires were reported lost")
	print("PASS a ghost's saved settings cover everything in its blueprint except its wires")

	-- Entity type, blueprint field, what the export holds, and whether the field is reported lost.
	for index, case in ipairs({
		{"container", "unknown_field", {}, true},
		{"container", "direction", {}, false},
		{"space-platform-hub", "schedule", {}, false},
		{"assembling-machine", "recipe", {recipe = "gear"}, false},
		{"infinity-pipe", "infinity_settings", {infinity_pipe_filter = {}}, false},
		{"asteroid-collector", "chunk-filter", {entity_filters = {}}, false},
		{"asteroid-collector", "chunk-filter", {}, true},
		{"display-panel", "control_behavior", {display_panel_messages = {}}, false},
		{"arithmetic-combinator", "control_behavior", {display_panel_messages = {}}, true},
		{"underground-belt", "type", {belt_to_ground_type = "output"}, false},
		{"underground-belt", "type", {}, true},
		{"loader", "type", {loader_type = "output"}, false},
		{"loader-1x1", "type", {loader_type = "output"}, false},
		{"entity-ghost", "type", {loader_type = "output"}, false},
		{"entity-ghost", "type", {ghost_name = "underground-belt"}, true},
		{"turbo-loader", "type", {}, true},
	}) do
		local reported = diff.findings_for({name = "machine", [case[2]] = "value"}, {type = case[1], specific_data = case[3]}, case[1])
		assert((#reported == 1) == case[4], "case " .. index .. ": " .. case[2] .. " on " .. case[1])
	end
	assert(#diff.findings_for({name = "machine", recipe_quality = "normal"}, {}, "assembling-machine") == 0, "a default was reported lost")
	local area = diff.bounding_area({{position = {x = 1, y = 2}}, {position = {x = 5, y = -3}}})
	assert(area[1][1] == -3 and area[1][2] == -7 and area[2][1] == 9 and area[2][2] == 6 and not diff.bounding_area({}))
	print("PASS the blueprint comparison reports the fields an export does not hold")
end
