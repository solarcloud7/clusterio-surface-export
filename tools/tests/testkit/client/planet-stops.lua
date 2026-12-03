local run = require("run")
local CELL_TICKS = 100

local function state_name(ship)
	for name, value in pairs(defines.space_platform_state) do if value == ship.state then return name end end
end

local function visible(force, name, value) force.set_script_visible({type = "space-location", name = name}, value) end

local function locations(force)
	local out = {}
	for name in pairs(prototypes.space_location) do
		local planet = game.planets[name]
		out[name] = {unlocked = force.is_space_location_unlocked(name), prototype_hidden = prototypes.space_location[name].hidden, script_visible = force.get_script_visible({type = "space-location", name = name}),
			surface = planet and planet.surface ~= nil or false,
			surface_hidden = planet and planet.surface and force.get_surface_hidden(planet.surface) or false}
	end
	return out
end

local function write(file, entry)
	entry.tick = game.tick
	helpers.write_file(file, helpers.table_to_json(entry) .. "\n", true)
end

local pathing = {
	{name = "1-unlocked-control", target = "vulcanus", apply = function(force) force.unlock_space_location("vulcanus") end},
	{name = "2-locked", target = "vulcanus", apply = function(force) force.lock_space_location("vulcanus") end},
	{name = "3-unlocked-script-invisible", target = "vulcanus", apply = function(force)
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", false)
	end},
	{name = "4-unlocked-script-invisible-surface-hidden", target = "vulcanus", apply = function(force)
		local surface = game.planets.vulcanus.surface or game.planets.vulcanus.create_surface()
		force.set_surface_hidden(surface, true)
	end},
	{name = "5-locked-script-invisible-surface-hidden", target = "vulcanus", apply = function(force) force.lock_space_location("vulcanus") end},
	{name = "6-unlocked-control-repeat", target = "vulcanus", apply = function(force)
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", true)
		force.set_surface_hidden(game.planets.vulcanus.surface, false)
	end},
	{name = "7-through-every-intermediate-locked", target = "aquilo", apply = function(force)
		for name in pairs(prototypes.space_location) do
			if name ~= "nauvis" and name ~= "aquilo" then force.lock_space_location(name) end
		end
		force.unlock_space_location("aquilo")
	end},
	{name = "8-through-gleba-unlocked-control", target = "aquilo", apply = function(force) force.unlock_space_location("gleba") end},
	{name = "9-through-hub-unlocked-control", target = "aquilo", apply = function(force)
		force.lock_space_location("gleba")
		force.unlock_space_location("surfexp_gateway_hub")
	end},
	{name = "10-through-gleba-unlocked-script-invisible-surface-hidden", target = "aquilo", apply = function(force)
		force.lock_space_location("surfexp_gateway_hub")
		force.unlock_space_location("gleba")
		visible(force, "gleba", false)
		force.set_surface_hidden(game.planets.gleba.surface or game.planets.gleba.create_surface(), true)
	end},
}

script.on_init(function()
	game.forces.player.research_all_technologies()
end)

local function pathing_tick(player, elapsed)
	local force = game.forces.player
	if elapsed == 10 then
		local routes = {}
		for name, route in pairs(prototypes.space_connection) do routes[#routes + 1] = {name = name, from = route.from.name, to = route.to.name, length = route.length} end
		write("pathing.jsonl", {label = "setup", routes = routes, locations = locations(force)})
		local ship = assert(force.create_space_platform{name = "Path test", planet = "nauvis", starter_pack = "space-platform-starter-pack"})
		ship.apply_starter_pack()
		storage.ship = ship
	end
	local index, offset = math.floor((elapsed - 20) / CELL_TICKS) + 1, (elapsed - 20) % CELL_TICKS
	local cell = elapsed >= 20 and pathing[index]
	if cell then
		local ship = storage.ship
		if offset == 0 then
			local applied, apply_error = pcall(cell.apply, force)
			ship.schedule = nil
			local scheduled, schedule_error = pcall(function()
				ship.schedule = {current = 1, records = {{station = cell.target}}}
				ship.paused = false
			end)
			storage.setup = {applied = applied, apply_error = apply_error and tostring(apply_error), scheduled = scheduled, schedule_error = schedule_error and tostring(schedule_error)}
		elseif offset == 30 or offset == 90 then
			local schedule = ship.schedule
			write("pathing.jsonl", {label = "sample", cell = cell.name, offset = offset, target = cell.target, setup = storage.setup,
				state = state_name(ship), location = ship.space_location and ship.space_location.name,
				connection = ship.space_connection and ship.space_connection.name, distance = ship.distance, paused = ship.paused,
				records = schedule and schedule.records and #schedule.records or 0,
				station = schedule and schedule.records and schedule.records[1] and schedule.records[1].station,
				locations = locations(force)})
		end
	end
	if elapsed == 20 + CELL_TICKS * #pathing then
		game.take_screenshot{player = player, path = "pathing-end.png", show_gui = true, resolution = {run.width, run.height}}
	end
	return elapsed == 20 + CELL_TICKS * #pathing + 30
end

local ARM_TICKS = 1200
local arms = {
	{name = "unlocked-script-invisible-surface-hidden", planet = "vulcanus", capture = "hub-hidden", apply = function(force)
		local surface = game.planets.vulcanus.surface or game.planets.vulcanus.create_surface()
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", false)
		force.set_surface_hidden(surface, true)
	end},
	{name = "unlocked-control", planet = "gleba", capture = "hub-unlocked", apply = function(force) force.unlock_space_location("gleba") end},
	{name = "locked-script-invisible-surface-hidden", planet = "fulgora", capture = "hub-locked", apply = function(force)
		local surface = game.planets.fulgora.surface or game.planets.fulgora.create_surface()
		force.lock_space_location("fulgora")
		visible(force, "fulgora", false)
		force.set_surface_hidden(surface, true)
	end},
}

local function landing_sample(player, arm, label, extra)
	local entry = extra or {}
	entry.label, entry.arm, entry.planet = label, arm.name, arm.planet
	entry.physical_surface = game.get_surface(player.physical_surface_index).name
	entry.controller = player.controller_type
	entry.in_cargo_pod = player.cargo_pod ~= nil
	entry.planet_surface = game.planets[arm.planet].surface ~= nil
	entry.locations = locations(player.force)
	write("landing.jsonl", entry)
end

local function landing_tick(player, elapsed)
	local force = player.force
	storage.captures = storage.captures or {}
	if elapsed == 10 then
		storage.ships = {}
		for index, arm in ipairs(arms) do
			local ship = assert(force.create_space_platform{name = "Landing " .. index, planet = arm.planet, starter_pack = "space-platform-starter-pack"})
			ship.apply_starter_pack()
			storage.ships[index] = ship
			arm.apply(force)
		end
		write("landing.jsonl", {label = "setup", locations = locations(force)})
	end
	if elapsed == 30 then player.set_controller{type = defines.controllers.remote, surface = game.surfaces.nauvis} end
	local request = ({[90] = "capture starmap-remote.png 0 0 0", [150] = "click " .. math.floor(64 * player.display_scale + 0.5) .. " " .. math.floor(94 * player.display_scale + 0.5) .. " 0 0", [240] = "capture starmap.png 0 0 0"})[elapsed]
	if request then
		storage.pointer_requests = (storage.pointer_requests or 0) + 1
		helpers.write_file("pointer-request-" .. storage.pointer_requests .. ".txt", request .. "\n", false)
		local name = request:match("^capture (%S+)")
		if name then storage.captures[#storage.captures + 1] = name end
	end
	if elapsed == 270 then player.exit_remote_view() end
	local index, offset = math.floor((elapsed - 300) / ARM_TICKS) + 1, (elapsed - 300) % ARM_TICKS
	local arm = elapsed >= 300 and arms[index]
	if arm then
		local ship = storage.ships[index]
		if offset == 0 then
			local ok, result = pcall(player.enter_space_platform, ship)
			landing_sample(player, arm, "entered", {call_ok = ok, result = ok and result or tostring(result)})
		elseif offset == 20 then
			player.opened = ship.hub
		elseif offset == 60 then
			game.take_screenshot{player = player, path = arm.capture .. ".png", show_gui = true, resolution = {run.width, run.height}}
			storage.captures[#storage.captures + 1] = arm.capture .. ".png"
		elseif offset == 80 then
			player.opened = nil
			local ok, result = pcall(player.land_on_planet)
			landing_sample(player, arm, "land_on_planet", {call_ok = ok, result = ok and result or tostring(result)})
		elseif offset > 80 and offset % 120 == 0 then
			landing_sample(player, arm, "after", {offset = offset})
		end
	end
	if elapsed == 300 + ARM_TICKS * #arms + 10 then return storage.captures end
end

local function hide(force, name, lock)
	local surface = game.planets[name].surface or game.planets[name].create_surface()
	if lock then force.lock_space_location(name) else force.unlock_space_location(name) end
	visible(force, name, false)
	force.set_surface_hidden(surface, true)
end

local function flyer(force, name, target)
	local ship = assert(force.create_space_platform{name = name, planet = "nauvis", starter_pack = "space-platform-starter-pack"})
	ship.apply_starter_pack()
	local tiles = {}
	for x = -8, 8 do for y = -8, 20 do tiles[#tiles + 1] = {name = "space-platform-foundation", position = {x, y}} end end
	ship.surface.set_tiles(tiles)
	local built, thruster = pcall(ship.surface.create_entity, {name = "thruster", position = {0, 16}, force = force})
	ship.schedule = {current = 1, records = {{station = target}}}
	ship.paused = false
	return {ship = ship, target = target, thruster = built and thruster or nil, build_error = not built and tostring(thruster) or nil}
end

local function requester(force, planet_name, ship)
	local surface = game.planets[planet_name].surface or game.planets[planet_name].create_surface()
	surface.request_to_generate_chunks({0, 0}, 2)
	surface.force_generate_chunk_requests()
	local position = assert(surface.find_non_colliding_position("cargo-landing-pad", {0, 0}, 64, 1))
	local pad = assert(surface.create_entity{name = "cargo-landing-pad", position = position, force = force})
	pad.get_logistic_sections().add_section().set_slot(1, {value = {type = "item", name = "iron-plate", quality = "normal"}, min = 50})
	ship.hub.insert{name = "iron-plate", count = 200}
	return pad
end

local arrival_captures = {[100] = "hub-open", [200] = "add-station", [300] = "aboard-hidden", [380] = "aboard-unlocked", [460] = "aboard-locked"}

local function arrival_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		hide(force, "vulcanus", false)
		hide(force, "fulgora", true)
		force.unlock_space_location("gleba")
		storage.flyers = {hidden = flyer(force, "Flyer hidden", "vulcanus"), control = flyer(force, "Flyer control", "gleba")}
		storage.parked = {}
		for _, planet in ipairs({"nauvis", "vulcanus", "gleba", "fulgora"}) do
			local ship = assert(force.create_space_platform{name = "Parked " .. planet, planet = planet, starter_pack = "space-platform-starter-pack"})
			ship.apply_starter_pack()
			storage.parked[planet] = ship
		end
		storage.captures = {}
		write("arrival.jsonl", {label = "setup", locations = locations(force),
			hidden_build_error = storage.flyers.hidden.build_error, control_build_error = storage.flyers.control.build_error})
	end
	if elapsed < 10 then return end
	for key, flyer_state in pairs(storage.flyers) do
		local ship = flyer_state.ship
		if flyer_state.thruster and flyer_state.thruster.valid and elapsed % 30 == 0 then
			flyer_state.thruster.insert_fluid{name = "thruster-fuel", amount = 500}
			flyer_state.thruster.insert_fluid{name = "thruster-oxidizer", amount = 500}
		end
		if ship.space_connection and not flyer_state.advanced and elapsed >= 600 then
			flyer_state.advanced = {tick = game.tick, connection = ship.space_connection.name, before = ship.distance, speed = ship.speed}
			ship.distance = ship.distance < 0.5 and 0.97 or 0.03
			flyer_state.advanced.after = ship.distance
		end
		if not flyer_state.arrived and ship.space_location and ship.space_location.name == flyer_state.target then
			flyer_state.arrived = game.tick
			write("arrival.jsonl", {label = "arrived", flyer = key, target = flyer_state.target, state = state_name(ship), advanced = flyer_state.advanced,
				planet_surface = game.planets[flyer_state.target].surface ~= nil})
		end
		if elapsed % 120 == 0 then
			write("arrival.jsonl", {label = "sample", flyer = key, target = flyer_state.target, state = state_name(ship),
				location = ship.space_location and ship.space_location.name, connection = ship.space_connection and ship.space_connection.name,
				distance = ship.distance, speed = ship.speed, advanced = flyer_state.advanced, arrived = flyer_state.arrived})
		end
	end
	local boarding = ({[30] = "nauvis", [240] = "vulcanus", [320] = "gleba", [400] = "fulgora"})[elapsed]
	if boarding then
		local left = elapsed > 30 and pcall(player.leave_space_platform)
		local ok, result = pcall(player.enter_space_platform, storage.parked[boarding])
		write("arrival.jsonl", {label = "boarded", planet = boarding, left = left, call_ok = ok, result = ok and result or tostring(result), controller = player.controller_type,
			physical_surface = game.get_surface(player.physical_surface_index).name})
	end
	if elapsed == 50 then player.opened = storage.parked.nauvis.hub end
	if elapsed == 220 then player.opened = nil end
	local request = arrival_captures[elapsed] and ("capture " .. arrival_captures[elapsed] .. ".png 0 0 0") or (elapsed == 130 and "click 1235 322 0 0")
	if request then
		storage.pointer_requests = (storage.pointer_requests or 0) + 1
		helpers.write_file("pointer-request-" .. storage.pointer_requests .. ".txt", request .. "\n", false)
		local name = request:match("^capture (%S+)")
		if name then storage.captures[#storage.captures + 1] = name end
	end
	if elapsed == 480 then
		storage.pads = {}
		for key, planet in pairs({hidden = "vulcanus", control = "gleba", locked = "fulgora"}) do
			local ok, pad = pcall(requester, force, planet, storage.parked[planet])
			storage.pads[key] = ok and pad or nil
			write("arrival.jsonl", {label = "cargo-setup", arm = key, planet = planet, call_ok = ok, error = not ok and tostring(pad) or nil})
		end
	end
	if elapsed > 480 and elapsed % 240 == 0 then
		for key, pad in pairs(storage.pads or {}) do
			if pad.valid then
				write("arrival.jsonl", {label = "cargo-sample", arm = key, delivered = pad.get_item_count("iron-plate"),
					hub = storage.parked[({hidden = "vulcanus", control = "gleba", locked = "fulgora"})[key]].hub.get_item_count("iron-plate")})
			end
		end
	end
	if elapsed == 1900 then return storage.captures end
end

script.on_event(defines.events.on_space_platform_changed_state, function(event)
	write("state-events.jsonl", {platform = event.platform.name, old_state = event.old_state, state = state_name(event.platform),
		location = event.platform.space_location and event.platform.space_location.name})
end)

script.on_event(defines.events.on_tick, function()
	local player = game.connected_players[1]
	if not player or storage.finished then return end
	if not storage.started then
		if player.controller_type == defines.controllers.cutscene then player.exit_cutscene() end
		storage.started = game.tick
	end
	local done
	if run.scenario == "planet-stops-landing" then done = landing_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-arrival" then done = arrival_tick(player, game.tick - storage.started)
	else done = pathing_tick(player, game.tick - storage.started) and {"pathing-end.png"} end
	if done then
		helpers.write_file("client-result.json", helpers.table_to_json({runId = run.id, scenario = run.scenario, status = "captured",
			engineVersion = script.active_mods.base, resolution = player.display_resolution, scale = player.display_scale, screenshots = done}), false)
		storage.finished = true
	end
end)
