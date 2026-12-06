local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local logs = {}
local modules = {}
local env = setmetatable({storage = {locked_platforms = {}, async_jobs = {}}, game = {tick = 100}, log = function(m) logs[#logs + 1] = m end,
	prototypes = {item = {["iron-plate"] = {}, ["copper-plate"] = {}}, quality = {normal = {}}}},
	{__index = _G})
env.require = function(path)
	local name = path:match("^modules/surface_export/(.*)$") or path
	if modules[name] then return modules[name] end
	modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))()
	return modules[name]
end
modules["core/deserializer"] = {restore_item_properties = noop}
modules["utils/game-utils"] = {QUALITY_NORMAL = "normal", BELT_ENTITY_TYPES = {["transport-belt"] = true}}
modules["utils/util"] = {QUALITY_NORMAL = "normal", pcall_warn = function(_, fn) assert(pcall(fn)) end,
	make_quality_key = function(n, q) return n .. "/" .. q end}
modules["utils/version-compat"] = {belt_force_insert_at = function(line, position, stack, count)
	line.force_insert_at(position, stack, count)
end}
modules["export_scanners/inventory-scanner"] = {
	new_item_state_cache = function() return {} end,
	release_item_state_cache = noop,
	capture_item_state = function() return nil end,
}
modules["export_scanners/source-cargo-integrity"] = {record = noop}
local restorer = env.require("modules/surface_export/import_phases/belt_restoration")
local cargo = env.require("modules/surface_export/core/source-belt-cargo")

local next_uid = 9000
local function line(internal)
	local self = {internal = internal, items = {}, line_length = 1}
	self.line_equals = function(other) return other.internal == internal end
	self.get_detailed_contents = function()
		local rows = {}
		for _, it in ipairs(self.items) do
			rows[#rows + 1] = {unique_id = it.uid, position = 0.5,
				stack = {valid_for_read = true, name = it.name, count = 1, quality = {name = "normal"}}}
		end
		return rows
	end
	self.clear = function() self.items = {} end
	self.force_insert_at = function(_, stack)
		next_uid = next_uid + 1
		self.items[#self.items + 1] = {uid = next_uid, name = stack.name}
	end
	return self
end
local function belt(unit, lanes)
	local lines = {}
	for li, internal in ipairs(lanes) do lines[li] = line(internal) end
	local self = {valid = true, unit_number = unit, name = "transport-belt", type = "transport-belt", surface_index = 1,
		position = {x = unit, y = 0}, prototype = {belt_speed = 1 / 256}, belt_neighbours = {inputs = {}, outputs = {}}, lines = lines}
	self.get_max_transport_line_index = function() return #lines end
	self.get_transport_line = function(li) return lines[li] end
	return self
end
local function feed(from, to)
	from.belt_neighbours.outputs[#from.belt_neighbours.outputs + 1] = to
	to.belt_neighbours.inputs[#to.belt_neighbours.inputs + 1] = from
end
local function put(b, li, uid, name)
	b.lines[li].items[#b.lines[li].items + 1] = {uid = uid, name = name or "iron-plate"}
end
local function unreadable_neighbours(b)
	b.belt_neighbours = nil
	return setmetatable(b, {__index = function(_, key)
		if key == "belt_neighbours" then error("belt_neighbours is not available") end
	end})
end
local function pairs_of(belts)
	local out = {}
	for _, b in ipairs(belts) do out[#out + 1] = {entity = b, id = "e" .. b.unit_number} end
	return out
end

local function membership(groups)
	local parts = {}
	for _, g in ipairs(groups) do
		local members = {}
		for _, m in ipairs(g.members) do members[#members + 1] = m.id .. "/" .. m.li end
		parts[#parts + 1] = table.concat(members, ",")
	end
	return table.concat(parts, "|")
end
local function slots(groups)
	local out = {}
	for gi, g in ipairs(groups) do
		local s = g.item_source_positions
		for si, slot in ipairs(g.slots) do
			out[#out + 1] = gi .. ":" .. slot.n .. "@" .. tostring(s[(si - 1) * 3 + 1]) .. "/" .. tostring(s[(si - 1) * 3 + 2])
		end
	end
	return table.concat(out, " ")
end
local function line_equals_membership(belt_pairs)
	local groups = {}
	for _, bp in ipairs(belt_pairs) do
		for li = 1, bp.entity.get_max_transport_line_index() do
			local l = bp.entity.get_transport_line(li)
			local target
			for _, g in ipairs(groups) do if l.line_equals(g.rep) then target = g break end end
			if not target then target = {rep = l, members = {}} groups[#groups + 1] = target end
			target.members[#target.members + 1] = {id = bp.id, li = li}
		end
	end
	return membership(groups)
end
local function listed_entries(job)
	local count = 0
	for _, entity_data in ipairs(job.export_data.entities) do
		for _, line_data in ipairs((entity_data.specific_data or {}).items or {}) do count = count + #line_data.items end
	end
	return count
end
local function physical(belts)
	local count, seen = 0, {}
	for _, b in ipairs(belts) do
		for _, l in ipairs(b.lines) do
			for _, it in ipairs(l.items) do
				if not seen[it.uid] then seen[it.uid] = true count = count + 1 end
			end
		end
	end
	return count
end

local job_counter = 0
local function staggered(belts, budget)
	job_counter = job_counter + 1
	local job = {job_id = "job-" .. job_counter, platform_index = job_counter, platform_uid = "uid:" .. job_counter,
		platform_name = "Ship", census = {}, export_data = {entities = {}}, belt_entities = {}}
	for i, b in ipairs(belts) do
		job.export_data.entities[i] = {entity_id = "e" .. b.unit_number, name = b.name}
		job.belt_entities[i] = b
	end
	local lock = {kind = "transfer", transfer_job_id = job.job_id, platform_name = "Ship"}
	env.storage.locked_platforms[job.platform_index] = lock
	env.storage.async_jobs[job.job_id] = job
	logs = {}
	local state = cargo.begin(job)
	local ok, err = pcall(function() while not cargo.step(job, budget) do end end)
	local run = {job = job, lock = lock, state = state, ok = ok, err = err}
	if ok then
		cargo.finish(job)
		run.groups = job.export_data.belt_side_groups
	else
		run.groups = lock.cleared_belts.groups
	end
	run.trace = table.concat(logs, "\n")
	return run
end
local function surface_of(belts)
	return {valid = true, index = 1, find_entities_filtered = function() return belts end}
end

local function check(case)
	local label = case.label
	local belts = case.build()
	local belt_pairs = pairs_of(belts)
	assert(line_equals_membership(belt_pairs) == case.line_equals,
		label .. ": line_equals classes " .. line_equals_membership(belt_pairs))

	logs = {}
	local captured_ok, captured = pcall(restorer.capture_side_groups, belt_pairs)
	local capture_trace = table.concat(logs, "\n")
	local expect = case.capture
	if expect.refused then
		assert(not captured_ok and tostring(captured):find(expect.refused, 1, true),
			label .. ": the export capture must refuse: " .. tostring(captured))
	else
		assert(captured_ok, label .. ": the export capture threw: " .. tostring(captured))
		assert(membership(captured) == expect.membership, label .. ": export capture groups " .. membership(captured))
		assert(slots(captured) == expect.slots, label .. ": export capture slots " .. slots(captured))
		assert(capture_trace:find(expect.how, 1, true), label .. ": export capture log " .. capture_trace)
	end
	assert((capture_trace:find("disagreed with the engine", 1, true) ~= nil) == (expect.disagreed == true),
		label .. ": export capture disagreement log " .. capture_trace)
	assert((capture_trace:find("partition failed", 1, true) ~= nil) == (expect.failed == true),
		label .. ": export capture walk-failure log " .. capture_trace)

	logs = {}
	local groups, line_group = restorer.partition_side_groups(belt_pairs)
	local partition_trace = table.concat(logs, "\n")
	assert(membership(groups) == case.partition.membership, label .. ": staggered partition groups " .. membership(groups))
	assert(partition_trace:find(case.partition.how, 1, true), label .. ": staggered partition log " .. partition_trace)
	assert(not partition_trace:find("disagreed", 1, true), label .. ": the staggered partition reads no items, so it never reports a disagreement")
	assert((partition_trace:find("partition failed", 1, true) ~= nil) == (case.partition.failed == true),
		label .. ": staggered partition walk-failure log " .. partition_trace)
	for gi, g in ipairs(groups) do
		assert(#g.slots == 0 and #g.item_source_positions == 0, label .. ": the staggered partition carries no slots")
		for _, m in ipairs(g.members) do
			assert(line_group[m.id .. "/" .. m.li] == gi, label .. ": line_group maps every member line to its group")
		end
	end
	local agree = captured_ok and membership(captured) == membership(groups)
	assert(agree == case.agree, label .. ": the export capture and the staggered partition "
		.. (case.agree and "must agree" or "must differ") .. " here")

	for _, budget in ipairs({10, 1}) do
		local want = case.staggered[budget]
		local run_belts = case.build()
		local run = staggered(run_belts, budget)
		local tag = label .. ", staggered budget " .. budget
		assert(run.trace:find(case.partition.how, 1, true), tag .. ": begin partition log " .. run.trace)
		if want.pinned then
			assert(not run.ok and tostring(run.err):find("contract violated", 1, true), tag .. ": the capture must stop: " .. tostring(run.err))
			assert(run.lock.cleared_belts.pinned, tag .. ": the record is pinned")
			assert(slots(run.groups) == want.slots, tag .. ": recorded slots " .. slots(run.groups))
			assert(physical(run_belts) == want.left, tag .. ": " .. physical(run_belts) .. " item(s) left on the belts")
			local restored, why = cargo.restore(run.lock, "Ship", surface_of(run_belts))
			assert(not restored and tostring(why):find("pinned", 1, true) and run.lock.cleared_belts,
				tag .. ": a pinned record is not placed back: " .. tostring(why))
		else
			assert(run.ok, tag .. ": the capture threw: " .. tostring(run.err))
			assert(membership(run.groups) == want.membership, tag .. ": final groups " .. membership(run.groups))
			assert(slots(run.groups) == want.slots, tag .. ": final slots " .. slots(run.groups))
			assert(run.state.merged == want.merged, tag .. ": " .. run.state.merged .. " merge(s)")
			assert(listed_entries(run.job) == want.listed, tag .. ": " .. listed_entries(run.job) .. " specific_data item entries")
			assert(physical(run_belts) == 0, tag .. ": every belt is empty after the capture")
			local restored, placed = cargo.restore(run.lock, "Ship", surface_of(run_belts))
			assert(restored and placed == want.placed and run.lock.cleared_belts == nil,
				tag .. ": the rollback restore placed " .. tostring(placed))
			assert(logs[#logs]:find("matches the capture exactly", 1, true), tag .. ": " .. tostring(logs[#logs]))
			assert(physical(run_belts) == want.placed, tag .. ": " .. physical(run_belts) .. " item(s) on the belts after the restore")
		end
	end
	print("PASS " .. label)
end

local cases = {
	{
		label = "connected belts: the walk matches the engine",
		build = function()
			local a, b = belt(1, {"run-1", "run-2"}), belt(2, {"run-1", "run-2"})
			feed(a, b)
			put(a, 1, 101) put(b, 1, 102) put(b, 2, 103, "copper-plate")
			return {a, b}
		end,
		line_equals = "e1/1,e2/1|e1/2,e2/2",
		capture = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1 2:copper-plate@e2/2", how = "(2 walked"},
		partition = {membership = "e1/1,e2/1|e1/2,e2/2", how = "(2 walked"},
		agree = true,
		staggered = {
			[10] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1 2:copper-plate@e2/2", merged = 0, listed = 3, placed = 3},
			[1] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1 2:copper-plate@e2/2", merged = 0, listed = 3, placed = 3},
		},
	},
	{
		label = "the walk throws: both use the pairwise search",
		build = function()
			local a, b = unreadable_neighbours(belt(1, {"cut-1", "cut-2"})), belt(2, {"cut-1", "cut-2"})
			b.belt_neighbours.outputs[1] = a
			put(a, 1, 201) put(b, 1, 202)
			return {a, b}
		end,
		line_equals = "e1/1,e2/1|e1/2,e2/2",
		capture = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1", how = "(pairwise search)", failed = true},
		partition = {membership = "e1/1,e2/1|e1/2,e2/2", how = "(pairwise search)", failed = true},
		agree = true,
		staggered = {
			[10] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1", merged = 0, listed = 2, placed = 2},
			[1] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 1:iron-plate@e2/1", merged = 0, listed = 2, placed = 2},
		},
	},
	{
		label = "equal lines without an adjacency, each view with its own items: neither function sees the disagreement",
		build = function()
			local a, d = belt(1, {"far-1", "far-2"}), belt(2, {"far-1", "far-2"})
			put(a, 1, 301) put(d, 1, 302)
			return {a, d}
		end,
		line_equals = "e1/1,e2/1|e1/2,e2/2",
		capture = {membership = "e1/1|e1/2|e2/1|e2/2", slots = "1:iron-plate@e1/1 3:iron-plate@e2/1", how = "(2 walked"},
		partition = {membership = "e1/1|e1/2|e2/1|e2/2", how = "(2 walked"},
		agree = true,
		staggered = {
			[10] = {membership = "e1/1|e1/2|e2/1|e2/2", slots = "1:iron-plate@e1/1 3:iron-plate@e2/1", merged = 0, listed = 2, placed = 2},
			[1] = {membership = "e1/1|e1/2|e2/1|e2/2", slots = "1:iron-plate@e1/1 3:iron-plate@e2/1", merged = 0, listed = 2, placed = 2},
		},
	},
	{
		label = "equal lines without an adjacency, one item on both views: the export retries pairwise, the staggered partition keeps the walk",
		build = function()
			local a, d = belt(1, {"gap-1", "gap-2"}), belt(2, {"gap-1", "gap-2"})
			put(a, 1, 401) put(d, 1, 401) put(d, 2, 402, "copper-plate")
			return {a, d}
		end,
		line_equals = "e1/1,e2/1|e1/2,e2/2",
		capture = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1 2:copper-plate@e2/2", how = "(pairwise search)", disagreed = true},
		partition = {membership = "e1/1|e1/2|e2/1|e2/2", how = "(2 walked"},
		agree = false,
		staggered = {
			[10] = {membership = "e1/1,e2/1|e1/2|e2/2", slots = "1:iron-plate@e1/1 3:copper-plate@e2/2", merged = 1, listed = 3, placed = 2},
			[1] = {pinned = true, slots = "1:iron-plate@e1/1", left = 2},
		},
	},
	{
		label = "one item on two lines that are not equal: the export refuses, the staggered partition keeps the walk",
		build = function()
			local a, d = belt(1, {"x-1", "x-2"}), belt(2, {"y-1", "y-2"})
			put(a, 1, 501) put(d, 1, 501)
			return {a, d}
		end,
		line_equals = "e1/1|e1/2|e2/1|e2/2",
		capture = {refused = "item 501 (iron-plate) is on the line of group 1 and of group 3 in the pairwise search too; capturing it would duplicate that item", disagreed = true},
		partition = {membership = "e1/1|e1/2|e2/1|e2/2", how = "(2 walked"},
		agree = false,
		staggered = {
			[10] = {membership = "e1/1,e2/1|e1/2|e2/2", slots = "1:iron-plate@e1/1", merged = 1, listed = 2, placed = 1},
			[1] = {pinned = true, slots = "1:iron-plate@e1/1", left = 1},
		},
	},
	{
		label = "control: connected belts, one item on both views of the same group",
		build = function()
			local a, b = belt(1, {"ctl-1", "ctl-2"}), belt(2, {"ctl-1", "ctl-2"})
			feed(a, b)
			put(a, 1, 601) put(b, 1, 601)
			return {a, b}
		end,
		line_equals = "e1/1,e2/1|e1/2,e2/2",
		capture = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1", how = "(2 walked"},
		partition = {membership = "e1/1,e2/1|e1/2,e2/2", how = "(2 walked"},
		agree = true,
		staggered = {
			[10] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1", merged = 0, listed = 2, placed = 1},
			[1] = {membership = "e1/1,e2/1|e1/2,e2/2", slots = "1:iron-plate@e1/1", merged = 0, listed = 2, placed = 1},
		},
	},
}
for _, case in ipairs(cases) do check(case) end

do
	logs = {}
	assert(restorer.capture_side_groups({}) == nil and #logs == 0, "the export capture of no belts returns nil without logging")
	local groups, line_group = restorer.partition_side_groups({})
	assert(type(groups) == "table" and #groups == 0 and next(line_group) == nil, "the staggered partition of no belts returns empty tables")
	assert(logs[#logs] == "[BeltRestoration] Partitioned 0 belt(s) into 0 side group(s) (0 walked, 0 line comparisons)", tostring(logs[#logs]))
	print("PASS no belts: the export capture returns nil, the staggered partition returns empty tables")
end
