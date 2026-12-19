local function count(t) local n=0 for _ in pairs(t or {}) do n=n+1 end return n end
local root = "docker/seed-data/external_plugins/surface_export/module/"
local function noop() end
local modules = {["utils/operation-timing"] = {start = noop, stop = noop, fail = noop}}
local env = setmetatable({table_size = count, log = noop, require = function(name)
    return modules[name:gsub("^modules/surface_export/", "")] or {}
end}, {__index = _G})
local function load_module(name)
    modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))()
    return modules[name]
end
load_module("utils/game-utils")
load_module("utils/table-utils")
load_module("utils/util")
load_module("validators/loss-analysis")
local temps = {[1] = 165}
local surface = {valid = true, find_entities_filtered = function() return {} end}
modules["validators/cargo-counter"] = {
    count_ground_items = function(s) return s.items end,
    count_fluids = function(s, segment_temps)
        assert(segment_temps == temps, "the fluid census lost the injection temperatures")
        return s.fluids
    end,
}
local validation = load_module("validators/transfer-validation")
local census = load_module("export_scanners/source-cargo-integrity")
local expected = {item_counts = {iron = 10000}, fluid_counts = {["steam@165C"] = 30, ["steam@500C"] = 70}}
local function compare(items, fluids, stage)
    surface.items, surface.fluids = {iron = items}, fluids
    local cargo = census.new({})
    cargo.physical_items, cargo.serialized_items = expected.item_counts, surface.items
    cargo.physical_fluids, cargo.serialized_fluids = expected.fluid_counts, surface.fluids
    assert(census.verdict(cargo).ok == (stage == nil), "source accepted a mismatch or rejected matching cargo")
    local ok, result = validation.validate_import(surface, expected, {strict = true, segment_temps = temps})
    assert(ok == (stage == nil) and result.failedStage == stage, result.mismatchDetails or "unexpected transfer verdict")
end
compare(10000, {["steam@300C"] = 100})
for _, sign in ipairs({-1, 1}) do
    compare(10000, {steam = 100 + sign * 0.0000009})
    compare(10000, {steam = 100 + sign * 0.0000011}, "fluids")
    compare(10000 + sign, {steam = 100}, "items")
end
compare(10000, {steam = 99, water = 1}, "fluids")
print("PASS source and destination require exact items and aggregate fluid volume by name within 1e-6")

storage={}
game={tick=0}
for index=1,100 do
  game.tick=index
  assert(validation.store_validation_result("transfer-"..index, {success=true, index=index}))
end
assert(count(storage.validation_results)==100)
assert(validation.get_validation_result("transfer-1").index==1, "the hundredth store keeps every result")
game.tick=101
assert(validation.store_validation_result("transfer-101", {success=false, index=101}))
assert(count(storage.validation_results)==100, "at most 100 results are stored")
assert(validation.get_validation_result("transfer-1")==nil, "the 101st store evicts the oldest result")
assert(validation.get_validation_result("transfer-2").index==2)
assert(validation.get_validation_result("transfer-101").index==101, "the newest result is retrievable")
print("PASS: the 101st stored result evicts the oldest and keeps the newest")
