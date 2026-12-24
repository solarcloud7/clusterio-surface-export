-- The real Gateway guard, Gateway settings upload, circuit memory and ship settings modules.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local env = setmetatable({storage = {}, game = {tick = 100}, log = function() end,
	defines = {entity_status = {working = 1, no_power = 2, low_power = 3}, wire_connector_id = {circuit_red = 1, circuit_green = 2, pole_copper = 5}}}, {__index = _G})
local loaded = {["core/async-processor"] = {}, ["interfaces/gui/debug-controls"] = {},
	["interfaces/gui/gateway-transfer"] = {refresh_open = function() end}, ["core/planet-route"] = {recheck = function() end}}
local sent = {}
loaded["modules/clusterio/api"] = {send_json = function(channel, message) sent[#sent + 1] = {channel = channel, message = message} end}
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
	assert(#sent == 0, "an upload has no original, so nothing is reported")

	-- The answer to the release was sent before. What a circuit loses after it needs a message of its own.
	local function transfer()
		sent = {}
		a, ab, ar, bb, br = start()
		env.storage.latch_rearm_jobs[5].transfer_id = "1:7"
		a.name = "arithmetic-combinator"
	end
	local function report(code, count, text)
		assert(#sent == 1 and sent[1].channel == "surface_export_arrival_warnings" and sent[1].message.transfer_id == "1:7", "expected one message, got " .. #sent)
		local list = sent[1].message.warnings
		assert(#list == 1 and list[1].code == code and list[1].count == count and list[1].text:find(text, 1, true) == 1, list[1].text)
	end
	transfer()
	local refusing, stored = true, nil
	setmetatable(ab, {__index = function(_, key) if key == "parameters" then return stored end end,
		__newindex = function(_, _, value) if value and refusing then error("engine words") end stored = value end})
	stored, ab.parameters = ar, nil
	stored = ar
	tick() tick() tick()
	report("circuit_rules", 1, "arithmetic-combinator at (1.0, 0.0) cannot get its settings back, so its circuit stays empty. The ship cannot be sent again")
	tick(60) tick() tick(60) tick()
	assert(#sent == 1 and not finished() and memory.pending_on_surface(5), "every try was reported, or the ship may leave without its rules")
	refusing = false
	tick(60) tick()
	assert(ab.parameters == ar and finished() and #sent == 1)
	transfer()
	a.surface.create_entity = function() error("no room") end
	tick() tick() tick()
	report("circuit_memory", 1, "The circuits of the ship could not get back everything they remembered.")
	transfer()
	tick() tick() tick()
	assert(finished() and #sent == 0, "a healthy arrival was reported")
	print("PASS a circuit that stays empty after the release is reported once, with its position")
	print("PASS circuits continue from the saved outputs and every combinator gets its rules back")
end

do
	local settings = env.require("validators/ship-settings")
	local plan, broken, marked
	local world = {find_entities_filtered = function() return {marked} end}
	env.table_size = function(t) local n = 0 for _ in pairs(t) do n = n + 1 end return n end
	env.game.create_inventory = function()
		return {{set_stack = function() end,
			create_blueprint = function() return plan.owners end,
			get_blueprint_entities = function() return not broken and plan.entities or nil end}, destroy = function() end}
	end
	-- One machine, one inserter that a wire joins, and a wall. The copy numbers them differently.
	local function ship(first)
		plan = {owners = {}, entities = {
			{entity_number = 1, name = "assembling-machine-3", position = {x = 0, y = 0}, recipe = "gear", control_behavior = {set_recipe = true, limit = 0.1}},
			{entity_number = 2, name = "inserter", position = {x = 2, y = 0}, filters = {{index = 1, name = "iron-plate"}},
				control_behavior = {arithmetic_conditions = {operation = "*"}, sections = {{group = "Shared", filters = {{index = 1, count = 5}}}}},
				wires = {{2, 1, 1, 1}}},
			{entity_number = 3, name = "stone-wall", position = {x = 4, y = 0}}}}
		for i, blueprint in ipairs(plan.entities) do plan.owners[i] = {valid = true, unit_number = first + i, name = blueprint.name, position = blueprint.position} end
		return plan.entities, plan.owners
	end
	local records = {
		{entity_id = 11, name = "assembling-machine-3", type = "assembling-machine", position = {x = 0, y = 0}, force = "player"},
		{entity_id = 12, name = "inserter", type = "inserter", position = {x = 2, y = 0}, force = "player"},
		{entity_id = 13, name = "stone-wall", type = "wall", position = {x = 4, y = 0}, force = "player"}}
	ship(10)
	local original = settings.pack(settings.read(world, records))
	assert(#original.combinations == 2 and not original.machines.entity_13, "a wall without settings was listed")
	original = env.helpers.json_to_table(env.require("core/json").encode(original))
	local function check(text, change, groups)
		local entities, owners = ship(50)
		if change then change(entities, owners) end
		local map = {[11] = owners[1], [12] = owners[2], [13] = owners[3]}
		local found, unknown = settings.differences(original, settings.read(world, records, map), records, groups)
		assert(not unknown and #found == (text and 1 or 0), (text or "no difference") .. ": " .. table.concat(found, " | "))
		assert(not text or found[1]:find(text, 1, true), found[1])
	end
	check()
	check(nil, function(e) e[1].wires, e[2].wires = {{1, 1, 2, 1}}, {{2, 1, 1, 1}} end)
	check(nil, function(e) e[1].control_behavior.set_recipe = nil e[2].control_behavior.arithmetic_conditions.first_constant = 0 end)
	check("assembling-machine-3 at (0.0, 0.0) differs in its recipe: original gear, copy pipe", function(e) e[1].recipe = "pipe" end)
	check("assembling-machine-3 at (0.0, 0.0) differs in its recipe: original gear, copy none", function(e) e[1].recipe = nil end)
	check("assembling-machine-3 at (0.0, 0.0) differs in its circuit setting limit: original 0.1, copy 0.2", function(e) e[1].control_behavior.limit = 0.2 end)
	check("inserter at (2.0, 0.0) differs in its circuit setting arithmetic_conditions: original ", function(e) e[2].control_behavior.arithmetic_conditions.first_constant = 1 end)
	check("stone-wall at (4.0, 0.0) differs in its setting anything_new: original none, copy true", function(e) e[3].anything_new = true end)
	check("assembling-machine-3 at (0.0, 0.0) differs in its wires: original red wire to inserter at (2.0, 0.0), copy none", function(e) e[2].wires = nil end)
	check("assembling-machine-3 at (0.0, 0.0) differs in its wires: original red wire to inserter at (2.0, 0.0), copy red wire to inserter at (2.0, 0.0) at another connector", function(e) e[2].wires = {{2, 2, 1, 1}} end)
	check("inserter at (2.0, 0.0) differs in its wires: original none, copy red wire to stone-wall at (4.0, 0.0)", function(e) e[3].wires = {{3, 1, 2, 1}} end)
	local function restocked(e) e[2].control_behavior.sections[1].filters[1].count = 9 end
	check("inserter at (2.0, 0.0) differs in its request list Shared: original ", restocked)
	check(nil, restocked, {player = {joined = {Shared = true}}})
	check("inserter at (2.0, 0.0) differs in its request list Shared: original ", restocked, {enemy = {joined = {Shared = true}}})
	local function filtered(e) e[2].filters[1].name = "coal" end
	check("inserter at (2.0, 0.0) differs in its filters: original ", filtered)
	records[2].control_behavior = {circuit_set_filters = true}
	check("inserter at (2.0, 0.0) differs in its filters: original ", filtered)
	records[2].circuit_connections = {{}}
	ship(10)
	original = settings.pack(settings.read(world, records))
	check(nil, filtered)
	-- A circuit changes nothing on a machine that is not built yet.
	records[1].type, records[2].type = "entity-ghost", "entity-ghost"
	ship(10)
	original = settings.pack(settings.read(world, records))
	check("inserter at (2.0, 0.0) differs in its filters: original ", filtered)
	check("planned assembling-machine-3 at (0.0, 0.0) differs in its circuit setting set_recipe: original true, copy none", function(e) e[1].control_behavior.set_recipe = nil end)
	records[1].type, records[2].type = "assembling-machine", "inserter"
	records[2].control_behavior, records[2].circuit_connections = nil, nil

	-- The game leaves an inserter marked for removal out of the blueprint, and its wire too.
	local function mark(first, change)
		local entities, owners = ship(first)
		local parameters = {first_signal = "copper", second_constant = 3, fulfilled = true}
		marked = {valid = true, unit_number = first + 2, name = "inserter", type = "inserter", filter_slot_count = 1,
			get_filter = function() return {name = "iron-plate", quality = "rare", comparator = "="} end,
			get_control_behavior = function() return {object_name = "LuaArithmeticCombinatorControlBehavior", parameters = parameters} end,
			get_wire_connectors = function() return {{wire_type = 1, connections = {{target = {owner = owners[1], wire_connector_id = 1}}}}} end}
		table.remove(owners, 2)
		table.remove(entities, 2)
		if change then change(marked, parameters) end
		return {[11] = owners[1], [12] = marked, [13] = owners[2]}
	end
	mark(10)
	original = settings.pack(settings.read(world, records))
	local function check_marked(text, change)
		local map = mark(50, change)
		local found = settings.differences(original, settings.read(world, records, map), records)
		assert(#found == (text and 1 or 0) and (not text or found[1]:find(text, 1, true)), (text or "no difference") .. ": " .. table.concat(found, " | "))
	end
	records[2].type = "entity-ghost"
	refuses("no settings for planned inserter at (2.0, 0.0)", settings.read, world, records)
	records[2].type = "inserter"
	check_marked(nil, function(_, parameters) parameters.first_constant = 0 end)
	check_marked("inserter at (2.0, 0.0) differs in its filters: original ", function(e) e.get_filter = function() end end)
	-- A circuit already sees other cargo on the copy.
	check_marked(nil, function(_, parameters) parameters.fulfilled = false end)
	local function collector(chunk)
		return function(e) e.type, e.get_filter = "asteroid-collector", function() return {name = chunk} end end
	end
	local before = original
	for _, held in ipairs({true, false}) do
		records[2].control_behavior, records[2].circuit_connections = {set_filter = true}, held and {{}} or nil
		mark(10, collector("ice-chunk"))
		original = settings.pack(settings.read(world, records))
		check_marked(not held and "inserter at (2.0, 0.0) differs in its filters: original " or nil, collector("metal-chunk"))
	end
	original, records[2].control_behavior = before, nil
	check_marked("inserter at (2.0, 0.0) differs in its setting spoil_priority: original none, copy fresh-first", function(e) e.inserter_spoil_priority = "fresh-first" end)
	refuses("no answer", check_marked, nil, function(e) e.get_filter = function() error("no answer") end end)
	check_marked("inserter at (2.0, 0.0) differs in its circuit setting parameters: original ", function(_, parameters) parameters.second_constant = 4 end)
	check_marked("assembling-machine-3 at (0.0, 0.0) differs in its wires: original red wire to inserter at (2.0, 0.0), copy none", function(e) e.get_wire_connectors = function() return {} end end)

	local lost, unknown = settings.differences(nil, {}, records)
	assert(#lost == 1 and unknown, "a ship without a reading was approved")
	marked = nil
	ship(10)
	plan.owners[3].unit_number = 99
	refuses("stone-wall at (4.0, 0.0) was not saved", settings.read, world, records)
	broken = true
	refuses("returned no blueprint", settings.read, world, records)
	print("PASS every setting and wire in the game's own blueprint must reach the copy")
end
