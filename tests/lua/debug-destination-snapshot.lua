local root = "docker/seed-data/external_plugins/surface_export/module/"
local writes = {}
local config = {}
local env = setmetatable({ storage = { surface_export_config = config }, game = {tick=100}, log=function()end,
  require=function() return {
    encode_json_compat=function() return "{}" end,
    write_file_compat=function(name) writes[#writes+1]=name; return true end,
  } end,
}, {__index=_G})
local debug_export = assert(loadfile(root.."utils/debug-export.lua","t",env))()
assert(not debug_export.destination_snapshot_enabled())
config.debug_mode = true
assert(not debug_export.export_destination_platform({},"test"))
assert(#writes==0,"general debug must not write full destination snapshots")
config.debug_destination_snapshot = true
assert(debug_export.export_destination_platform({},"test"))
assert(writes[1]:find("debug_destination_platform_",1,true))
config.debug_mode = false
assert(not debug_export.destination_snapshot_enabled(),"full snapshots require debug mode too")
print("PASS full destination snapshots need both debug_mode and the dedicated snapshot switch")
