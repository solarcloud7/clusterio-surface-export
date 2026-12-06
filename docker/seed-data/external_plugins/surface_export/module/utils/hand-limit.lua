local HandLimit = {}

local function distance_squared(a, b)
	local dx, dy = a.x - b.x, a.y - b.y
	return dx * dx + dy * dy
end

local function over_drop(entity)
	local hand = entity.held_stack_position
	return distance_squared(hand, entity.drop_position) < distance_squared(hand, entity.pickup_position)
end

local function pending_for(entity)
	local pending = storage.pending_hand_limits
	local record = pending and pending[entity.unit_number]
	if record and entity.inserter_stack_size_override == record.limit then return record end
	return nil
end

function HandLimit.held_over_drop(entity)
	if pending_for(entity) then return true end
	local ok, result = pcall(over_drop, entity)
	return ok and result == true
end

function HandLimit.exported_override(entity)
	local record = pending_for(entity)
	if record then return record.original end
	return entity.inserter_stack_size_override
end

function HandLimit.apply(entity)
	if entity.type ~= "inserter" or not entity.unit_number then return false end
	local held = entity.held_stack
	if not (held and held.valid_for_read) then return false end
	if pending_for(entity) then return false end
	local count = held.count
	if count >= entity.inserter_target_pickup_count then return false end
	local original = entity.inserter_stack_size_override
	entity.inserter_stack_size_override = count
	if entity.inserter_stack_size_override ~= count then
		entity.inserter_stack_size_override = original
		log(string.format("[Import] hand limit of %d not accepted by '%s'; its hand can fill before it delivers",
			count, tostring(entity.name)))
		return false
	end
	storage.pending_hand_limits = storage.pending_hand_limits or {}
	storage.pending_hand_limits[entity.unit_number] = { entity = entity, original = original, limit = count }
	return true
end

local function finished(record)
	local entity = record.entity
	if not (entity and entity.valid) or entity.inserter_stack_size_override ~= record.limit then return true end
	local hand = entity.held_stack_position
	local waiting = over_drop(entity) and record.x == hand.x and record.y == hand.y
	if not entity.held_stack.valid_for_read or waiting then
		entity.inserter_stack_size_override = record.original
		return true
	end
	record.x, record.y = hand.x, hand.y
	return false
end

function HandLimit.service()
	local pending = storage.pending_hand_limits
	if not pending then return end
	for unit_number, record in pairs(pending) do
		local ok, done = pcall(finished, record)
		if not ok then
			log(string.format("[Import] hand limit of %s on inserter %s dropped after an error, so it may keep that stack size override: %s",
				tostring(record.limit), tostring(unit_number), tostring(done)))
		end
		if not ok or done then pending[unit_number] = nil end
	end
	if next(pending) == nil then storage.pending_hand_limits = nil end
end

function HandLimit.pending_count()
	local count = 0
	for _ in pairs(storage.pending_hand_limits or {}) do count = count + 1 end
	return count
end

return HandLimit
