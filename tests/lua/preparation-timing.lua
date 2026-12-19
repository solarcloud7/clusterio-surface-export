-- Execute the real queue functions. Fake engine failures must keep their original
-- return/cleanup behavior.
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local function scenario(side, fault)
    local calls, deleted = {}, false
    local function called(name) calls[#calls + 1] = name end
    local timing = setmetatable({scope = function(_, _, fn, ...) return fn(...) end}, {__index = function() return noop end})
    local force = {valid = true, name = "player", platforms = {}, get_surface_hidden = function() return false end,
        set_surface_hidden = function(_, hidden) assert(hidden == true) end}
    local hub = {valid = true, name = "space-platform-hub", position = {x = 0, y = 0},
        get_inventory = function() return {clear = function() called("clear") end} end}
    local entities = {hub}
    local surface = {valid = true, find_entities_filtered = function() called("collect"); return entities end}
    local platform = {valid = true, index = 3, name = "fixture", surface = surface, hub = hub}
    force.platforms[3] = platform
    force.create_space_platform = function(opts)
        called("create"); assert(opts.name == "destination" and opts.starter_pack == "space-platform-starter-pack")
        if fault == "platform_creation" then error("injected creation") end
        return {valid = true, index = 4, name = opts.name, force = force, hub = hub, surface = surface, hidden = false,
            apply_starter_pack = function() called("starter") end}
    end
    local schedule = {records = {}}
    local modules = {
        ["utils/operation-timing"] = timing,
		["core/source-recovery"] = {platform_uid = function() return "fixture:3" end, export_job_id = function(counter, name) return string.format("%03d_%s_test-epoch", counter, name) end},
        ["utils/game-utils"] = {platform_has_hub = function() return true end, cross_surface_linked_belts = function() return 0 end,
            delete_platform = function() called("delete"); deleted = true; return true end},
        ["utils/surface-lock"] = {get_lock_data = function() return nil end,DEFAULT_TRANSFER_LOCK_TTL_TICKS = 36000,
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
    }
    local stub = setmetatable({}, {__index = function() return noop end})
    local env = setmetatable({storage = {source_recovery_ready = true, async_job_id_counter = 0, async_jobs = {}}, log = noop,
        game = {tick = 100, print = noop, forces = {player = force}}, script = {active_mods = {base = "2.1.17"}},
        defines = {inventory = {hub_main = 1}}, require = function(path)
            return modules[path:match("^modules/surface_export/(.*)$")] or stub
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
        end
        if side == "import" then
            assert(env.storage.async_jobs[id].target_platform.hidden == true, "queued destination exposed")
        end
    end
end
scenario("export")
scenario("import")
scenario("export", "schedule_capture")
scenario("import", "platform_creation")
print("PASS export identity refusals, route stop in the payload, hidden destination and handled-failure cleanup")
