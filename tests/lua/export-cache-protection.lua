local root = "docker/seed-data/external_plugins/surface_export/module/"
local function fixture()
    local env = setmetatable({storage = {surface_export_config = {max_export_cache_size = 1},
        locked_platforms = {[1] = {transfer_job_id = "pending"}, [2] = {committed_transfer_id = "committed"}},
        platform_exports = {pending = {cache_seq = 1}, committed = {cache_seq = 2},
            old = {cache_seq = 3}, newest = {cache_seq = 4}}}, log = function() end}, {__index = _G})
    local prune = assert(loadfile(root .. "interfaces/remote/clear-old-exports.lua", "t", env))()
    env.require = function() return prune end
    local cache = assert(loadfile(root .. "utils/export-cache.lua", "t", env))()
    return env, prune, cache
end
for _, automatic in ipairs({false, true}) do
    local env, prune, cache = fixture()
    cache.set_concurrency(1)
    if automatic then cache.prune_to_configured_cap() else prune(1) end
    assert(env.storage.platform_exports.pending, "cleanup removed an active transfer export")
    assert(env.storage.platform_exports.committed, "cleanup removed a committed transfer export")
    assert(env.storage.platform_exports.newest)
    env.storage.locked_platforms = {}
    prune(1)
    assert(not env.storage.platform_exports.pending and not env.storage.platform_exports.committed)
end
local env, prune = fixture()
assert(not pcall(prune, -1), "accepted invalid retention limit")
assert(env.storage.platform_exports.old, "invalid limit mutated the cache")
prune(0, nil, {pending = false})
assert(env.storage.platform_exports.pending and env.storage.platform_exports.committed, "caller bypassed protection")
assert(not env.storage.platform_exports.newest)
local current, _, cache = fixture()
assert(not pcall(cache.set_cap, -1), "invalid configured cache cap accepted")
assert(current.storage.surface_export_config.max_export_cache_size == 1, "invalid configuration changed saved cap")
current.storage.surface_export_config.max_export_cache_size = -1
assert(pcall(cache.prune_to_configured_cap), "legacy invalid cap interrupted export completion")
assert(current.storage.surface_export_config.max_export_cache_size == 10, "legacy invalid cap not repaired")
print("PASS automatic/manual pruning preserves transfer-owned exports; limits validate before mutation")
-- A slow export starts early and is recorded last. Exports from old saves have no sequence.
local mixed = {slow = {cache_seq = 3, tick = 10}, quick = {cache_seq = 2, tick = 50}, legacy = {tick = 900}, untimed = {}}
for keep, oldest in pairs({[3] = "untimed", [2] = "legacy", [1] = "quick"}) do
    local exports = {}
    for id, entry in pairs(mixed) do exports[id] = entry end
    assert(prune(keep, exports) == 4 - keep and exports.slow and not exports[oldest], "keeping " .. keep .. " dropped a newer export")
end
for _, case in ipairs({{1, 3, 4}, {10, 3, 10}, {5, 9, 10}}) do
    cache.set_cap(case[1])
    cache.set_concurrency(case[2])
    assert(cache.resolve_keep_count() == case[3], "exports still being made can push each other out")
end
print("PASS pruning drops the oldest record first and always leaves room for the exports in progress")
