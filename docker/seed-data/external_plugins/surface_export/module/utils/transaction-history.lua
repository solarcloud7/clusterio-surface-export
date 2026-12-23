local Timing = require("modules/surface_export/utils/operation-timing")
local TransactionHistory = {}

-- The rows of the phase table, each with the timed stages it adds up. Without stages it is the whole job.
local IMPORT_ROWS = {
	queue_setup = {"decode", "decompression", "decode_payload", "compatibility_checks", "platform_preparation"},
	beacons = {"beacons"}, hub_restore = {"hub"}, belts = {"belts"}, state = {"state"},
	inventories = {"inventories"}, held_items = {"held_items"}, fluids = {"fluids"},
	validation = {"exact_verification"}, activation = {"activation"},
}
local EXPORT_ROWS = {
	completion = {"belt_capture", "ground_items", "verification_census", "finalize_payload", "serialization", "compression", "cache_output"},
	total = false,
}

local function ensure_storage()
	if not storage.transaction_history then
		storage.transaction_history = {
			entries = {},
			max_entries = 100,
			sequence = 0
		}
	end
end

local function phase_rows(job_id, rows)
	local snapshot = {}
	for row, stages in pairs(rows) do
		local time = Timing.elapsed(job_id, stages)
		if not time then return nil end
		snapshot[row] = {"", time}
	end
	return snapshot
end

function TransactionHistory.record_import(job, validation_result)
	ensure_storage()
	
	local hist = storage.transaction_history
	hist.sequence = hist.sequence + 1
	
	local entry = {
		seq = hist.sequence,
		tick = game.tick,
		op_type = job.transfer_id and "transfer" or "import",
		platform_name = job.platform_name,
		entity_count = job.total_entities,
		duration_ticks = game.tick - (job.started_tick or game.tick),
		status = "complete",
		phase_snapshots = phase_rows(job.job_id, IMPORT_ROWS),
		validation = validation_result and {
			success = validation_result.success,
			mismatch_summary = validation_result.mismatchDetails,
			failed_stage = validation_result.failedStage,
			failure_black_box = validation_result.failureBlackBox,
			cleanup_failed = validation_result.cleanup_failed,
			cleanup_error = validation_result.cleanup_error,
		} or nil,
		transfer_id = job.transfer_id,
		source_instance_id = job.source_instance_id,
		tiles_count = job.metrics.tiles_placed or 0,
		fluids_count = job.metrics.fluids_restored or 0
	}
	
	table.insert(hist.entries, 1, entry)
	
	while #hist.entries > hist.max_entries do
		table.remove(hist.entries)
	end
	
	log(string.format("[TransactionHistory] Recorded import seq=%d, platform=%s, entities=%d",
		entry.seq, entry.platform_name, entry.entity_count))
end

function TransactionHistory.record_export(job)
	ensure_storage()
	
	local hist = storage.transaction_history
	hist.sequence = hist.sequence + 1
	
	local duration_ticks = game.tick - (job.started_tick or game.tick)
	
	local entry = {
		seq = hist.sequence,
		tick = game.tick,
		op_type = job.destination_instance_id and "transfer" or "export",
		platform_name = job.platform_name,
		entity_count = job.total_entities,
		duration_ticks = duration_ticks,
		status = "complete",
		phase_snapshots = phase_rows(job.job_id, EXPORT_ROWS),
		destination_instance_id = job.destination_instance_id,
		export_id = job.export_id or ("export_" .. hist.sequence)
	}
	
	table.insert(hist.entries, 1, entry)
	
	while #hist.entries > hist.max_entries do
		table.remove(hist.entries)
	end
	
	log(string.format("[TransactionHistory] Recorded export seq=%d, platform=%s, entities=%d",
		entry.seq, entry.platform_name, entry.entity_count))
end

function TransactionHistory.list(limit)
	ensure_storage()
	limit = limit or 25
	
	local result = {}
	for i = 1, math.min(limit, #storage.transaction_history.entries) do
		table.insert(result, storage.transaction_history.entries[i])
	end
	return result
end

function TransactionHistory.clear()
	ensure_storage()
	storage.transaction_history.entries = {}
	storage.transaction_history.sequence = 0
	log("[TransactionHistory] History cleared")
end

function TransactionHistory.count()
	ensure_storage()
	return #storage.transaction_history.entries
end

return TransactionHistory
