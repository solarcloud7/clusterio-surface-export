local original_require=require
function require(name)
  if name:match("^modules/surface_export/") then return {} end
  return original_require(name)
end
local validation=dofile("docker/seed-data/external_plugins/surface_export/module/validators/transfer-validation.lua")
require=original_require

local function count(t) local n=0 for _ in pairs(t or {}) do n=n+1 end return n end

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
