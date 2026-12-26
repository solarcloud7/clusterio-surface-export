-- The list of what differs on a restored ship, made with the real checks of a transfer. Only the game itself is
-- replaced: its machines, and the blueprint from which the settings are read.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function none() return 0 end
local function count(t) local n = 0 for _ in pairs(t or {}) do n = n + 1 end return n end
local logs, modules = {}, {}
local env = setmetatable({table_size = count, log = function(line) logs[#logs + 1] = line end,
    game = {get_entity_by_tag = noop}, prototypes = {space_location = {nauvis = true}},
    defines = {direction = {north = 0, east = 4, west = 12}, wire_connector_id = {circuit_red = 1}, inventory = {chest = 1}, logistic_section_type = {request_missing_materials_controlled = 3}}}, {__index = _G})
env.require = function(path)
    local name = path:gsub("^modules/surface_export/", "")
    if modules[name] == nil then
        local file = loadfile(root .. name .. ".lua", "t", env)
        modules[name] = file and file() or {}
    end
    return modules[name]
end
modules["core/deserializer"] = {}
modules["utils/util"] = setmetatable({encode_json_compat = function() return "json" end, json_to_table_compat = noop}, {__index = function(_, key)
    return env.require("modules/surface_export/utils/game-utils")[key]
end})
local live_settings = {}
local ShipSettings = env.require("modules/surface_export/validators/ship-settings")
ShipSettings.read = function() return live_settings end
local PlatformSchedule = env.require("modules/surface_export/utils/platform-schedule")
local flying = {current = 1, records = {{station = "nauvis"}}, interrupts = {}}
PlatformSchedule.capture = function() return flying end
local VersionCompat = env.require("modules/surface_export/utils/version-compat")
local RestoreReport = env.require("modules/surface_export/validators/restore-report")

local function machine(kind, x)
    return {valid = true, name = kind, type = kind, position = {x = x, y = 0.5}, health = 100, max_health = 100, energy = 0, prototype = {},
        get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none, get_control_behavior = noop}
end
local function record(entity, id)
    return {entity_id = id, name = entity.name, type = entity.type, position = entity.position, force = "player", health = entity.health, specific_data = {energy = entity.energy}}
end
-- A ship of a wall, two batteries and a hub that wants nothing. Everything is as it was.
local function ship()
    local wall, first, second = machine("wall", 1.5), machine("accumulator", 4.5), machine("accumulator", 8.5)
    wall.health, first.energy, second.energy = 40, 500, 700
    local section = {type = 3, active = true, filters_count = 0}
    local job = {job_id = "import_1", platform_name = "Ark", metrics = {},
        entity_map = {[1] = wall, [2] = first, [3] = second},
        entities_to_create = {record(wall, 1), record(first, 2), record(second, 3)},
        imported_schedule = {current = 1, records = {{station = "nauvis"}}, interrupts = {}},
        target_surface = {valid = true, ignore_surface_conditions = false},
        target_platform = {valid = true, name = "Ark", hub = {valid = true, request_missing_construction_materials = true,
            get_requester_point = function() return {sections = {section}} end}}}
    job.platform_data = {schema_version = VersionCompat.PAYLOAD_SCHEMA_VERSION,
        platform = {schedule = job.imported_schedule, ignore_surface_conditions = false, construction_requests = {enabled = true, size = 0, zeros = {}}},
        verification = {settings = {combinations = {{recipe = "iron-gear-wheel"}}, machines = {entity_2 = 1}},
            entity_flags = {entity_1 = {damage = {health = "40"}}, entity_2 = {energy = 500}, entity_3 = {energy = 700}}}}
    live_settings = {entity_2 = {recipe = "iron-gear-wheel"}}
    flying.current, logs = 1, {}
    return job, {wall = wall, first = first, second = second, section = section}
end
-- What the import noted when it placed them. It keeps an example of only the first five.
local function add_turned_belts(job, number)
    job.belt_orientation = {checked = number, mismatched = number, samples = {}}
    for id = 501, 500 + number do
        local belt = machine("transport-belt", id - 494.5)
        belt.direction = 12
        job.entity_map[id], job.entities_to_create[#job.entities_to_create + 1] = belt, record(belt, id)
        job.entities_to_create[#job.entities_to_create].direction = 4
        if id <= 505 then table.insert(job.belt_orientation.samples, {name = belt.name, position = belt.position}) end
    end
end
local function cargo(changes)
    local result = {measurementAvailable = true, itemCountMatch = true, fluidCountMatch = true, expectedItemCounts = {["iron-plate"] = 100, ["iron-plate:rare"] = 7},
        actualItemCounts = {["iron-plate"] = 100, ["iron-plate:rare"] = 7},
        expectedFluidCounts = {["water@15.0C"] = 30.5}, actualFluidCounts = {["water@20.0C"] = 30.5}}
    for key, value in pairs(changes or {}) do result[key] = value end
    return result
end
local function text(report) return table.concat(report.lines or {}, "\n") end
local function has(report, line) assert(("\n" .. text(report) .. "\n"):find("\n" .. line .. "\n", 1, true), line .. "\nnot in\n" .. text(report)) end
local function logged(part) for _, line in ipairs(logs) do if line:find(part, 1, true) then return true end end end
local function check(name, run)
    local ok, err = xpcall(run, debug.traceback)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end
-- Nobody can send the ship again: the stored copy is all there is.
local function no_advice_for_a_transfer(report)
    for _, line in ipairs({text(report), table.concat(report.notes or {}, "\n")}) do
        assert(not line:lower():find("again", 1, true) and not line:find("Update both", 1, true), line)
    end
end

check("a ship that came back as it was has nothing to report", function()
    local job = ship()
    local report = RestoreReport.read(job, cargo())
    assert(report.differences == 0 and not report.lines and not report.notes, text(report) .. table.concat(report.notes or {}, "\n"))
    assert(logged("Ark"), "the log does not say that the ship was compared")
end)

-- The game splits a fluid between tanks, so the sum can change in its last digits.
check("amounts that a transfer accepts are not listed", function()
    local report = RestoreReport.read(ship(), cargo{actualFluidCounts = {["water@15.0C"] = 30.4999991}})
    assert(report.differences == 0, text(report))
    report = RestoreReport.read(ship(), cargo{fluidCountMatch = false, expectedFluidCounts = {["water@15.0C"] = 30.5, ["steam@500.0C"] = 9},
        actualFluidCounts = {["water@15.0C"] = 30.4999994}})
    has(report, "steam: 9 in the stored copy, 0 on the ship")
    assert(report.differences == 1, text(report))
end)

-- A transfer lowers its expectation by what no slot of a furnace would take.
check("items that found no slot are listed, because the stored copy holds them", function()
    local job = ship()
    job.platform_data.verification.item_counts = {["iron-plate"] = 118, ["iron-plate:rare"] = 7}
    local report = RestoreReport.read(job, cargo())
    has(report, "iron-plate: 118 in the stored copy, 100 on the ship")
    assert(report.differences == 1, text(report))
end)

check("every turned belt is listed once, with and without stored settings", function()
    local job = ship()
    add_turned_belts(job, 7)
    local settings = job.platform_data.verification.settings
    settings.combinations[2] = {direction = "4"}
    for id = 501, 507 do settings.machines["entity_" .. id], live_settings["entity_" .. id] = 2, {direction = "12"} end
    -- The game leaves out the direction north: one belt faced it before, another does now.
    settings.machines.entity_506, job.entities_to_create[#job.entities_to_create - 1].direction = nil, nil
    live_settings.entity_507, job.entity_map[507].direction = nil, 0
    local report = RestoreReport.read(job, cargo())
    has(report, "transport-belt at (12.5, 0.5) faces another way than in the stored copy")
    assert(report.differences == 7 and #report.lines == 7, text(report))
    job = ship()
    add_turned_belts(job, 7)
    job.platform_data.verification = {}
    report = RestoreReport.read(job, cargo())
    assert(report.differences == 7 and #report.lines == 7, text(report))
end)

check("requests of the hub that could not be put back are a difference, not a gap in the comparison", function()
    local job = ship()
    job.construction_error = "Unknown item name"
    local report = RestoreReport.read(job, cargo())
    has(report, "The hub's automatic requests for building material could not be restored. The server log gives the reason.")
    assert(report.differences == 1 and not report.notes and logged("Unknown item name"), text(report) .. table.concat(report.notes or {}, "\n"))
end)

check("each difference is named once, with its machine and both values", function()
    local job, on = ship()
    on.wall.health, on.first.energy, on.second.energy = 100, 499, 0
    live_settings = {entity_2 = {recipe = "copper-cable"}}
    flying.current = 2
    on.section.filters_count, on.section.get_slot = 1, function() return {value = {name = "steel-plate", quality = "normal", comparator = "="}, min = 0} end
    job.metrics.inventory_state_failed, job.metrics.inventory_state_declined, job.incomplete_item = 2, 1, "steel-chest at (10.5, 0.5)"
    job.lost_order = "An item on the floor at (3.0, 3.0) lost its removal order"
    job.metrics.belt_anomalies = 1
    add_turned_belts(job, 1)
    local report = RestoreReport.read(job, cargo{itemCountMatch = false, actualItemCounts = {["iron-plate"] = 95, coal = 2}, fluidCountMatch = false, actualFluidCounts = {}, tileLossByType = {concrete = 3}, hiddenTileLoss = {["tutorial-grid"] = 4}})
    has(report, "iron-plate: 100 in the stored copy, 95 on the ship")
    has(report, "iron-plate (rare): 7 in the stored copy, 0 on the ship")
    has(report, "coal: 0 in the stored copy, 2 on the ship")
    has(report, "water: 30.5 in the stored copy, 0 on the ship")
    has(report, "Floor: 3 tiles of concrete are missing")
    has(report, "Floor: 4 tiles of tutorial-grid are missing under other floor")
    has(report, "wall at (1.5, 0.5) differs in its health: original 40, copy 100")
    has(report, "accumulator at (4.5, 0.5) differs in its stored energy: original 500, copy 499")
    has(report, "accumulator at (8.5, 0.5) differs in its stored energy: original 700, copy 0")
    has(report, "accumulator at (4.5, 0.5) differs in its recipe: original iron-gear-wheel, copy copper-cable")
    has(report, "An item in steel-chest at (10.5, 0.5) could not be restored completely, and 2 more. The server log gives the reason.")
    has(report, "An item on the floor at (3.0, 3.0) lost its removal order")
    has(report, "transport-belt at (6.5, 0.5) faces another way than in the stored copy")
    has(report, "The items on the belts could not be put back in their exact places. The server log gives the reason.")
    has(report, "The hub's automatic requests for building material differ. The server log gives the reason.")
    has(report, "The flight schedule of the copy differs in its current stop: original 1, copy 2")
    assert(report.differences == #report.lines and report.differences == 16, report.differences .. " of " .. #report.lines)
    assert(not report.notes and logged("Unexpected zero construction request"))
    no_advice_for_a_transfer(report)
end)

check("a missing machine is named, and its settings are not listed as well", function()
    local job, on = ship()
    on.first.valid, live_settings = false, {}
    job.entity_map[3] = nil
    local report = RestoreReport.read(job, cargo())
    has(report, "accumulator at (4.5, 0.5) is missing")
    has(report, "accumulator at (8.5, 0.5) is missing")
    assert(report.differences == 2 and not report.notes, text(report))
    -- An item order that could not be placed is a missing record. Its other message says the same.
    job = ship()
    job.entities_to_create[4] = {entity_id = 4, name = "item-request-proxy", type = "item-request-proxy", position = {x = 4.5, y = 0.5},
        specific_data = {target_name = "accumulator", target_position = {x = 4.5, y = 0.5}}}
    job.lost_order = "item order for accumulator at (4.5, 0.5) could not be placed on the copy"
    report = RestoreReport.read(job, cargo())
    has(report, "item order for accumulator at (4.5, 0.5) is missing")
    assert(report.differences == 1, text(report))
end)

check("a machine that was measured but is not in the stored copy is reported", function()
    local job = ship()
    table.remove(job.entities_to_create, 3)
    local report = RestoreReport.read(job, cargo())
    has(report, "The stored copy lacks 1 of the machines that were measured for it. The server log gives the first one.")
    assert(report.differences == 1 and logged("entity_3"), text(report))
end)

check("a stored copy without readings says so once and calls nothing a loss", function()
    local job, on = ship()
    on.wall.health, on.first.energy = 100, 0
    job.platform_data.schema_version = "2.0.0"
    job.platform_data.verification, job.platform_data.platform.construction_requests, live_settings = {}, nil, {}
    local report = RestoreReport.read(job, cargo())
    assert(report.differences == 0 and not report.lines, text(report))
    assert(#report.notes == 1 and report.notes[1] == "Not in the file, so not compared: the state of each machine, the settings and wires of the machines, the hub's automatic requests.",
        table.concat(report.notes, "\n"))
    report = RestoreReport.read(job)
    assert(#report.notes == 1 and report.notes[1]:find("Not in the file, so not compared: the amounts of items and fluids, the state", 1, true), report.notes[1])
end)

check("an older copy that lacks a reading of many machines is one note, and the rest is still compared", function()
    local job, on = ship()
    job.platform_data.schema_version = "3.1.0"
    for id = 10, 40 do
        local assembler = machine("assembling-machine", id + 0.5)
        assembler.crafting_progress, assembler.bonus_progress = 0, 0
        job.entity_map[id], job.entities_to_create[#job.entities_to_create + 1] = assembler, record(assembler, id)
    end
    on.first.energy = 499
    local report = RestoreReport.read(job, cargo())
    has(report, "accumulator at (4.5, 0.5) differs in its stored energy: original 500, copy 499")
    assert(report.differences == 1 and #report.notes == 1 and report.notes[1] == "Not in the file, so not compared: some readings of 31 machines.",
        text(report) .. table.concat(report.notes, "\n"))
    local lines = 0
    for _, line in ipairs(logs) do if line:find("assembling-machine", 1, true) then lines = lines + 1 end end
    assert(lines == 1, lines .. " log lines for the same gap")
end)

check("what cannot be read on the ship is unknown, not equal and not lost", function()
    local job, on = ship()
    local wall = on.wall
    wall.health = nil
    setmetatable(wall, {__index = function(_, key) if key == "health" then error("no answer") end end})
    ShipSettings.read = function() error("no blueprint") end
    job.target_platform.valid = false
    local report = RestoreReport.read(job, cargo{measurementAvailable = false, itemCountMatch = false, fluidCountMatch = false, mismatchDetails = "surface gone"})
    ShipSettings.read = function() return live_settings end
    assert(report.differences == 0 and not report.lines, text(report))
    assert(#report.notes == 1 and report.notes[1] == "Could not be compared: the amounts of items and fluids, the state of 1 machine, "
        .. "the settings and wires of the machines, the hub's automatic requests. The server log gives the reason.", table.concat(report.notes, "\n"))
    for _, reason in ipairs({"surface gone", "no answer", "no blueprint"}) do assert(logged(reason), reason) end
    no_advice_for_a_transfer(report)
end)

check("a machine that was saved wrongly is named without telling anybody to send the ship again", function()
    local job = ship()
    job.entities_to_create[2].specific_data.energy = 1
    local report = RestoreReport.read(job, cargo())
    has(report, "The stored energy of accumulator at (4.5, 0.5) was not saved as it is on the original.")
    no_advice_for_a_transfer(report)
end)

check("a long list is cut and tells how many more there are", function()
    local job = ship()
    local settings = job.platform_data.verification.settings
    for id = 100, 159 do
        local wall = machine("wall", id + 0.5)
        job.entity_map[id], job.entities_to_create[#job.entities_to_create + 1] = wall, record(wall, id)
        settings.machines["entity_" .. id] = 1
    end
    local report = RestoreReport.read(job, cargo{itemCountMatch = false, actualItemCounts = {["iron-plate"] = 99, ["iron-plate:rare"] = 7}})
    assert(report.differences == 61 and #report.lines == 21, report.differences .. " differences in " .. #report.lines .. " lines")
    assert(report.lines[1]:find("iron-plate", 1, true) and report.lines[21] == "and 41 more", report.lines[21])
end)

check("a ship whose setting for surface conditions differs says so", function()
    for _, saved in ipairs({true, false}) do
        local job = ship()
        job.platform_data.platform.ignore_surface_conditions, job.target_surface.ignore_surface_conditions = saved, not saved
        local report = RestoreReport.read(job, cargo())
        has(report, saved and "Surface conditions are ignored in the stored copy and apply on the ship" or "Surface conditions are ignored on the ship and apply in the stored copy")
        assert(report.differences == 1 and not report.notes, text(report))
    end
end)

check("another name of the ship and stops that this server does not have", function()
    local job = ship()
    local hub = machine("space-platform-hub", 0)
    local platform = {name = "Ark two", weight = 10, damaged_tiles = {}}
    hub.surface, hub.force = {platform = platform}, {platforms = {platform}}
    job.target_platform.name = "Ark two"
    job.entity_map[9], job.entities_to_create[4] = hub, record(hub, 9)
    local reading = {name = "Ark", weight = 10, damaged_tiles = ""}
    job.platform_data.verification.entity_flags.entity_9 = {platform = reading}
    job.platform_data.platform.schedule = {current = 1, records = {{station = "nauvis"}, {station = "vulcanus"}}, interrupts = {}}
    local report = RestoreReport.read(job, cargo())
    has(report, "The flight schedule lost its stop at vulcanus, which this server does not have")
    assert(report.differences == 1 and not report.notes, text(report) .. table.concat(report.notes or {}, "\n"))
    assert(reading.name == "Ark", "the stored copy was changed")
    platform.weight = 8
    has(RestoreReport.read(job, cargo()), "space-platform-hub at (0.0, 0.5) differs in its floor weight: original 10, copy 8")
end)

check("readings that an export without a transfer keeps apart are used as well", function()
    local job, on = ship()
    job.platform_data.verification = {restore_readings = job.platform_data.verification}
    on.first.energy = 0
    local report = RestoreReport.read(job, cargo())
    has(report, "accumulator at (4.5, 0.5) differs in its stored energy: original 500, copy 0")
    assert(report.differences == 1 and not report.notes, text(report))
end)
