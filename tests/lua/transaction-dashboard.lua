local root = os.getenv("SE_MODULE_ROOT") or "docker/seed-data/external_plugins/surface_export/module/"
local cleared = 0
local history = {list = function() return {} end, count = function() return 0 end, clear = function() cleared = cleared + 1 end}

local function element(spec, parent)
    local tags = {}
    for k, v in pairs(spec.tags or {}) do tags[k] = v end
    local self = {valid = true, name = spec.name, type = spec.type, tags = tags, style = {}, enabled = true}
    self.add = function(child_spec)
        local child = element(child_spec, self)
        if child.name then self[child.name] = child end
        return child
    end
    self.destroy = function()
        self.valid = false
        if parent and self.name and parent[self.name] == self then parent[self.name] = nil end
    end
    return self
end

local printed = {}
local player = {index = 1, admin = true, valid = true, gui = {screen = element({type = "screen"})},
    print = function(message) printed[#printed + 1] = message end}
local game_stub = {players = {player}}

local function load_dashboard()
    local env = setmetatable({game = game_stub}, {__index = _G})
    env.require = function(path)
        assert(path == "modules/surface_export/utils/transaction-history", "unexpected require " .. tostring(path))
        return history
    end
    return assert(loadfile(root .. "interfaces/gui/transaction-dashboard.lua", "t", env))()
end
local function frame() return player.gui.screen["transaction_dashboard_frame"] end
local function click(dashboard, name)
    return pcall(dashboard.on_gui_click, {element = {valid = true, name = name}, player_index = 1})
end

local dashboard = load_dashboard()
dashboard.open(player, 50)
assert(frame() and frame().valid, "the dashboard opens")

local restarted = load_dashboard()
local ok, err = click(restarted, "transaction_dashboard_clear")
assert(ok, "Clear History on a dashboard left open across a restart raised: " .. tostring(err))
assert(cleared == 1 and frame() and frame().tags.limit == 50, "the cleared dashboard reopens with the limit it had before the restart")
print("PASS Clear History on a dashboard left open across a restart clears and keeps the limit, without a Lua error")

assert(click(restarted, "transaction_dashboard_limit_10") and frame().tags.limit == 10, "a limit button reopens the dashboard with that limit")
print("PASS limit buttons work from the frame alone, so nothing depends on state lost at a restart")

local clock, loaded = 0, {["utils/util"] = {encode_json_compat = function() return "{}" end}}
local function create_profiler(stopped)
    local since, total, self = not stopped and clock or nil, 0, {}
    self.read = function() return total + (since and clock - since or 0) end
    self.restart = function() since = since or clock end
    self.stop = function() total, since = self.read(), nil end
    self.add = function(other) total = total + other.read() end
    return self
end
local env = setmetatable({helpers = {create_profiler = create_profiler}, game = {tick = 1}, storage = {}, log = function() end}, {__index = _G})
env.require = function(path)
    local name = path:gsub("^modules/surface_export/", "")
    loaded[name] = loaded[name] or assert(loadfile(root .. name .. ".lua", "t", env))()
    return loaded[name]
end
local timing = env.require("modules/surface_export/utils/operation-timing")
local records = env.require("modules/surface_export/utils/transaction-history")
local job = {job_id = "job", platform_name = "fixture", total_entities = 1, metrics = {}}
timing.begin("job", "destination-lua")
for _, stage in ipairs({"decode", "platform_preparation", "belts", "belts"}) do
    timing.start("job", stage); clock = clock + 5; timing.stop("job", stage)
end
records.record_import(job)
records.record_export(job)
timing.finish("job", "completed")
records.record_import(job)
local reloaded, export, import = table.unpack(records.list())
import, export = import.phase_snapshots, export.phase_snapshots
assert(import.queue_setup[2].read() == 10 and import.belts[2].read() == 10 and import.fluids[2].read() == 0, "an import row lost its time")
assert(export.total[2].read() == 20, "the export total is not the time of the whole job")
assert(reloaded.phase_snapshots == nil, "a job without clocks must say that it has no phase times")
print("PASS the phase table shows the time of each phase, and none after a reload")
