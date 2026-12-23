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

local function signal(name, count, quality)
	return {signal = {type = "virtual", name = name, quality = quality}, count = count}
end

do
	local signals = env.require("utils/signal-stability")
	local normal, rare = signal("signal-S", 3), signal("signal-S", 7, "rare")
	local snapshot = signals.snapshot({normal, rare})
	assert(snapshot[signals.signal_key(normal.signal)] == 3 and snapshot[signals.signal_key(rare.signal)] == 7,
		"two qualities of one signal share a key")
	assert(next(signals.snapshot(nil)) == nil, "a missing register is not empty")
	assert(signals.registers_equal({a = 1, b = 2}, {b = 2, a = 1}))
	for _, other in ipairs({{a = 1}, {a = 1, b = 3}, {a = 1, b = 2, c = 1}}) do
		assert(not signals.registers_equal({a = 1, b = 2}, other), "different registers compare equal")
	end
	print("PASS circuit registers compare by signal, quality and count")
end

do
	local latch = env.require("import_phases/latch_rearm")
	local captured = {signal("signal-S", 47), signal("signal-Q", -7), signal("signal-R", 3, "rare")}
	local rules = {conditions = {{first_signal = captured[1].signal, comparator = ">", constant = 0}},
		outputs = {{signal = captured[1].signal, copy_count_from_input = true}},
		else_outputs = {{signal = captured[2].signal, constant = 1}}, future_field = "kept"}
	local function decider(status)
		local state, seeds = {parameters = rules, signals_last_tick = captured}, {}
		local behavior = setmetatable({}, {__index = state, __newindex = function(_, key, value)
			assert(key == "parameters")
			state.parameters = value
			if value ~= rules then seeds[#seeds + 1] = value end
		end})
		local entity = {valid = true, surface = {index = 5}, status = status, get_control_behavior = function() return behavior end}
		return {entity = entity, entity_id = 1, captured_outputs = captured, captured_parameters = rules}, state, seeds
	end
	-- change(stage, item, state, job) runs before each stage.
	local function restore(change, sibling)
		local item, state, seeds = decider(1)
		local job = {version = 2, stage = "preflight", items = {item, sibling}}
		env.storage = {latch_rearm_jobs = {job = job}}
		for _ = 1, 8 do
			if not env.storage.latch_rearm_jobs.job then break end
			change(job.stage, item, state, job)
			assert(latch.pending_on_surface(5) == item.entity.valid and not latch.pending_on_surface(6), "unfinished circuit memory does not block an export")
			env.game.tick = env.game.tick + 100
			latch.process_tick()
		end
		assert(not env.storage.latch_rearm_jobs.job and not latch.pending_on_surface(5), "circuit memory never finished")
		assert(state.parameters == rules or not item.entity.valid, "the seed replaced the player's rules")
		return env.storage.latch_rearm_results.job, seeds
	end
	local dark, _, dark_seeds = decider(2)
	local result, seeds = restore(function() end, dark)
	assert(result.rearmed == 1 and result.failed == 1 and #dark_seeds == 0 and dark.outcome:find("no_power", 1, true),
		"an unpowered decider held back a working one or was seeded")
	local seed = seeds[1]
	assert(#seeds == 1 and #seed.outputs == 3 and #seed.else_outputs == 0 and seed.future_field == "kept")
	assert(seed.conditions[1].comparator == ">=" and seed.conditions[1].constant == -2147483648, "the seed can fail to fire")
	for index, output in ipairs(seed.outputs) do
		assert(output.signal == captured[index].signal and output.constant == captured[index].count and output.copy_count_from_input == false,
			"the seed does not write the captured signals")
	end
	assert(rules.outputs[1].copy_count_from_input and #rules.else_outputs == 1 and rules.conditions[1].constant == 0, "seeding changed the captured rules")
	result = restore(function(stage, _, state) if stage == "verify" then state.signals_last_tick = {captured[1]} end end)
	assert(result.resumed == 1 and result.failed == 0, "a register its own rules changed was not reported as resumed")
	for name, change in pairs({
		["power lost before the seed was read"] = function(stage, item) if stage == "seed_verify" then item.entity.status = 3 end end,
		["seed read back wrong"] = function(stage, _, state) if stage == "seed_verify" then state.signals_last_tick = {captured[1]} end end,
		["job saved by an older version"] = function(stage, _, _, job) if stage == "preflight" then job.version, job.stage = nil, "seed" end end,
		["decider removed"] = function(stage, item) if stage == "seed_verify" then item.entity.valid = false end end,
	}) do
		result = restore(change)
		assert(result.failed == 1 and result.rearmed == 0 and result.resumed == 0, name .. ": counted as restored")
	end
	print("PASS circuit memory counts as restored only after a powered decider reads back the captured signals")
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
