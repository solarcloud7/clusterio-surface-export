-- The game refuses one step of the lock after the other. The ship must get back everything the lock had changed until then.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end

local function world(broken_step)
	local steps, lines, ship = 0, {}, nil
	-- Every call and write that the lock makes on the ship counts as one step.
	local function step()
		steps = steps + 1
		if steps == broken_step then error("engine words") end
	end
	local env = setmetatable({log = function(line) lines[#lines + 1] = line end, defines = {inventory = {hub_main = 1}},
		storage = {source_recovery_ready = true}, game = {tick = 5, planets = {}}}, {__index = _G})
	local function machine(id, kind, off, heat)
		local values = {disabled_by_script = off, heat = heat}
		local one = {valid = true, unit_number = id, type = kind, name = kind, is_updatable = true, position = {x = id, y = 0}}
		if heat then
			one.burner = setmetatable({}, {__index = function(_, key) if key == "heat" then step() end return values[key] end,
				__newindex = function(_, _, value) values.heat = value end})
		end
		return setmetatable(one, {__index = function(_, key) if key == "disabled_by_script" then step() end return values[key] end,
			__newindex = function(_, key, value)
				step()
				assert(key == "disabled_by_script")
				values[key] = value
				if kind == "beacon" and value then ship.furnace.heat = math.min(ship.furnace.heat, 100) end
			end}), values
	end
	ship = {hidden = false, platform_hidden = false, paused = false, bar = 11, points = {true, true}}
	local list = {}
	for id, spec in ipairs({{"beacon", false}, {"furnace", false, 900}, {"assembling-machine", true}, {"inserter", false}}) do
		list[id], ship[spec[1]] = machine(id, table.unpack(spec))
	end
	local points = {}
	for i in ipairs(ship.points) do
		points[i] = setmetatable({}, {__newindex = function(_, _, value) step() ship.points[i] = value end})
	end
	local inventory = setmetatable({supports_bar = function() return true end, get_bar = function() step() return ship.bar end,
		set_bar = function(value) step() ship.bar = value or 21 end}, {__len = function() return 20 end})
	local surface = {valid = true, index = 8, find_entities_filtered = function(filter)
		if filter.type == "cargo-pod" then return {} end
		step()
		return list
	end}
	local force = {name = "player", platforms = {}, get_surface_hidden = function() step() return ship.hidden end,
		set_surface_hidden = function(_, value) step() ship.hidden = value end}
	local platform = setmetatable({valid = true, name = "Ship", index = 3, surface = surface, force = force,
		hub = {valid = true, unit_number = 16, get_logistic_point = function() return points end, get_inventory = function() return inventory end}},
		{__index = function(_, key) if key == "hidden" then return ship.platform_hidden end return key == "paused" and ship.paused or nil end,
		__newindex = function(_, key, value) step() ship[key == "hidden" and "platform_hidden" or key] = value end})
	force.platforms[3] = platform
	env.game.forces = {player = force}
	local modules = {["utils/version-compat"] = {}, ["core/passenger-transit"] = {transfer_released = noop}, ["core/source-belt-cargo"] = {},
		["import_phases/circuit_memory"] = {pending_on_surface = function() return false end},
		["utils/platform-schedule"] = {capture = function() step() return {} end, apply = function() return true end},
		["utils/platform-identity"] = function() return "uid" end}
	env.require = function(path)
		local name = path:gsub("^modules/surface_export/", "")
		modules[name] = modules[name] or assert(loadfile(root .. name .. ".lua", "t", env))()
		return modules[name]
	end
	local lock = env.require("modules/surface_export/utils/surface-lock")
	return {lock = lock, storage = env.storage, ship = ship, steps = function() return steps end, log = function() return table.concat(lines, "\n") end,
		take = function(kind) return pcall(lock.lock_platform, platform, force, {kind = kind, job_id = kind ~= "startup" and "job" or nil}) end}
end

local function describe(ship)
	return string.format("hidden %s %s, paused %s, bar %s, deliveries %s %s, beacon off %s, furnace off %s with heat %s, assembler off %s, inserter off %s",
		ship.hidden, ship.platform_hidden, ship.paused, ship.bar, ship.points[1], ship.points[2], ship.beacon.disabled_by_script,
		ship.furnace.disabled_by_script, ship.furnace.heat, ship["assembling-machine"].disabled_by_script, ship.inserter.disabled_by_script)
end

local before = describe(world().ship)
for _, kind in ipairs({"transfer", "export", "startup"}) do
	local healthy = world()
	local ran, locked, reason = healthy.take(kind)
	assert(ran and locked, tostring(reason or locked))
	local last = healthy.steps()
	assert(healthy.lock.is_locked(3) and healthy.ship.paused and healthy.ship.bar == 1 and healthy.ship.furnace.heat == 100 and describe(healthy.ship) ~= before)
	assert(healthy.lock.unlock_platform(3, nil, kind == "startup") and describe(healthy.ship) == before, describe(healthy.ship))
	local refused = 0
	for broken = 1, last do
		local w = world(broken)
		ran, locked, reason = w.take(kind)
		local what = string.format("%s lock, step %d of %d: ", kind, broken, last)
		if not (ran and locked) then
			refused = refused + 1
			if kind == "startup" then
				-- This ship may have a newer copy on another server, so nobody may use it until a later start.
				if w.lock.is_locked(3) then
					assert(w.ship.paused and w.ship.hidden or not ran, what .. "the ship is free: " .. describe(w.ship))
					assert(w.lock.unlock_platform(3, nil, true), what .. "the ship cannot be released")
				end
			end
			assert(not w.lock.is_locked(3), what .. "the ship stays locked although nobody will release it")
			assert(describe(w.ship) == before, what .. "the ship was not put back: " .. describe(w.ship))
			assert(w.log():find("engine words", 1, true) or not ran, what .. "the reason is not in the log")
			assert(not ran or not reason:find("engine words", 1, true), what .. "a player reads the game's own error: " .. tostring(reason))
		else
			assert(w.lock.unlock_platform(3, nil, kind == "startup") and describe(w.ship) == before, what .. describe(w.ship))
		end
	end
	print(string.format("PASS a lock of the kind %s that stops halfway gives the ship back as it was, at %d of %d steps", kind, refused, last))
end
