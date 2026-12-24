local root = "docker/seed-data/external_plugins/surface_export/module/"
local modules = {}
local env = setmetatable({log = function() end}, {__index = _G})
env.require = function(path)
  local name = path:match("^modules/surface_export/(.*)$")
  if not modules[name] then modules[name] = assert(loadfile(root .. name .. ".lua", "t", env))() end
  return modules[name]
end
env.helpers = {json_to_table = env.require("modules/surface_export/core/json").decode}
local codec = env.require("modules/surface_export/utils/section-codec")

-- As written by the removed encoder.
local frames = {
  [[{"version":1,"seq":1,"key":"enabled","value":false}]],
  [[{"version":1,"seq":2,"key":"entities","first":1,"values":[{"lane":1,"name":"belt"},{"lane":2,"name":"belt"}]}]],
  [[{"version":1,"seq":3,"key":"entities","first":3,"values":[{"lane":3,"name":"belt"}]}]],
  [[{"version":1,"seq":4,"key":"label","value":"quote\" line\n"}]],
}
local state, output = codec.new_decoder(#frames), nil
for i, frame in ipairs(frames) do
  assert(not output, "finished before the last frame")
  output = codec.decode_step(state, frame)
end
assert(output.enabled == false and output.label == 'quote" line\n' and #output.entities == 3 and output.entities[3].lane == 3)
assert(not pcall(codec.decode_step, codec.new_decoder(4), frames[2]), "accepted missing prefix")
assert(not pcall(codec.decode_step, codec.new_decoder(1), [[{"version":1,"seq":1,"key":"entities","first":2,"values":[{}]}]]),
  "accepted wrong offset")
print("PASS section decoder: fixed sample, ordering and offsets")
