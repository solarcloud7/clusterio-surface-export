local Base = require("modules/surface_export/interfaces/commands/base")
local AsyncProcessor = require("modules/surface_export/core/async-processor")
local SurfaceLock = require("modules/surface_export/utils/surface-lock")

Base.admin_command("resume-platform",
  "Resume a platform after failed validation (usage: /resume-platform <platform_name_or_index>)",
  function(cmd, ctx)
    local param = ctx.param
    if not param or param == "" then
      ctx.print("Usage: /resume-platform <platform_name_or_index>")
      ctx.print("Example: /resume-platform test")
      ctx.print("Example: /resume-platform 1")
      ctx.print("Tip: Use /list-platforms to see available platforms")
      return
    end

    local target_platform = Base.find_platform(ctx.force, param)

    if not target_platform then
      ctx.print(string.format("Platform '%s' not found", param))
      ctx.print("Use /list-platforms to see available platforms")
      return
    end

    local lock_data = SurfaceLock.get_lock_data(target_platform.index)
    if lock_data then
      ctx.print(string.format("Platform '%s' is locked and cannot be resumed. /unlock-platform puts back everything the lock stopped, unless its transfer is already committed", target_platform.name))
      return
    end
    local hold_active, hold_transfer_id = SurfaceLock.destination_hold_owns_surface(target_platform.surface, target_platform)
    if hold_active then
      ctx.print(string.format("Platform '%s' is owned by destination hold %s and cannot be resumed", target_platform.name, tostring(hold_transfer_id)))
      return
    end
    target_platform.paused = false
    ctx.print(string.format("✓ Platform '%s' space travel RESUMED", target_platform.name))

    local surface = target_platform.surface
    if surface and surface.valid then
      local activated = AsyncProcessor.activate_platform(surface)
      ctx.print(string.format("✓ Activated %d entities on platform", activated))
    end

    ctx.print(string.format("[Platform] %s resumed and entities activated", target_platform.name))
  end
)
