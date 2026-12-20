-- Loaded only in a disposable Gallery. Factorio's decimal formatter can merge
-- neighbouring values. Split the significand and send only small integers.
local read = require("modules/surface_export/reference-reader")
local api = require("modules/surface_export/reference-api")

local function exact(n)
    if n >= -2147483648 and n <= 2147483647 and n % 1 == 0 then return n end
    if n ~= n or math.abs(n) == math.huge then return nil end
    local m, e = math.abs(n), 0
    while m >= 1 do m, e = m * 0.5, e + 1 end
    while m < 0.5 do m, e = m * 2, e - 1 end
    local hi = math.floor(m * 2^27)
    return {n < 0 and -hi or hi, m * 2^53 - hi * 2^26, e}
end

return function(indices)
    local results = {}
    for _,index in ipairs(indices) do
        local p
        for _,platform in pairs(game.forces.player.platforms) do
            if platform.index == index then p = platform end
        end
        assert(p and p.valid, "missing platform")
        local file = "gallery-reference-"..index.."-"..game.tick..".jsonl"
        local batch, count, append = {}, 0, false
        local function flush()
            helpers.write_file(file, helpers.table_to_json(batch).."\n", append, 0)
            append, batch = true, {}
        end
        read(p, api, function(path, status, value)
            if type(value) == "number" then
                value = exact(value)
                if value == nil then status, value = "unknown", "non-finite number" end
            end
            count = count + 1
            batch[#batch+1] = {path, status, value}
            if #batch == 2000 then flush() end
        end)
        if #batch > 0 then flush() end
        results[#results+1] = {index=index, surface=p.surface.index, tick=game.tick, rows=count}
    end
    return {samples=results, witnesses={exact(1 - 2^-52), exact(1 - 2^-53), exact(2^53 - 1)}}
end
