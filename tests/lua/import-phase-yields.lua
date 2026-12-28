-- Real scheduler, pipeline, completion and phase recorder; fake engine operations.
-- Checks the import verdict, activation, hold and publication, not Factorio's physical item/fluid behavior.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function none() return 0 end
local function noop() end
local function size(t) local n = 0; for _ in pairs(t or {}) do n = n + 1 end; return n end
local GameUtils = assert(loadfile(root .. "utils/game-utils.lua", "t",
    setmetatable({require = function() return {} end, log = noop}, {__index = _G})))()

local function scenario(options)
    local events, spans, open, cache = {}, {}, {}, {}
    local env = setmetatable({game = {tick = 100, print = noop, forces = {}}, log = noop,
        script = {active_mods = {}},
        storage = {async_jobs = {}, async_job_results = {}, surface_export_config = {}},
        prototypes = {entity = {beacon = {type = "beacon"}}}, table_size = size}, {__index = _G})
    local function mark(name)
        events[#events + 1] = {name = name, tick = env.game.tick}
        if options.errorAt == name then error("injected " .. name .. " error") end
    end
    local function start(_, name)
        spans[name] = spans[name] or {startTick = env.game.tick}
        -- Real Timing.start returns when a stage is already running. Throwing here
        -- would accidentally prevent the very replay this regression must detect.
        if open[name] then return end
        open[name] = true
    end
    local function stop(_, name)
        if not open[name] then return end
        spans[name].endTick = env.game.tick
        open[name] = nil
    end
    cache["utils/operation-timing"] = {start = start, stop = stop, fail = noop, finish = noop,
        scope = function(id, name, fn, ...)
            start(id, name); local result = fn(...); stop(id, name); return result
        end}
    local stub = setmetatable({}, {__index = function() return noop end})
    for _, name in ipairs({"utils/surface-lock", "core/import-session", "utils/export-cache",
        "core/export-pipeline", "import_phases/circuit_memory", "core/gateway-config-staging",
        "utils/util", "utils/platform-schedule", "utils/version-compat", "core/import-target",
        "utils/transaction-history",
        "export_scanners/inventory-scanner", "export_scanners/fluid-registry",
        "export_scanners/entity-scanner"}) do cache[name] = stub end
    cache["utils/debug-export"] = {destination_snapshot_enabled = function() return false end,
        write_failure_black_box = function()
            mark("black_box")
            if options.blackBoxFailure then error("injected diagnostic error") end
            return "failure.json"
        end}
    cache["core/gateway"] = {evacuate_passengers = function()
        if options.evacuation == "throw" then error("injected evacuation error") end
        if options.evacuation == "missing" then return nil end
        return {success = not options.evacuation, failures = options.evacuation and 1 or 0}
    end}
    cache["utils/game-utils"] = {INSERTER_BONUSES = {}, pcall_warn = function(_, fn) fn() end, ACTIVATABLE_ENTITY_TYPES = {inserter = true, beacon = true},
        ENERGY_STORAGE_TYPES = {accumulator = true}, CRAFT_TYPES = GameUtils.CRAFT_TYPES, read_craft = GameUtils.read_craft,
        script_enabled = GameUtils.script_enabled, round_position = GameUtils.round_position, read_orders = GameUtils.read_orders, run_beacons = GameUtils.run_beacons, write_burner_heat = GameUtils.write_burner_heat,
        read_temperature = GameUtils.read_temperature, same_temperature = GameUtils.same_temperature, write_temperature = GameUtils.write_temperature,
        delete_platform = function(platform) mark("discard"); platform.valid = false; return true end}
    cache["core/destination-hold"] = {
		go_live = function() mark("release"); return true end,
        get = function() if options.foreignHold then return {platform_index = 999, surface_index = 999} end end,
        discard = function() error("discarded a different held platform") end,
        stage = function(id, platform)
        assert(id == "transfer", "hold must be keyed on job.transfer_id")
        mark("hold")
        if options.holdFailure then return false, "injected hold failure" end
        platform.paused = true
        options.stagedHold = {}
        return true, options.stagedHold
    end}
    cache["core/deserializer"] = {
        restore_entity_state = function() end,
        create_entity = function(_, record)
            if record.type == "deconstructible-tile-proxy" then return nil end
            if record.type == "item-request-proxy" then
                mark("order")
                return options.order ~= "lost" and {valid = true, type = record.type, name = record.name, get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none,
                    insert_plan = {}, removal_plan = {}} or nil
            end
            mark("beacon")
            return options.largeInventory and env.storage.async_jobs.test.entity_map[2] or {valid = true, type = "beacon", name = "beacon", get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none}
        end,
        new_item_state_session = function() return {applied = 0, failed = 0, declined = 0} end,
        release_item_state_session = noop,
        restore_deferred_control_behavior = function() return 0 end,
        restore_inventories = function(entity, _, _, session)
            mark("inventory")
            if options.declined and entity.type == "inserter" then session.declined = session.declined + 1 end
            if options.largeInventory and entity.type ~= "beacon" then
                assert(env.storage.async_jobs.test.entity_map[2].disabled_by_script == (options.beacons == "stopped"),
                    "a machine is filled with the beacons that ran on the original")
            end
            -- Completion must re-disable an entity before handing control back to the game.
            entity.disabled_by_script = false
        end,
    }
    cache["import_phases/tile_restoration"] = {process = function(job)
        mark("tiles"); job.tiles_placed = true
    end}
    cache["import_phases/platform_hub_mapping"] = {
        process = function(job) mark("hub_mapping"); job.hub_mapped = true end,
        restore_hub = function(_, cargo) mark(cargo and "hub_cargo" or "hub") end,
    }
    cache["import_phases/entity_creation"] = {CREATED_LAST = {["item-request-proxy"] = true, ["deconstructible-tile-proxy"] = true}, process_batch = function(job)
        mark("entity_batch"); job.current_index = job.current_index + 1
        return job.current_index == 2
    end, check_place = function() end, apply_place_verdict = function(_, success) return success end, apply_belt_orientation_verdict = function(_, success, result)
        if not options.orientationFailure then return success end
        result.success = false; result.failedStage = result.failedStage or "belts"
        return false
    end}
    cache["import_phases/belt_restoration"] = {
        attribute_lines = function() return {} end,
        validate_side_groups = function() return true end,
        restore_side_groups = function()
            mark("belt_batch"); return 1, 0, options.beltFailure and 1 or 0, 0,
                {applied = 0, failed = 0, unmatched = 0, declined = 0, merge_discarded = 0}
        end,
    }
    cache["import_phases/entity_state_restoration"] = {restore_all = function() mark("state") end}
    cache["import_phases/active_state_restoration"] = {
        service_pending_progress = noop,
        with_full_room = function(_, fill) return fill() end,
        restore_held_items_only = function() mark("held_items") end,
        restore = function(_, map, _, transfer)
            mark("activate")
            local original = not options.standalone and not options.snapshot and "transfer" or nil
            assert(transfer == original, "only a transfer may be refused for a machine that stays off, because only it has an original")
            if map[2] then map[2].disabled_by_script = options.beacons == "stopped" end
            map[1].disabled_by_script = false
            if options.activationFailure then error("furnace input full") end
        end,
    }
    cache["import_phases/fluid_restoration"] = {restore = function()
        if options.largeInventory then
            assert(env.storage.async_jobs.test.entity_map[2].disabled_by_script,
                "beacon still active after inventory restoration")
        end
        mark("fluids"); return {count = 0, segment_temps = {witness = 15}}
    end}
    cache["validators/ship-settings"] = {
        read = function(_, _, entity_map)
            assert(options.settings ~= "unread", "injected unreadable copy")
            return assert(entity_map, "the copy was read as the original")
        end,
        differences = function(_, _, _, groups)
            local lists = groups and groups.player
            assert(not options.ghosts or (lists.joined.existing and not lists.joined.pasted), "the check cannot tell whose list it is")
            local lost = options.settings == "lost" or options.ghosts == "lost" or options.ghosts == "list"
            return lost and {"a setting differs", "another one differs"} or {}
        end}
    cache["validators/transfer-validation"] = {
        validate_import = function(_, expected, opts)
            mark("validate"); assert(opts.segment_temps.witness == 15)
            assert(expected.tiles == env.storage.async_jobs.test.tiles_to_place, "transfer validation must receive the payload tiles")
            local store = env.storage.async_jobs.test.entity_map[3]
            if store then assert(store.energy == 500, "validated the charge gained during preparation") end
            return not options.reject, {success = not options.reject, mismatchDetails = "injected rejection"}
        end,
    }
    cache["validators/restore-report"] = {read = function(_, cargo)
        assert(options.snapshot, "a transfer was treated like a restored ship")
        mark("report")
        return {differences = 1, cargo = cargo}
    end}
    if options.hubRequests then
        cache["core/construction-requests"] = {restore = function() mark("hub_requests") end, relist = noop}
    end
    env.require = function(path)
        local name = path:match("^modules/surface_export/(.*)$")
        if not name then
            return {send_json = function(name, payload)
                assert(name == "surface_export_import_complete")
                mark("publish")
                assert(payload.success == (payload.validation and payload.validation.success == true))
            end}
        end
        if not cache[name] then cache[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
        return cache[name]
    end
    env.require("modules/surface_export/import_phases/belt_batches").plan = function()
        return {batches = {{indices = {1}, cost = 1}, {indices = {2}, cost = 1}}, cursor = 1, networks = 1}
    end
    local job = {job_id = "test", type = "import", started_tick = 100, current_index = 0,
        platform_name = "test", total_entities = 2, metrics = {}, tiles_to_place = {},
        target_surface = {valid = true}, target_platform = {name = "test", valid = true, paused = true},
        entity_map = {[1] = {valid = true, type = "inserter", name = "inserter", disabled_by_script = true, get_upgrade_target = noop, get_control_behavior = noop, to_be_deconstructed = noop, get_max_inventory_index = none,
            position = {x=1.5,y=0.5}, held_stack = {valid=true,valid_for_read=false}}},
        entities_to_create = {{entity_id = 1, name = "inserter", type = "inserter", position = {x = 1.5, y = 0.5}},
            {entity_id = 2, name = "beacon", type = "beacon"}},
        platform_data = {_standaloneImport = options.snapshot, platform = {paused = true, ignore_surface_conditions = options.conditions}, belt_side_groups = {{}, {}},
            verification = {item_counts = {}, fluid_counts = {}}}}
    if options.evacuation then
        cache["core/destination-hold"] = nil
        cache["utils/platform-identity"] = function() return "destination-uid" end
        cache["utils/surface-lock"] = {complete_cargo_pods = function()
            if options.partialQuarantine then error("injected partial hold failure") end
            return 0, 0, 0
        end}
        job.target_surface.index = 8
        job.target_surface.find_entities_filtered = function(filter)
            if filter.name then return {} end
            return {job.entity_map[1]}
        end
        job.target_platform.index, job.target_platform.surface = 3, job.target_surface
        env.game.forces.player = {valid=true, name="player", platforms={[3]=job.target_platform},
            get_surface_hidden=function() return false end, set_surface_hidden=function()
                if options.quarantineFailure then error("injected quarantine failure") end
            end}
        job.target_platform.force = env.game.forces.player
        job.entity_map[1].unit_number, job.entity_map[1].active, job.entity_map[1].is_updatable = 1, true, true
    end
    if not options.standalone then job.transfer_id = "transfer" end
    if options.route then
        job.park_target = "surfexp_gateway_hub"
        job.target_platform.space_location = {name = "surfexp_gateway_hub"}
        job.resume_route, job.route_hold = options.route == "resume", options.route == "hold"
        job.route_hold_planet = options.holdPlanet
    end
    if options.identity then
        job.force_name = "player"
        job.target_surface.index = 8
        job.target_platform.index, job.target_platform.surface = 3, job.target_surface
        job.target_platform.hub = {valid = true, unit_number = 401}
        env.storage.source_recovery_surface_epochs = {[8] = "fixture-epoch"}
    end
    job.platform_data.platform.construction_requests = {enabled = false, size = 0, zeros = {}}
    job.target_platform.hub = job.target_platform.hub or {}
    job.target_platform.hub.request_missing_construction_materials = false
    job.target_platform.hub.get_requester_point = function() return {sections = {}} end
    if options.largeInventory then
        for _, ed in ipairs(job.entities_to_create) do
            local items = {}; for i = 1, 600 do items[i] = {name = "iron-plate", count = i} end
            ed.specific_data = {inventories = {{items = items}}}
        end
        job.frozen_states = {["2"] = options.beacons ~= "stopped"}
    end
    -- Left-lane pickup is disabled on the source. Exercise the final physical read
    -- even when the cargo validator and all the preceding phases report success.
    local inserter = job.entities_to_create[1]
    inserter.specific_data = inserter.specific_data or {}
    if options.flagFailure ~= "unmeasured" then
        job.platform_data.verification.entity_flags = {entity_1 = {pickup_from_left_lane = false, pickup_from_right_lane = true,
            filters = {count=0, enabled=false, mode=false, circuit = false, slots = {}},
            hand = {name="inserter", position={x=1.5,y=0.5}, occupied=false}}}
    end
    inserter.specific_data.pickup_from_right_lane = true
    inserter.specific_data.use_filters = false
    job.entity_map[1].use_filters, job.entity_map[1].filter_slot_count = false, 0
    job.entity_map[1].pickup_from_right_lane = true
    if options.flagFailure ~= "missing" then
        inserter.specific_data.pickup_from_left_lane = options.flagFailure == "changed"
    end
    if options.flagFailure == "unreadable" then
        setmetatable(job.entity_map[1], {__index = function(_, field)
            if field == "pickup_from_left_lane" then error("injected read error") end
        end})
    else
        job.entity_map[1].pickup_from_left_lane = options.flagFailure == "reset" or options.flagFailure == "changed"
    end
    if options.storedEnergy then
        local record = {entity_id = 3, name = "accumulator", type = "accumulator", position = {x = 4.5, y = 6}, specific_data = {energy = 500}}
        table.insert(job.entities_to_create, record)
        -- Placed with 500, then charged by sunlight while later phases ran.
        job.entity_map[3] = {valid = true, name = "accumulator", type = "accumulator", energy = 9750, get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none}
        job.entity_map[1].get_logistic_point = noop
        job.platform_data.verification.entity_flags.entity_3 = {energy = options.storedEnergy == "lost" and 501 or 500}
    end
    local lines = {}
    if options.builders then
        env.log = function(message) if message:find("[Import] Builder ", 1, true) then lines[#lines + 1] = message end end
        env.game.get_player = function(name) return name == "present" and {name = name} or nil end
        for index, name in ipairs({"present", "gone", "gone", "gone", "left"}) do
            table.insert(job.entities_to_create, {entity_id = 20 + index, name = "stone-wall", type = "wall", position = {x = index, y = 9}, last_user = name})
            job.entity_map[20 + index] = {valid = true, name = "stone-wall", type = "wall", get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none}
        end
        job.entity_map[1].get_logistic_point = noop
    end
    if options.heat then
        table.insert(job.entities_to_create, {entity_id = 8, name = "heat-pipe", type = "heat-pipe", position = {x = 6.5, y = 2.5},
            specific_data = {temperature = string.format("%a", 900.1)}})
        job.entity_map[8] = {valid = true, name = "heat-pipe", type = "heat-pipe", temperature = 900.1, get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none}
        job.entity_map[1].get_logistic_point = noop
        job.platform_data.verification.entity_flags.entity_8 = {temperature = {temperature = string.format("%a", options.heat == "lost" and 901 or 900.1)}}
    end
    if options.order == "floor" then
        table.insert(job.entities_to_create, {entity_id = 7, name = "deconstructible-tile-proxy", type = "deconstructible-tile-proxy", position = {x = 7, y = 8}, specific_data = {}})
    end
    if options.order then
        table.insert(job.entities_to_create, {entity_id = 6, name = "item-request-proxy", type = "item-request-proxy", position = {x = 2, y = 9}, specific_data = {}})
        job.entity_map[1].get_logistic_point = noop
        job.marked_items = {{valid = true, position = {x = 3, y = 1}, order_deconstruction = function() mark("order") return options.order ~= "loose" end}}
        job.platform_data.verification.entity_flags.entity_6 = {order = {proxy_target = false, insert_plan = "", removal_plan = ""}}
    end
    if options.ghosts then
        table.insert(job.entities_to_create, {entity_id = 4, name = "entity-ghost", type = "entity-ghost",
            specific_data = {ghost_name = "lab", insert_plan = {},
                ghost_settings = {blueprint = {name = "saved", ["list existing"] = "ours", ["list pasted"] = "ours"}}}})
        local groups = {"existing"}
        job.force_name = "player"
        -- Members of the pasted list: this copy's own section, and another ship's in one scenario.
        local function user(surface) return {owner = {surface = {index = surface}}} end
        env.game.forces.player = {name = "player", get_logistic_groups = function() return groups end,
            get_logistic_group = function()
                if options.shared == "unreadable" then error("lost members") end
                return {members = {user(job.target_surface.index), options.shared and user(999) or nil}}
            end,
            delete_logistic_group = function(name) mark("sweep " .. name) end}
        local function ghost(force)
            return {valid = true, type = "entity-ghost", name = "entity-ghost", force = force, get_logistic_point = noop, get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none,
                ghost_name = "lab", position = {x = 3, y = 4}, item_requests = {}, insert_plan = {}, settings = "none"}
        end
        job.entity_map[4] = ghost(env.game.forces.player)
        cache["utils/ghost-settings"] = {
            write = function(ghost, settings)
                mark("ghosts"); ghost.settings = settings.blueprint.name; groups = {"existing", "pasted"}
            end,
        }
        job.platform_data.verification.entity_flags.entity_4 = {ghost = {name = "lab", x = 3, y = 4, requests = {}, size = 0, plan = 0}}
        if options.secondForce then
            local blue = {name = "blue", delete_logistic_group = function(name) mark("sweep blue " .. name) end}
            for _, call in ipairs({"get_logistic_groups", "get_logistic_group"}) do blue[call] = env.game.forces.player[call] end
            env.game.forces.blue = blue
            table.insert(job.entities_to_create, {entity_id = 5, name = "entity-ghost", type = "entity-ghost",
                specific_data = job.entities_to_create[#job.entities_to_create].specific_data})
            job.entity_map[5] = ghost(blue)
            job.platform_data.verification.entity_flags.entity_5 = {ghost = {name = "lab", x = 3, y = 4, requests = {}, size = 0, plan = 0}}
        end
        job.entity_map[1].get_logistic_point = noop
    end
    if options.largeInventory then
        -- A running speed beacon raises the limit from 1,778 to 40,000 J. An efficiency beacon lowers it to that.
        local heat, stopped = 0, true
        local function limit()
            local filled = 0
            for _, event in ipairs(events) do if event.name == "inventory" then filled = filled + 1 end end
            return filled == 2 and (options.beacons == "running") ~= stopped and 40000 or 1778
        end
        job.entity_map[2] = setmetatable({valid = true, type = "beacon", name = "beacon", get_upgrade_target = noop, to_be_deconstructed = noop, get_max_inventory_index = none}, {
            __index = function(_, key) if key == "disabled_by_script" then return stopped end end,
            __newindex = function(_, key, value)
                assert(key == "disabled_by_script")
                stopped = value
                heat = math.min(heat, limit())
            end})
        inserter.specific_data.burner = {remaining_burning_fuel = 0, heat = 30000}
        job.platform_data.verification.entity_flags.entity_1.burner = {currently_burning = false, remaining_burning_fuel = 0, heat = 30000}
        job.entity_map[1].get_logistic_point = noop
        job.entity_map[1].burner = setmetatable({remaining_burning_fuel = 0}, {
            __index = function(_, key) return key == "heat" and heat or nil end,
            __newindex = function(_, key, value)
                assert(key == "heat")
                heat = math.min(value, limit())
            end})
    end
    if options.legacyWait then
        job.phase1_started, job.pending_beacon_tick = true, 103
    end
    -- Building starts with surface conditions ignored. In one scenario the game does not take the last write.
    local ignored = true
    setmetatable(job.target_surface, {__index = function(_, key) if key == "ignore_surface_conditions" then return ignored end end,
        __newindex = function(surface, key, value)
            if key ~= "ignore_surface_conditions" then return rawset(surface, key, value) end
            mark("conditions")
            if options.conditionsStuck then return end
            ignored = value
        end})
    env.storage.async_jobs.test = job
    for _ = 1, 25 do
        -- Reload module locals each tick: progress must live in the saved job table.
        for _, name in ipairs({"core/async-processor", "core/import-pipeline", "core/import-completion"}) do cache[name] = nil end
        local processor = env.require("modules/surface_export/core/async-processor")
        processor.set_show_progress(false)
        if options.smallBatches then processor.set_batch_size(1) end
        local ok, err = pcall(processor.process_tick)
        if options.errorAt and (not ok or job.completion_interrupted) then
            -- Re-enter through the real scheduler after reloading Lua modules, as on later ticks.
            local count = #events
            for _ = 1, 3 do
                env.game.tick = env.game.tick + 1
                cache["core/async-processor"] = nil
                processor = env.require("modules/surface_export/core/async-processor")
                pcall(processor.process_tick)
            end
            assert(#events == count, "interrupted " .. options.errorAt .. " repeated side effects")
            assert(job.completion_interrupted, "missing durable interruption evidence")
            assert(not spans.activation or options.errorAt == "publish", "advanced after interruption")
            if options.errorAt == "publish" then
                assert(env.storage.async_job_results.test.complete == false, "interrupted publication reported completion")
            end
            print("PASS " .. options.errorAt .. " exception cannot replay after module reload")
            return
        end
        assert(ok, tostring(err))
        if (options.quarantineFailure or options.partialQuarantine) and job.completion_interrupted then
            assert(env.storage.async_jobs.test == job, "failed quarantine lost exact job references")
            assert(job.target_platform.hidden and job.target_platform.paused)
            local count = #events
            for _ = 1, 3 do env.game.tick = env.game.tick + 1; processor.process_tick() end
            assert(#events == count, "failed quarantine replayed completion")
            if options.partialQuarantine then
                for newer = 1, 30 do env.storage.async_job_results["znewer_" .. newer] = {status = "completed"} end
                env.require("modules/surface_export/core/job-results").prune(25)
                assert(env.storage.async_job_results[job.job_id], "pruning removed evidence owned by interrupted job")
                local holds = cache["core/destination-hold"]
                assert(holds.get("transfer").preparation_failed)
                assert(not holds.discard("transfer", job.job_id), "refused evacuation cleared interrupted job")
                assert(env.storage.async_jobs.test == job)
                options.evacuation = nil
                assert(holds.discard("transfer", job.job_id), "partial quarantine could not be discarded")
                assert(not env.storage.async_jobs.test and not holds.get("transfer"))
                assert(env.require("modules/surface_export/core/job-status").read("test").state == "failed")
                assert(env.storage.async_job_results.test.validation.cleanup_failed, "cleanup erased original failure")
            end
            print("PASS failed quarantine retains job references and stops completion replay")
            return
        end
        assert(not job.completion_interrupted or options.evacuation or options.keeps == "held",
            job.completion_interrupted and job.completion_interrupted.error)
        if not env.storage.async_jobs.test or (options.keeps == "held" and job.completion_interrupted) then break end
        assert(job.entity_map[1].disabled_by_script, "entity active between phases")
        assert(not job.entity_map[2] or job.entity_map[2].disabled_by_script, "an unpowered beacon would starve between phases")
        assert(job.target_platform.paused, "platform unpaused before verdict")
        env.game.tick = env.game.tick + 1
        -- It flows into the next pipe while the copy is built.
        if job.entity_map[8] then job.entity_map[8].temperature = job.entity_map[8].temperature - 5 end
    end
    -- A ship that nothing can hold keeps its job, which names it.
    assert((env.storage.async_jobs.test == nil) == not (options.keeps and options.holdFailure), "job never finished, or lost the ship it could not hold")
    local result = env.storage.async_job_results.test
    if options.identity then
        assert(result.target_identity.platform_index == 3 and result.target_identity.surface_index == 8)
        assert(result.target_identity.platform_uid == "fixture-epoch:401" and result.target_identity.force_name == "player")
    end
    local function eventTicks(name)
        local ticks = {}; for _, e in ipairs(events) do if e.name == name then ticks[#ticks + 1] = e.tick end end
        return ticks
    end
    local function before(first, second)
        local a, b
        for index, event in ipairs(events) do
            if event.name == first then a = index end
            if event.name == second and not b then b = index end
        end
        assert(a and b and a < b, first .. " must precede " .. second)
    end
    assert(#eventTicks("publish") == 1, "completion must publish exactly once")
    assert(#eventTicks("conditions") == 1, "the setting for surface conditions was not put back once")
    assert(options.conditionsStuck or ignored == (options.conditions == true), "the ship did not get its own setting for surface conditions")
    if options.conditions ~= nil then
        before("hub_cargo", "conditions"); before("conditions", "validate")
        if options.order then before("order", "conditions") end
        assert(result.validation.success == not options.conditionsStuck, tostring(result.validation.mismatchDetails))
        if options.conditionsStuck then
            assert(result.validation.mismatchDetails == "The copy did not get the original's setting for ignoring surface conditions" and #eventTicks("hold") == 0,
                tostring(result.validation.mismatchDetails))
        end
    end
    if options.keeps then
        assert(#eventTicks("discard") == 0 and job.target_platform.valid, "a restored ship was deleted, and its stored copy can be the last one")
        local verdict = result.validation
        assert(verdict.success == (options.keeps == "live") and verdict.restoreReport.differences == 1, tostring(verdict.mismatchDetails))
        if options.keeps == "live" then
            assert(not verdict.mismatchDetails and not verdict.failedStage)
            assert(#eventTicks("release") == (options.standalone and 0 or 1), "a restored ship stayed held")
            assert(eventTicks("report")[1] == eventTicks("activate")[1] and (options.standalone or verdict.restoreReport.cargo), "the ship ran before it was compared")
            if not options.standalone then before("report", "activate") end
            assert(not options.hubRequests or #eventTicks("hub_requests") == 1, "the hub of a restored ship asks again for what a player had cancelled")
        else
            assert(verdict.cleanup_failed and verdict.cleanup_error == verdict.mismatchDetails and #eventTicks("release") == 0)
            assert(job.target_platform.paused and job.target_platform.hidden and job.completion_interrupted, "a ship that stopped halfway is not held")
        end
        print("PASS " .. options.label)
        return
    end
    if not options.standalone then
        before("fluids", "validate")
        assert(#eventTicks("hub_cargo") == 1 and eventTicks("hub_cargo")[1] == eventTicks("validate")[1],
            "a held hub could build with its cargo or send it away before the check")
    end
    if options.storedEnergy == "kept" then
        local stored = assert(options.stagedHold.stored_energy[1], "the hold cannot restore the charge on release")
        assert(result.validation.success and stored.entity == job.entity_map[3] and stored.energy == 500)
    elseif options.storedEnergy then
        assert(result.validation.success == false and #eventTicks("hold") == 0)
        assert(result.validation.mismatchDetails:find("The stored energy of accumulator at (4.5, 6.0) was not saved as it is on the original", 1, true), result.validation.mismatchDetails)
    end
    if options.builders then
        assert(result.validation.success, result.validation.mismatchDetails)
        assert(#lines == 2 and lines[1] == "[Import] Builder 'gone' is not a player on this server. 3 machines arrive without a builder."
            and lines[2] == "[Import] Builder 'left' is not a player on this server. 1 machine arrives without a builder.", table.concat(lines, "\n"))
    end
    if options.heat == "kept" then
        assert(result.validation.success, "heat that flowed while the copy was built refused a healthy ship: " .. tostring(result.validation.mismatchDetails))
        local stored = assert((options.stagedHold.temperatures or {})[1], "the hold cannot restore the heat on release")
        assert(stored.entity == job.entity_map[8] and stored.temperature == 900.1)
    end
    if options.order then
        before("inventory", "order"); before("held_items", "order"); before("order", "validate")
        assert(#eventTicks("order") == 2 and eventTicks("order")[1] == eventTicks("validate")[1], "a held platform could act on an order before the check")
        assert(result.validation.success == (options.order == "kept"), tostring(result.validation.mismatchDetails))
        if options.order ~= "kept" then
            local reason = ({lost = "item-request-proxy at (2.0, 9.0) is missing from the copy", floor = "removal order for the floor at (7.0, 8.0) could not be placed on the copy"})[options.order]
                or "An item on the floor at (3.0, 1.0) lost its removal order"
            assert(result.validation.mismatchDetails:find(reason, 1, true) and #eventTicks("hold") == 0)
        end
    end
    if options.ghosts then
        before("fluids", "ghosts"); before("ghosts", "validate")
        assert(eventTicks("ghosts")[1] == eventTicks("validate")[1], "a held platform could act on a removal mark before the check")
        assert(#eventTicks("sweep existing") == 0, "a refusal deleted a request group of the destination")
        assert(#eventTicks("sweep blue existing") == 0 and #eventTicks("sweep blue pasted") == (options.secondForce and options.ghosts == "lost" and 1 or 0),
            "a refusal did not remove exactly what a second force's ghosts brought")
        assert(#eventTicks("sweep pasted") == ((options.ghosts == "kept" or options.shared) and 0 or 1), tostring(result.validation.mismatchDetails))
        if options.ghosts ~= "kept" then
            assert(result.validation.success == false and #eventTicks("hold") == 0)
            assert(result.validation.mismatchDetails == "a setting differs", result.validation.mismatchDetails)
        else assert(result.validation.success, tostring(result.validation.mismatchDetails)) end
    end
    if options.largeInventory then
        local writes = eventTicks("inventory")
        assert(#writes == 2 and writes[1] < writes[2], "large inventories shared a callback or replayed")
        assert(result.validation.success, "a heat the machine can hold was refused: " .. tostring(result.validation.mismatchDetails))
        local stored = assert(options.stagedHold.burner_heat[1], "the hold cannot restore the heat on release")
        assert(stored.entity == job.entity_map[1] and stored.heat == 30000)
    end
    if options.settings then
        local found = result.validation.mismatchDetails
        assert(options.settings == "lost" and found == "a setting differs" and not result.validation.measurementErrors
            or found:find("injected unreadable copy", 1, true) and result.validation.measurementAvailable == false, found)
    end
    if options.conditionsStuck or options.settings or options.reject or options.declined or options.beltFailure or options.holdFailure or options.orientationFailure or options.activationFailure or options.flagFailure or options.storedEnergy == "lost" or options.heat == "lost" or (options.order and options.order ~= "kept") or (options.ghosts and options.ghosts ~= "kept") then
        assert(result.validation.success == false)
        if options.declined then
            assert(result.validation.exportStringWrites.declined > 0 and #eventTicks("hold") == 0)
            assert(result.validation.mismatchDetails:find("An item in inserter at (1.5, 0.5) could not be restored completely", 1, true))
        end
        if options.flagFailure then
            assert(result.validation.mismatchDetails:find("pickup from the left lane", 1, true))
            assert(#eventTicks("hold") == 0 and #eventTicks("activate") == 0)
            if options.flagFailure ~= "reset" and options.flagFailure ~= "changed" then
                assert(result.validation.measurementAvailable == false)
            end
        end
        assert(#eventTicks("black_box") == 1, "failure diagnostic must be attempted")
        if options.activationFailure then
            assert(result.validation.mismatchDetails:find("furnace input full") and not result.validation.destinationHeld)
        elseif not options.holdFailure then assert(not spans.activation) end
        if options.evacuation then
            assert(#eventTicks("discard") == 0 and job.target_platform.valid)
            assert(result.validation.cleanup_failed and result.validation.cleanup_error:find("evacuation"))
            local holds = cache["core/destination-hold"]
            local hold = holds.get("transfer")
            assert(hold and hold.preparation_failed and hold.job_id == job.job_id and hold.platform_uid == "destination-uid")
            assert(job.entity_map[1].disabled_by_script and job.target_platform.hidden and job.target_platform.paused)
            assert(not holds.go_live("transfer", job.job_id), "failed validation authorized release")
            options.evacuation = nil
            assert(holds.discard("transfer", job.job_id), "confirmed evacuation could not retry cleanup")
            assert(not holds.get("transfer") and not job.target_platform.valid)
        else
            assert(#eventTicks("discard") == 1 and not job.target_platform.valid)
            before("black_box", "discard")
        end
    else
        assert(#eventTicks("activate") == 1)
        if not options.standalone then before("validate", "activate") end
        before("activate", "publish")
        if not options.standalone then
            assert(result.validation.success == true and #eventTicks("hold") == 1)
            before("activate", "hold")
            before("hold", "publish")
            assert(eventTicks("hold")[1] == spans.activation.endTick, "activation escaped its hold callback")
			if options.snapshot then
				assert(#eventTicks("release") == 1, "validated snapshot remained held for a source deletion that will never arrive")
				assert(eventTicks("release")[1] == eventTicks("hold")[1])
			else assert(#eventTicks("release") == 0, "transfer released before controller acknowledgement") end
        else
            assert(#eventTicks("hold") == 0, "standalone import acquired a transfer hold")
        end
    end
    if options.route then
        local hold = options.stagedHold
        if options.snapshot then
            assert(hold and not hold.resume_route and not hold.route_hold, "a standalone snapshot never continues a route")
        else
            assert(hold and (hold.resume_route == true) == (options.route == "resume") and (hold.route_hold == true) == (options.route == "hold"),
                "the import job's route decision reaches the destination hold that go_live acts on")
            assert(hold.route_hold_planet == options.holdPlanet, "the planet a route hold names reaches the destination hold")
        end
    end
    print("PASS " .. options.label .. ": verdict, activation, hold and publication")
end

scenario({label = "transfer"})
scenario({label = "a charge gained during preparation is undone before validation and handed to the hold", storedEnergy = "kept"})
scenario({label = "refuse a charge that differs from the original", storedEnergy = "lost"})
scenario({label = "heat that flowed while the copy was built is put back before validation and handed to the hold", heat = "kept"})
scenario({label = "refuse a temperature that differs from the original", heat = "lost"})
scenario({label = "each missing builder gets one line with the number of machines", builders = true})
scenario({label = "ghost settings are pasted in the tick of the final check", ghosts = "kept"})
scenario({label = "a refused import removes the request groups its ghosts created", ghosts = "lost"})
scenario({label = "a changed list that the ship brought refuses the import", ghosts = "list"})
scenario({label = "a lost setting refuses the import", settings = "lost"})
scenario({label = "settings that cannot be read refuse the import", settings = "unread"})
scenario({label = "a refused import leaves a list that another ship has joined", ghosts = "lost", shared = "joined"})
scenario({label = "a refused import leaves a list whose users cannot be read", ghosts = "lost", shared = "unreadable"})
scenario({label = "ghosts of a second force use the lists that force has", ghosts = "kept", secondForce = true})
scenario({label = "a refused import removes what each force's ghosts brought", ghosts = "lost", secondForce = true})
scenario({label = "an import saved before the update pastes its ghosts", ghosts = "kept", legacyWait = true})
scenario({label = "an item order is made after the inventories, in the tick of the final check", order = "kept"})
scenario({label = "a loose item that loses its removal order refuses the transfer", order = "loose"})
scenario({label = "a lost item order refuses the import", order = "lost"})
scenario({label = "floor that loses its removal order refuses the transfer", order = "floor"})
scenario({label = "a ship that ignored surface conditions does so again when everything is in place", conditions = true, order = "kept"})
scenario({label = "a ship under surface conditions is built without them and gets them back", conditions = false, order = "kept"})
scenario({label = "a setting for surface conditions that the game does not take refuses the transfer", conditions = false, conditionsStuck = true})
scenario({label = "a declined inventory write blocks commit even with equal totals", declined = true})
for _, failure in ipairs({"missing", "unmeasured", "unreadable", "reset", "changed"}) do
    scenario({label = "refuse " .. failure .. " inserter setting despite matching cargo", flagFailure = failure})
end
scenario({label = "route arrival that resumes", route = "resume"})
scenario({label = "route arrival held for a planet this server lacks", route = "hold", holdPlanet = "gleba"})
scenario({label = "route flags on a standalone snapshot", route = "resume", snapshot = true})
scenario({label = "machines are filled and checked beside running beacons, in bounded passes", largeInventory = true, smallBatches = true, beacons = "running"})
scenario({label = "a beacon stopped on the original stays stopped", largeInventory = true, smallBatches = true, beacons = "stopped"})
scenario({label = "heat above what an efficiency beacon allows is kept while that beacon had no power", largeInventory = true, beacons = "starved"})
scenario({label = "standalone with retained import identity", standalone = true, identity = true})
scenario({label = "validated standalone snapshot", snapshot = true})
scenario({label = "a restored ship with other amounts is kept and compared", snapshot = true, reject = true, keeps = "live"})
scenario({label = "a restored ship keeps what its hub no longer asks for", snapshot = true, hubRequests = true, keeps = "live"})
scenario({label = "a restored ship with a turned belt is kept and compared", snapshot = true, orientationFailure = true, keeps = "live"})
scenario({label = "a restored ship whose belts failed is kept and compared", snapshot = true, beltFailure = true, keeps = "live"})
scenario({label = "a restored ship without amounts in its file is kept and compared", snapshot = true, standalone = true, beltFailure = true, keeps = "live"})
scenario({label = "a restored ship that cannot be switched on is kept and held", snapshot = true, activationFailure = true, keeps = "held"})
scenario({label = "a restored ship that cannot be held is kept", snapshot = true, holdFailure = true, keeps = "held"})
scenario({label = "validation rejection", reject = true})
scenario({label = "diagnostic failure still discards", reject = true, blackBoxFailure = true})
for _, mode in ipairs({"refused", "throw", "missing"}) do
    scenario({label = "validation rejection with " .. mode .. " evacuation", reject = true, evacuation = mode})
end
scenario({label = "failed quarantine", reject = true, evacuation = "refused", quarantineFailure = true})
scenario({label = "partial quarantine", reject = true, evacuation = "refused", partialQuarantine = true})
scenario({label = "belt failure", beltFailure = true})
scenario({label = "belt orientation failure", orientationFailure = true})
scenario({label = "hold failure", holdFailure = true})
scenario({label = "furnace input full aborts destination preparation", activationFailure = true})
scenario({label = "hold identity collision", holdFailure = true, foreignHold = true})
scenario({label = "existing deferred job", legacyWait = true})
for _, phase in ipairs({"inventory", "publish"}) do
    scenario({errorAt = phase})
end
