-- Execute the real queue functions. Fake engine failures must keep their original
-- return/cleanup behavior.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function scenario(side, fault)
    local calls, deleted = {}, false
    local lock_data = fault == "held" and {cleared_belts = {}} or nil
    local function called(name) calls[#calls + 1] = name end
    local timing = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = function() return noop end})
    local force = {valid = true, name = "player", platforms = {}, get_surface_hidden = function() return false end,
        set_surface_hidden = function(_, hidden) assert(hidden == true) end}
    local hub = {valid = true, name = "space-platform-hub", position = {x = 0, y = 0},
        request_missing_construction_materials = false, get_requester_point = function() return {sections = {}} end,
        get_inventory = function() return {clear = function() called("clear") end} end}
    local entities = {hub, hub, hub}
    local surface = {valid = true, find_entities_filtered = function() called("collect"); return entities end,
        find_tiles_filtered = function() return {} end, set_tiles = function() end}
    local platform = {valid = true, index = 3, name = "fixture", force = force, space_location = {name = "nauvis"}, surface = surface, hub = hub}
    force.platforms[3] = platform
    force.create_space_platform = function(opts)
        called("create"); assert(opts.name == "destination" and opts.starter_pack == "space-platform-starter-pack")
        if fault == "platform_creation" then error("injected creation") end
        return {valid = true, index = 4, name = opts.name, force = force, hub = hub, surface = surface, hidden = false,
            apply_starter_pack = function() called("starter") end}
    end
    local schedule = {records = {}}
    local modules = {
        ["core/construction-requests"] = dofile(root .. "core/construction-requests.lua"),
        ["core/transfer-refusal"] = assert(loadfile(root .. "core/transfer-refusal.lua", "t", setmetatable({storage = {source_recovery_ready = true}}, {__index = _G})))(),
        ["utils/operation-timing"] = timing,
		["core/source-recovery"] = {platform_uid = function() return "fixture:3" end, export_job_id = function(counter, name) return string.format("%03d_%s_test-epoch", counter, name) end},
        ["utils/game-utils"] = {platform_has_hub = function() return true end, cross_surface_linked_belts = function() return fault == "crossing" and 1 or 0 end,
            delete_platform = function() called("delete"); deleted = true; return true end},
        ["core/source-belt-cargo"] = {describe = function() return "other job" end},
        ["utils/surface-lock"] = {get_lock_data = function() return lock_data end, DEFAULT_TRANSFER_LOCK_TTL_TICKS = 36000,
            lock_platform = function() called("lock"); return true end,
            unlock_platform = function() called("unlock"); return true end},
        ["utils/platform-schedule"] = {
            capture = function() called("capture"); if fault == "schedule_capture" then return nil, "capture refused" end; return schedule end,
            summarize = function() return {record_count = 0, interrupt_count = 0} end,
            validate_transfer_payload = function() return true end,
            filter_for_import = function(value) return value end,
            apply = function(_, value) called("schedule"); assert(value == schedule); return true end},
        ["export_scanners/fluid-registry"] = {new = function() return {} end},
        ["export_scanners/source-cargo-integrity"] = {new = function() return {} end},
        ["export_scanners/tile_scanner"] = {scan_surface = function(value) called("tiles"); assert(value == surface); return {} end},
        ["utils/util"] = {format_timestamp = noop, sum_items = function() return 0 end, sum_fluids = function() return 0 end},
        ["utils/version-compat"] = {PAYLOAD_SCHEMA_VERSION = 1, parse = function() return {bucket = "2.1"} end,
            runtime_bucket = function() return "2.1" end, migrate = function(value) return value end,
            check_payload_schema = function() return true end},
        ["core/import-target"] = {resolve = function() return "nauvis" end},
        ["import_phases/entity_creation"] = {placement_order = function(records) return records end},
    }
    local stub = setmetatable({}, {__index = function() return noop end})
    local env
    env = setmetatable({storage = {source_recovery_ready = true, async_job_id_counter = 0, async_jobs = {}}, log = noop,
        game = {tick = 100, print = noop, forces = {player = force}}, script = {active_mods = {base = "2.1.17"}},
        defines = {inventory = {hub_main = 1}}, require = function(path)
            local short = path:match("^modules/surface_export/(.*)$")
            if short == "core/export-completion" then return assert(loadfile(root .. short .. ".lua", "t", env))() end
            return modules[short] or stub
        end}, {__index = _G})
    local pipeline = assert(loadfile(root .. "core/" .. side .. "-pipeline.lua", "t", env))()
    local id, err
    if side == "export" then
        platform.surface=nil
        local unbuilt, unbuilt_reason=pipeline.queue(3,"player","test",2,nil,nil,nil,"fixture:3")
        assert(not unbuilt and unbuilt_reason:find("surface",1,true) and #calls==0)
        platform.surface=surface
        local rejected, reason = pipeline.queue(3, "player", "test", 2, nil, nil, nil, "stale-copy")
        assert(not rejected and reason:find("identity",1,true) and #calls==0,
            "stale selection reached source preparation")
        if fault == "held" or fault == "crossing" then
            local refused, why = pipeline.queue(3, "player", "test", 2, nil, nil, nil, "fixture:3")
            assert(not refused and why:find("belt", 1, true) and #calls == 0, "unsafe transfer froze the source")
            assert(next(env.storage.async_jobs) == nil)
            local export = pipeline.queue(3, "player", "test", nil, nil, nil, nil, "fixture:3")
            if fault == "held" then
                assert(not export and #calls == 0, "exported a platform whose cargo was held elsewhere")
            else
                assert(export and env.storage.async_jobs[export], "a linked belt blocked a non-destructive export")
                assert(env.storage.async_jobs[export].export_data.platform.construction_requests,
                    "a stored copy lacks what the hub no longer asks for, so a restored ship cannot get it back")
            end
            return
        end
        id, err = pipeline.queue(3, "player", "test", 2, "surfexp_gateway_hub", nil, nil, "fixture:3", "vulcanus")
    else id, err = pipeline.queue({_transferId = "operation", platform = {schedule = schedule},
        verification = {item_counts = {}, fluid_counts = {}}, entities = {}}, "destination", "player", "test") end
    if fault then
        assert(not id and err, "fault became queued success")
        assert(next(env.storage.async_jobs) == nil)
        assert(not deleted)
    else
        assert(id and env.storage.async_jobs[id])
        if side == "export" then
            local exported = env.storage.async_jobs[id].export_data.platform
            assert(exported.gateway_target == "surfexp_gateway_hub" and exported.route_stop == "vulcanus",
                "the transfer payload carries the Gateway it arrives at and the stop it is routed to")
            local job = env.storage.async_jobs[id]
            local function read(why, speed)
                job.entities_complete, job.current_index, job.export_data.entities = true, job.total_entities, {"stale"}
                pcall(pipeline.complete, job, 1)
                assert(job.read_speed == speed, why)
                return job.current_index == 0 and not job.entities_complete and #job.export_data.entities == 0
            end
            assert(not read("an untouched ship was read twice", nil))
            env.game.tick, lock_data = 101, {hub_built_tick = 100}
            assert(read("the hub built something that was not listed", 2) and job.export_data.tick == 101)
            env.game.tick, lock_data = 102, {hub_built_tick = 101}
            read("the hub built something that was not listed", 4)
            assert(job.entities_complete and job.current_index == 3 and job.listed_tick == 102 and #job.export_data.entities == 0,
                "a hub that never rests kept the ship locked: once it fits, the whole ship is read in the tick of its list")
            env.game.tick = 103
            assert(not read("a ship its hub left alone was read again", 4))
        end
        if side == "import" then
            assert(env.storage.async_jobs[id].target_platform.hidden == true, "queued destination exposed")
        end
    end
end
scenario("export")
scenario("export", "crossing")
scenario("export", "held")
scenario("import")
scenario("export", "schedule_capture")
scenario("import", "platform_creation")
print("PASS export identity refusals, route stop in the payload, hidden destination and handled-failure cleanup")

-- A source measurement failure must reach neither export storage nor a successful completion event.
do
    local job = {job_id = "mismatch", platform_index = 3, platform_name = "ship", force_name = "player",
        destination_instance_id = 2, surface = {valid = true}, export_data = {entities = {}}, census = {},
        listed_tick = 100, hub_contents = ""}
    local ship = {hub = {get_inventory = function() return {get_contents = function() return {} end} end}}
    local storage = {async_jobs = {mismatch = job}, async_job_results = {}, surface_export_config = {debug_mode = false}}
    local unlocks, completions, diagnostic = {}, {}, nil
    local function empty() return {} end
    local modules = {
        ["utils/version-compat"] = dofile(root .. "utils/version-compat.lua"),
        ["utils/operation-timing"] = {start = noop, stop = noop, fail = noop, finish = noop,
            scope = function(_, _, fn, ...) return fn(...) end},
        ["export_scanners/entity-scanner"] = {scan_items_on_ground = empty},
        ["export_scanners/fluid-registry"] = {list = empty},
        ["validators/verification"] = {count_all_items = empty, count_fluid_segments = empty},
        ["export_scanners/source-cargo-integrity"] = {verdict = function()
            return {ok = false, mismatches = {{name = "iron", delta = -1}}}
        end},
        ["utils/debug-export"] = {is_enabled = function() return false end,
            write_failure_black_box = function(_, bundle) diagnostic = bundle; return "diagnostic.json" end},
        ["utils/surface-lock"] = {unlock_platform = function(index, _, _, _, id)
            unlocks[#unlocks + 1] = {index, id}
            return true
        end, get_lock_data = noop},
        ["core/job-results"] = {prune = noop},
        ["utils/game-utils"] = {pcall_warn = function(_, fn) fn() end},
        ["modules/clusterio/api"] = {send_json = function(event, payload)
            if event == "surface_export_complete" then completions[#completions + 1] = payload end
        end},
    }
    local env
    env = setmetatable({storage = storage, game = {tick = 100, forces = {player = {platforms = {[3] = ship}}}, print = noop}, log = noop,
        defines = {inventory = {}}, table_size = function(t) assert(next(t) == nil); return 0 end,
        require = function(path)
            local short = path:gsub("^modules/surface_export/", "")
            if short == "core/export-completion" then return assert(loadfile(root .. short .. ".lua", "t", env))() end
            return modules[short] or {}
        end}, {__index = _G})
    local pipeline = assert(loadfile(root .. "core/export-pipeline.lua", "t", env))()
    pipeline.complete(job)
    assert(diagnostic and diagnostic.reason == "source_census_mismatch" and diagnostic.mismatch_count == 1)
    assert(#unlocks == 1 and unlocks[1][1] == 3 and unlocks[1][2] == "mismatch")
    assert(not storage.async_jobs.mismatch and storage.async_job_results.mismatch.failed)
    assert(next(storage.platform_exports or {}) == nil)
    assert(#completions == 1 and completions[1].census_failure and completions[1].failure_black_box == "diagnostic.json")
    print("PASS a census mismatch preserves the source and emits only failure evidence with debug disabled")

    local detail = "LuaEntity.pickup_from_left_lane unreadable"
    modules["export_scanners/source-cargo-integrity"].verdict = function()
        return {ok = false, flagError = detail, mismatches = {}}
    end
    job.census.flag_error = detail
    job.belt_entities = {{valid = true}}
    storage.async_jobs.mismatch = job
    pipeline.complete(job)
    assert(#unlocks == 2 and #completions == 2 and diagnostic.flagError == detail)
    assert(storage.async_job_results.mismatch.error == detail)
    print("PASS a known property failure aborts before any belt capture")

    job.purpose, job.destination_instance_id, job.belt_entities = "resolution", nil, {}
    storage.async_jobs.mismatch, storage.async_job_results.mismatch = job, nil
    pipeline.complete(job)
    assert(not storage.async_jobs.mismatch and storage.async_job_results.mismatch.failed)
    assert(#unlocks == 2 and #completions == 2 and not job.completion_stage)
    print("PASS a deletion snapshot with unknown state cannot publish or unlock resolution protection")
end
