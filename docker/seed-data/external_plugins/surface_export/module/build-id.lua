-- Intentional probe. Only local deployments include a generated build ID.
local ok, id = pcall(require, "modules/surface_export/local-build")
if ok and type(id) == "string" then return id end
return "source"
