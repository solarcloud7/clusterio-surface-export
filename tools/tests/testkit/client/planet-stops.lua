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
			cell.apply(force)
			ship.schedule = nil
			ship.schedule = {current = 1, records = {{station = cell.target}}}
			ship.paused = false
			storage.setup = {applied = true, scheduled = true}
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
	local thruster = assert(ship.surface.create_entity{name = "thruster", position = {0, 16}, force = force}, "thruster was not built")
	ship.schedule = {current = 1, records = {{station = target}}}
	ship.paused = false
	return {ship = ship, target = target, thruster = thruster}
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

local arrival_captures = {[100] = "hub-open", [200] = "add-station"}

local function arrival_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		assert(run.width == 1600 and run.height == 1000 and player.display_scale == 1, "the Add station click is placed for 1600x1000 at scale 1")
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
		write("arrival.jsonl", {label = "setup", locations = locations(force)})
	end
	if elapsed < 10 then return end
	for key, flyer_state in pairs(storage.flyers) do
		local ship = flyer_state.ship
		if elapsed % 30 == 0 then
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
	if elapsed == 30 then
		assert(player.enter_space_platform(storage.parked.nauvis), "the player did not board the platform whose hub is captured")
		write("arrival.jsonl", {label = "boarded", planet = "nauvis", controller = player.controller_type,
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
			storage.pads[key] = requester(force, planet, storage.parked[planet])
			write("arrival.jsonl", {label = "cargo-setup", arm = key, planet = planet})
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
	if elapsed == 2900 then
		for key, flyer_state in pairs(storage.flyers) do assert(flyer_state.arrived, key .. " flyer did not arrive") end
		return storage.captures
	end
end

local function pointer(request)
	storage.pointer_requests = (storage.pointer_requests or 0) + 1
	helpers.write_file("pointer-request-" .. storage.pointer_requests .. ".txt", request .. "\n", false)
end

local function resume_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		hide(force, "vulcanus", true)
		force.unlock_space_location("gleba")
		force.unlock_space_location("fulgora")
		storage.flyers = {relocked = flyer(force, "Flyer locked then unlocked", "vulcanus"), control = flyer(force, "Flyer control", "gleba"),
			inflight = flyer(force, "Flyer locked in flight", "fulgora")}
		write("resume.jsonl", {label = "setup", locations = locations(force)})
	end
	if elapsed < 10 then return end
	if elapsed == 300 then
		force.unlock_space_location("vulcanus")
		write("resume.jsonl", {label = "unlocked", target = "vulcanus", state = state_name(storage.flyers.relocked.ship), locations = locations(force)})
	end
	local inflight = storage.flyers.inflight
	if not inflight.locked and elapsed >= 200 and inflight.ship.space_connection then
		force.lock_space_location("fulgora")
		inflight.locked = game.tick
		write("resume.jsonl", {label = "locked-in-flight", target = "fulgora", state = state_name(inflight.ship),
			connection = inflight.ship.space_connection.name, distance = inflight.ship.distance, locations = locations(force)})
	end
	if elapsed == 1500 then
		force.unlock_space_location("fulgora")
		write("resume.jsonl", {label = "unlocked", target = "fulgora", state = state_name(inflight.ship), locations = locations(force)})
	end
	for key, flyer_state in pairs(storage.flyers) do
		local ship = flyer_state.ship
		if elapsed % 30 == 0 then
			flyer_state.thruster.insert_fluid{name = "thruster-fuel", amount = 500}
			flyer_state.thruster.insert_fluid{name = "thruster-oxidizer", amount = 500}
		end
		if ship.space_connection and not flyer_state.advanced and elapsed >= 900 then
			flyer_state.advanced = {tick = game.tick, connection = ship.space_connection.name, before = ship.distance, speed = ship.speed}
			local toward_end = ship.space_connection.to.name == flyer_state.target
			ship.distance = toward_end and 0.97 or 0.03
			flyer_state.advanced.after = ship.distance
		end
		if not flyer_state.arrived and ship.space_location and ship.space_location.name == flyer_state.target then
			flyer_state.arrived = game.tick
			write("resume.jsonl", {label = "arrived", flyer = key, target = flyer_state.target, state = state_name(ship), advanced = flyer_state.advanced})
		end
		if elapsed % 30 == 0 then
			write("resume.jsonl", {label = "sample", flyer = key, target = flyer_state.target, state = state_name(ship),
				location = ship.space_location and ship.space_location.name, connection = ship.space_connection and ship.space_connection.name,
				distance = ship.distance, speed = ship.speed, paused = ship.paused, target_unlocked = force.is_space_location_unlocked(flyer_state.target),
				advanced = flyer_state.advanced, arrived = flyer_state.arrived})
		end
	end
	if elapsed == 2090 then game.take_screenshot{player = player, path = "resume-end.png", show_gui = true, resolution = {run.width, run.height}} end
	if elapsed == 2120 then
		assert(storage.flyers.control.arrived, "the control flyer did not arrive")
		return {"resume-end.png"}
	end
end

local function vulcanus_surface() return game.planets.vulcanus.surface or game.planets.vulcanus.create_surface() end

local STARMAP_TICKS = 240
local starmap_arms = {
	{name = "a-unlocked-no-surface", apply = function(force)
		assert(game.planets.vulcanus.surface == nil, "vulcanus already has a surface")
		force.unlock_space_location("vulcanus")
	end},
	{name = "b-locked-no-surface", apply = function(force) force.lock_space_location("vulcanus") end},
	{name = "c-unlocked-no-surface-script-invisible", apply = function(force)
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", false)
	end},
	{name = "d-locked-no-surface-script-invisible", apply = function(force)
		force.lock_space_location("vulcanus")
		assert(game.planets.vulcanus.surface == nil, "vulcanus gained a surface before the surface arms")
	end},
	{name = "e-unlocked-surface", apply = function(force)
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", true)
		vulcanus_surface()
	end},
	{name = "f-unlocked-surface-hidden", apply = function(force) force.set_surface_hidden(vulcanus_surface(), true) end},
	{name = "g-unlocked-surface-script-invisible", apply = function(force)
		force.set_surface_hidden(vulcanus_surface(), false)
		visible(force, "vulcanus", false)
	end},
	{name = "h-unlocked-surface-hidden-script-invisible", apply = function(force) force.set_surface_hidden(vulcanus_surface(), true) end},
	{name = "i-locked-surface", apply = function(force)
		force.lock_space_location("vulcanus")
		visible(force, "vulcanus", true)
		force.set_surface_hidden(vulcanus_surface(), false)
	end},
	{name = "j-locked-surface-hidden-script-invisible", apply = function(force)
		visible(force, "vulcanus", false)
		force.set_surface_hidden(vulcanus_surface(), true)
	end},
	{name = "k-unlocked-surface-charted", apply = function(force)
		force.unlock_space_location("vulcanus")
		visible(force, "vulcanus", true)
		local surface = vulcanus_surface()
		force.set_surface_hidden(surface, false)
		surface.request_to_generate_chunks({0, 0}, 2)
		surface.force_generate_chunk_requests()
		force.chart(surface, {{-64, -64}, {64, 64}})
	end},
	{name = "l-unlocked-surface-platform-in-orbit", apply = function(force)
		assert(force.create_space_platform{name = "Orbit", planet = "vulcanus", starter_pack = "space-platform-starter-pack"}).apply_starter_pack()
	end},
	{name = "m-aquilo-locked-no-surface-script-visible", apply = function(force)
		assert(game.planets.aquilo.surface == nil, "aquilo already has a surface")
		force.lock_space_location("aquilo")
		visible(force, "aquilo", true)
	end},
}

local function starmap_tick(player, elapsed)
	local force = player.force
	storage.captures = storage.captures or {}
	if elapsed == 10 then
		force.unlock_space_location("gleba")
		force.lock_space_location("fulgora")
	end
	local index, offset = math.floor((elapsed - 30) / STARMAP_TICKS) + 1, (elapsed - 30) % STARMAP_TICKS
	local arm = elapsed >= 30 and starmap_arms[index]
	if arm then
		if offset == 0 then
			arm.apply(force)
			local all = locations(force)
			write("starmap.jsonl", {label = "arm", arm = arm.name, vulcanus = all.vulcanus, gleba = all.gleba, fulgora = all.fulgora, aquilo = all.aquilo,
				charted = game.planets.vulcanus.surface and force.is_chunk_charted(game.planets.vulcanus.surface, {0, 0}) or false})
			player.set_controller{type = defines.controllers.remote, surface = game.surfaces.nauvis}
		elseif offset == 90 then
			pointer("click " .. math.floor(64 * player.display_scale + 0.5) .. " " .. math.floor(94 * player.display_scale + 0.5) .. " 0 0")
		elseif offset == 180 then
			pointer("capture starmap-" .. arm.name .. ".png 0 0 0")
			storage.captures[#storage.captures + 1] = "starmap-" .. arm.name .. ".png"
		elseif offset == 215 then
			player.exit_remote_view()
		end
	end
	if elapsed == 30 + STARMAP_TICKS * #starmap_arms + 10 then return storage.captures end
end

local HUB = "surfexp_gateway_hub"

local function tagged(station, server)
	return {station = station, wait_conditions = {{type = "circuit", compare_type = "and",
		condition = {first_signal = {type = "virtual", name = "signal-S"}, comparator = "=", constant = server}}}}
end

local function schedule_view(ship)
	local schedule = ship.get_schedule()
	local out = {current = schedule.current, changed = schedule.tick_of_last_schedule_change, records = {}}
	for index, record in ipairs(schedule.get_records() or {}) do
		local condition = record.wait_conditions and record.wait_conditions[1]
		out.records[index] = {station = record.station, temporary = record.temporary or false,
			conditions = record.wait_conditions and #record.wait_conditions or 0,
			tag = condition and condition.condition and condition.condition.constant,
			signal = condition and condition.condition and condition.condition.first_signal and condition.condition.first_signal.name}
	end
	return out
end

local function attempt(label, ship, action)
	local ok, result = pcall(action, ship.get_schedule())
	write("schedule.jsonl", {label = label, call_ok = ok, result = ok and (type(result) == "table" and "table" or result) or tostring(result), schedule = schedule_view(ship)})
end

script.on_event(defines.events.on_gui_opened, function(event)
	if storage.panel_ship then
		write("panel.jsonl", {label = "gui-opened", gui_type = event.gui_type, entity = event.entity and event.entity.valid and event.entity.name,
			platform = event.entity and event.entity.valid and event.entity.surface.platform and event.entity.surface.platform.name})
	end
	if not (storage.intercept and event.entity and event.entity.valid and event.entity.name == "space-platform-hub") then return end
	local player = game.get_player(event.player_index)
	if player.gui.screen.planet_stops_override then player.gui.screen.planet_stops_override.destroy() end
	local frame = player.gui.screen.add{type = "frame", name = "planet_stops_override", caption = "Override window", direction = "vertical"}
	frame.add{type = "label", caption = "This window replaced the hub screen for " .. event.entity.surface.platform.name}
	frame.auto_center = true
	player.opened = frame
	write("schedule.jsonl", {label = "intercepted", gui_type = event.gui_type, opened_is_frame = player.opened == frame, opened_gui_type = player.opened_gui_type})
end)

local function schedule_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		assert(prototypes.space_location[HUB], "the gateway mod is not loaded")
		force.unlock_space_location(HUB)
		force.lock_space_location("vulcanus")
		force.unlock_space_location("gleba")
		local detour = flyer(force, "Detour", "vulcanus")
		detour.ship.schedule = {current = 1, records = {{station = "vulcanus"}, {station = "gleba"}}}
		detour.ship.paused = false
		storage.detour = detour
		local tags = assert(force.create_space_platform{name = "Tags", planet = "nauvis", starter_pack = "space-platform-starter-pack"})
		tags.apply_starter_pack()
		tags.paused = true
		storage.tags = tags
		storage.captures = {}
		write("schedule.jsonl", {label = "setup", locations = locations(force)})
	end
	if elapsed < 10 then return end
	local detour, tags = storage.detour, storage.tags
	local ship = detour.ship
	if elapsed % 30 == 0 then
		detour.thruster.insert_fluid{name = "thruster-fuel", amount = 500}
		detour.thruster.insert_fluid{name = "thruster-oxidizer", amount = 500}
		write("schedule.jsonl", {label = "sample", state = state_name(ship), location = ship.space_location and ship.space_location.name,
			connection = ship.space_connection and ship.space_connection.name, distance = ship.distance, schedule = schedule_view(ship)})
	end
	if not detour.inserted and elapsed >= 60 and ship.state == defines.space_platform_state.no_path then
		detour.inserted = game.tick
		attempt("detour-insert-temporary-hub", ship, function(schedule)
			return schedule.add_record{station = HUB, temporary = true, index = {schedule_index = schedule.current}}
		end)
	end
	if detour.inserted and game.tick == detour.inserted + 30 and ship.state == defines.space_platform_state.no_path then
		attempt("detour-go-to-inserted-stop", ship, function(schedule) return schedule.go_to_station(schedule.current - 1) end)
	end
	if detour.inserted and game.tick == detour.inserted + 31 then
		write("schedule.jsonl", {label = "detour-after-go-to", state = state_name(ship), schedule = schedule_view(ship)})
	end
	if detour.inserted and game.tick == detour.inserted + 1 then
		write("schedule.jsonl", {label = "detour-next-tick", state = state_name(ship), schedule = schedule_view(ship)})
	end
	if ship.space_connection and not detour.advanced and elapsed >= 600 then
		detour.advanced = {tick = game.tick, connection = ship.space_connection.name, before = ship.distance}
		ship.distance = ship.space_connection.to.name == HUB and 0.97 or 0.03
	end
	if not detour.arrived and ship.space_location and ship.space_location.name == HUB then
		detour.arrived = game.tick
		write("schedule.jsonl", {label = "detour-arrived", state = state_name(ship), advanced = detour.advanced, schedule = schedule_view(ship)})
	end
	if elapsed == 1000 then
		attempt("hub-insert-temporary-hub-while-at-hub", ship, function(schedule)
			local index = schedule.current
			schedule.add_record{station = HUB, temporary = true, index = {schedule_index = index}}
			schedule.go_to_station(index)
			return index
		end)
	elseif elapsed == 1001 or elapsed == 1030 then
		write("schedule.jsonl", {label = "hub-after-insert", state = state_name(ship), paused = ship.paused, schedule = schedule_view(ship)})
	end
	if elapsed == 100 then
		attempt("tags-set", tags, function(schedule) schedule.set_records({tagged(HUB, 111), {station = "nauvis"}, tagged(HUB, 222)}) end)
	elseif elapsed == 110 then
		attempt("tags-drag-1-to-3", tags, function(schedule) return schedule.drag_record(1, 3) end)
	elseif elapsed == 120 then
		attempt("tags-copy-1", tags, function(schedule) return schedule.copy_record(schedule, 1, 2) end)
	elseif elapsed == 130 then
		attempt("tags-json-round-trip", tags, function(schedule)
			local json = helpers.table_to_json(schedule.get_records())
			schedule.set_records(helpers.json_to_table(json))
			return #json
		end)
	elseif elapsed == 140 then
		attempt("tags-large-constant", tags, function(schedule) schedule.set_records({tagged(HUB, 2147483647), {station = "nauvis"}}) end)
	elseif elapsed == 150 then
		attempt("tags-final", tags, function(schedule) schedule.set_records({tagged(HUB, 111), {station = "nauvis"}, tagged(HUB, 222)}) end)
	elseif elapsed == 200 then
		assert(player.enter_space_platform(tags), "the player did not board the tagged platform")
	elseif elapsed == 220 then
		player.opened = tags.hub
	elseif elapsed == 300 then
		pointer("capture schedule-native.png 0 0 0")
		storage.captures[#storage.captures + 1] = "schedule-native.png"
	elseif elapsed == 340 then
		player.opened = nil
		storage.intercept = true
	elseif elapsed == 360 then
		player.opened = tags.hub
	elseif elapsed == 440 then
		write("schedule.jsonl", {label = "after-intercept", opened_gui_type = player.opened_gui_type,
			override_present = player.gui.screen.planet_stops_override ~= nil, opened_is_override = player.opened == player.gui.screen.planet_stops_override})
		pointer("capture schedule-override.png 0 0 0")
		storage.captures[#storage.captures + 1] = "schedule-override.png"
	end
	if elapsed == 1500 then return storage.captures end
end

script.on_event(defines.events.on_gui_click, function(event)
	if not (event.element and event.element.valid and event.element.name == "planet_stops_overlay_button") then return end
	local player = game.get_player(event.player_index)
	storage.overlay_clicks = (storage.overlay_clicks or 0) + 1
	event.element.caption = "Clicked " .. storage.overlay_clicks
	write("overlay.jsonl", {label = "overlay-clicked", clicks = storage.overlay_clicks, opened_gui_type = player.opened_gui_type,
		hub_still_opened = player.opened == storage.overlay_ship.hub})
end)

local function overlay_state(player, label)
	local frame = player.gui.screen.planet_stops_overlay
	write("overlay.jsonl", {label = label, opened_gui_type = player.opened_gui_type, hub_still_opened = player.opened == storage.overlay_ship.hub,
		overlay_present = frame ~= nil, overlay_location = frame and frame.location, clicks = storage.overlay_clicks or 0})
end

local overlay_steps = {
	[300] = "capture overlay-over-hub.png 0 0 0",
	[340] = "click 1238 420 0 0",
	[420] = "capture overlay-after-click.png 0 0 0",
	[460] = "drag 700 207 560 150",
	[560] = "capture overlay-after-drag.png 0 0 0",
	[600] = "click 1380 420 0 0",
	[680] = "capture overlay-after-control-click.png 0 0 0",
}

local function overlay_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		assert(run.width == 1600 and run.height == 1000 and player.display_scale == 1, "the overlay is placed for 1600x1000 at scale 1")
		local ship = assert(force.create_space_platform{name = "Overlay", planet = "nauvis", starter_pack = "space-platform-starter-pack"})
		ship.apply_starter_pack()
		ship.paused = true
		ship.schedule = {current = 1, records = {{station = "nauvis"}, {station = "gleba"}}}
		storage.overlay_ship = ship
		storage.captures = {}
	elseif elapsed == 200 then
		assert(player.enter_space_platform(storage.overlay_ship), "the player did not board the platform")
	elseif elapsed == 220 then
		player.opened = storage.overlay_ship.hub
	elseif elapsed == 250 then
		local frame = player.gui.screen.add{type = "frame", name = "planet_stops_overlay", caption = "Overlay schedule", direction = "vertical"}
		frame.style.width = 420
		frame.style.height = 472
		frame.location = {1028, 228}
		frame.add{type = "label", caption = "Drawn over the schedule column"}
		local button = frame.add{type = "button", name = "planet_stops_overlay_button", caption = "Click target"}
		button.style.height = 300
		button.style.width = 396
		frame.bring_to_front()
		overlay_state(player, "overlay-created")
	end
	local request = overlay_steps[elapsed]
	if request then
		overlay_state(player, "before " .. request)
		pointer(request)
		local name = request:match("^capture (%S+)")
		if name then storage.captures[#storage.captures + 1] = name end
	end
	if elapsed == 740 then
		overlay_state(player, "end")
		assert(storage.overlay_clicks == 1, "the control click on the uncovered part of the button was not counted exactly once")
		return storage.captures
	end
end

local function panel_frame(player, position)
	local frame = player.gui.relative.add{type = "frame", name = "planet_stops_panel_" .. position, caption = "Cluster route (" .. position .. ")", direction = "vertical",
		anchor = {gui = defines.relative_gui_type.space_platform_hub_gui, position = defines.relative_gui_position[position]}}
	frame.style.width = 280
	for _, text in ipairs({"1  Nauvis    here", "2  Vulcanus  -> Beta, online", "3  Gleba     -> Delta, offline", "4  Aquilo    no linked server has this planet"}) do
		frame.add{type = "label", caption = text}
	end
	frame.add{type = "button", caption = "+ Add planet"}
end

local function panel_state(player, label)
	local ship = storage.panel_ship
	local schedule = ship.get_schedule()
	local records = {}
	for index, record in pairs(schedule.get_records() or {}) do records[index] = record.station end
	write("panel.jsonl", {label = label, opened_gui_type = player.opened_gui_type, hub_opened = player.opened == ship.hub, state = state_name(ship),
		paused = ship.paused, current = schedule.current, records = records, vulcanus_unlocked = player.force.is_space_location_unlocked("vulcanus"),
		controller = player.controller_type, relative = player.gui.relative.children_names})
end

local function panel_capture(name)
	pointer("capture " .. name .. " 0 0 0")
	storage.captures[#storage.captures + 1] = name
end

local function panel_tick(player, elapsed)
	local force = player.force
	if elapsed == 10 then
		force.lock_space_location("vulcanus")
		local ship = assert(force.create_space_platform{name = "Panel", planet = "nauvis", starter_pack = "space-platform-starter-pack"})
		ship.apply_starter_pack()
		ship.paused = true
		ship.schedule = {current = 1, records = {{station = "nauvis"}}}
		storage.panel_ship = ship
		storage.captures = {}
	elseif elapsed == 200 then
		assert(player.enter_space_platform(storage.panel_ship), "the player did not board the platform")
	elseif elapsed == 230 then
		panel_frame(player, "right")
		player.opened = storage.panel_ship.hub
	elseif elapsed == 290 then
		panel_state(player, "script-open-right")
		panel_capture("panel-right.png")
	elseif elapsed == 350 then
		player.gui.relative.planet_stops_panel_right.destroy()
		panel_frame(player, "left")
	elseif elapsed == 410 then
		panel_state(player, "script-open-left")
		panel_capture("panel-left.png")
	elseif elapsed == 470 then
		player.gui.relative.planet_stops_panel_left.destroy()
		panel_frame(player, "bottom")
	elseif elapsed == 530 then
		panel_state(player, "script-open-bottom")
		panel_capture("panel-bottom.png")
	elseif elapsed == 590 then
		player.gui.relative.planet_stops_panel_bottom.destroy()
		panel_frame(player, "right")
		player.opened = nil
	elseif elapsed == 620 then
		panel_state(player, "closed")
		pointer("click " .. math.floor(run.width / 2) .. " " .. math.floor(run.height / 2) .. " 0 0")
	elseif elapsed == 720 then
		panel_state(player, "after-real-click")
		panel_capture("panel-real-click.png")
	elseif elapsed == 780 then
		local schedule = storage.panel_ship.get_schedule()
		local ok, result = pcall(schedule.add_record, {station = "vulcanus"})
		write("panel.jsonl", {label = "add-locked-record", call_ok = ok, result = ok and result or tostring(result)})
		panel_state(player, "after-add")
	elseif elapsed == 840 then
		panel_capture("panel-after-add.png")
	elseif elapsed == 900 then
		storage.panel_ship.paused = false
		storage.panel_ship.get_schedule().go_to_station(2)
	elseif elapsed == 990 then
		panel_state(player, "end")
		return storage.captures
	end
end

script.on_event(defines.events.on_space_platform_changed_state, function(event)
	local schedule = event.platform.get_schedule()
	local record = schedule and schedule.get_record{schedule_index = schedule.current}
	write("state-events.jsonl", {platform = event.platform.name, old_state = event.old_state, state = state_name(event.platform),
		location = event.platform.space_location and event.platform.space_location.name, current = schedule and schedule.current,
		current_station = record and record.station, current_temporary = record and record.temporary or false, paused = event.platform.paused})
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
	elseif run.scenario == "planet-stops-resume" then done = resume_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-starmap" then done = starmap_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-schedule" then done = schedule_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-overlay" then done = overlay_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-panel" then done = panel_tick(player, game.tick - storage.started)
	elseif run.scenario == "planet-stops-pathing" then done = pathing_tick(player, game.tick - storage.started) and {"pathing-end.png"}
	else error("unknown planet-stops scenario " .. tostring(run.scenario)) end
	if done then
		helpers.write_file("client-result.json", helpers.table_to_json({runId = run.id, scenario = run.scenario, status = "captured",
			engineVersion = script.active_mods.base, resolution = player.display_resolution, scale = player.display_scale, screenshots = done}), false)
		storage.finished = true
	end
end)
