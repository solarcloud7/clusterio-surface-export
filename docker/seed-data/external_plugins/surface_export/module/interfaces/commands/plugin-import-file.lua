local Base = require("modules/surface_export/interfaces/commands/base")

local clusterio_api = require("modules/clusterio/api")

Base.admin_command("plugin-import-file",
  "Request plugin to import a platform from file (usage: /plugin-import-file filename [new_name])",
  function(cmd, ctx)
    local params = Base.parse_params(ctx.param)
    local filename = params[1]
    if not filename then return ctx.print("Usage: /plugin-import-file filename [new_name]") end
    local new_name = params[2]

    ctx.print("Requesting plugin to import from file: " .. filename)
    if new_name then
      ctx.print("New platform name: " .. new_name)
    end

    if clusterio_api then
      clusterio_api.send_json("surface_import_file_request", {
        filename = filename,
        platform_name = new_name,
        force_name = "player",
        requested_by = cmd.player_index
      })
      ctx.print("✓ Request sent to plugin")
      ctx.print(ctx.player and "You will be told here how it ended." or "The server log says how it ended.")
    else
      ctx.print("✗ Clusterio not available")
    end
  end
)
