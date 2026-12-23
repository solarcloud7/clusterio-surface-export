local SignalStability = {}

function SignalStability.signal_key(signal)
	return (signal.type or "item") .. "|" .. tostring(signal.name) .. "|" .. (signal.quality or "normal")
end

function SignalStability.snapshot(signals_last_tick)
	local snap = {}
	for _, s in pairs(signals_last_tick or {}) do
		if s.signal and s.signal.name then
			snap[SignalStability.signal_key(s.signal)] = s.count
		end
	end
	return snap
end

function SignalStability.registers_equal(a, b)
	for k, v in pairs(a) do
		if b[k] ~= v then return false end
	end
	for k in pairs(b) do
		if a[k] == nil then return false end
	end
	return true
end

return SignalStability
