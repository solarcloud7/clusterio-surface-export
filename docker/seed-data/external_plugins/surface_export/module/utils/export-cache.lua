local ExportCache = {}

-- Completed exports that stay in the save.
local KEPT = 10

local function is_newer(a, b)
	local sa, sb = a.cache_seq, b.cache_seq
	if sa and sb then return sa > sb end
	if sa or sb then return sa ~= nil end
	return (a.tick or 0) > (b.tick or 0)
end

function ExportCache.record(export_id, entry)
	storage.platform_exports = storage.platform_exports or {}
	storage.platform_export_seq = (storage.platform_export_seq or 0) + 1
	entry.cache_seq = storage.platform_export_seq
	storage.platform_exports[export_id] = entry
	return entry
end

-- An export that belongs to a transfer in flight is never dropped.
function ExportCache.prune()
	local protected, exports, removed = {}, {}, 0
	for _, lock in pairs(storage.locked_platforms or {}) do
		if lock.transfer_job_id then protected[lock.transfer_job_id] = true end
		if lock.committed_transfer_id then protected[lock.committed_transfer_id] = true end
	end
	for id, data in pairs(storage.platform_exports or {}) do
		exports[#exports + 1] = {id = id, tick = data.tick, cache_seq = data.cache_seq}
	end
	table.sort(exports, is_newer)
	for i = KEPT + 1, #exports do
		if not protected[exports[i].id] then
			storage.platform_exports[exports[i].id] = nil
			removed = removed + 1
		end
	end
	if removed > 0 then log(string.format("[ExportCache] Pruned %d old export(s), keeping newest %d", removed, KEPT)) end
	return removed
end

return ExportCache
