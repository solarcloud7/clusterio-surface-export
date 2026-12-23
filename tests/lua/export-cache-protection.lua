local root = "docker/seed-data/external_plugins/surface_export/module/"
local function cache_with(storage)
    local env = setmetatable({storage = storage, log = function() end}, {__index = _G})
    return assert(loadfile(root .. "utils/export-cache.lua", "t", env))()
end
local exports = {pending = {cache_seq = 1}, committed = {cache_seq = 2}, legacy = {tick = 900}, untimed = {}}
local storage = {surface_export_config = {max_export_cache_size = 1}, platform_export_seq = 2, platform_exports = exports,
    locked_platforms = {[1] = {transfer_job_id = "pending"}, [2] = {committed_transfer_id = "committed"}}}
local cache = cache_with(storage)
assert(cache.prune() == 0, "dropped an export although fewer than ten are kept, or obeyed the removed setting")
-- A slow export starts early and is recorded last. Exports from old saves have no sequence.
for i = 1, 7 do cache.record("new" .. i, {tick = 10 - i}) end
assert(cache.prune() == 1 and not exports.untimed and exports.legacy, "did not drop the oldest export first")
cache.record("new8", {tick = 0})
assert(cache.prune() == 1 and not exports.legacy, "did not drop an export of an old save before a newer one")
for i = 9, 12 do cache.record("new" .. i, {tick = 0}) end
assert(cache.prune() == 2 and not exports.new1 and not exports.new2, "did not drop the oldest records")
assert(exports.pending and exports.committed, "dropped an export that a transfer still needs")
storage.locked_platforms = {}
assert(cache.prune() == 2 and not exports.pending and not exports.committed and exports.new12)
assert(table.concat({cache_with({}).prune()}) == "0", "a save without exports failed")
print("PASS ten exports stay in the save, the oldest goes first, and a transfer in flight keeps its own")
