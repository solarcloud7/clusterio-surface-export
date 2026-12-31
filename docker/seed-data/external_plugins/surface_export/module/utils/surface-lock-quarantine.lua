local RESTORED_FIELDS = { "kind", "phase", "transfer_job_id", "committed_transfer_id", "committed_tick", "quarantine", "expires_tick" }

return function(SurfaceLock, deps)
    local unlock_platform = deps.unlock_platform
    local has_location = deps.has_location
    local SOURCE_TRANSFER_PHASE_PRE_COMMIT = deps.SOURCE_TRANSFER_PHASE_PRE_COMMIT
    local DEFAULT_TRANSFER_LOCK_TTL_TICKS = deps.DEFAULT_TRANSFER_LOCK_TTL_TICKS
    local EXPIRABLE_LOCK_KINDS = deps.EXPIRABLE_LOCK_KINDS

    function SurfaceLock.transfer_owns_quarantine(lock, job_id)
        return type(lock) == "table" and lock.kind == "quarantine" and type(lock.quarantine) == "table"
            and type(job_id) == "string" and job_id ~= "" and lock.quarantine.owner_job_id == job_id
    end

    function SurfaceLock.claim_quarantine_for_transfer(platform_index, job_id)
        local lock = SurfaceLock.get_lock_data(platform_index)
        if not SurfaceLock.transfer_owns_quarantine(lock, job_id) then return false, "quarantine belongs to another transfer" end
        lock.kind = "transfer"
        lock.transfer_job_id = job_id
        lock.phase = SOURCE_TRANSFER_PHASE_PRE_COMMIT
        lock.released_quarantine = lock.quarantine
        lock.quarantine = nil
        return true, nil
    end

    function SurfaceLock.release_quarantine(platform_index, expected)
        local lock = SurfaceLock.get_lock_data(platform_index)
        if type(lock) ~= "table" or lock.kind ~= "quarantine" or type(lock.quarantine) ~= "table" then
            return false, "Platform is not quarantined"
        end
        if type(expected) ~= "table" or expected.reason ~= lock.quarantine.reason or expected.lineage ~= lock.quarantine.lineage
            or expected.epoch ~= lock.quarantine.epoch then
            return false, "Quarantine identity changed"
        end
        return unlock_platform(platform_index, nil, nil, nil, nil, lock, "quarantine")
    end

    function SurfaceLock.is_resolution_candidate(lock)
        return type(lock) == "table" and not lock.resolution_restore
            and (lock.kind == "quarantine" or (lock.kind == "transfer" and SurfaceLock.source_lock_is_committed(lock)))
    end

    function SurfaceLock.convert_for_resolution(platform_index, request_id)
        local lock = SurfaceLock.get_lock_data(platform_index)
        if not SurfaceLock.is_resolution_candidate(lock) then return false, "Platform is not quarantined or tombstoned" end
        if type(request_id) ~= "string" or request_id == "" then return false, "Resolution request identity is required" end
        local restore = {}
        for _, field in ipairs(RESTORED_FIELDS) do
            restore[field] = lock[field]
            lock[field] = nil
        end
        lock.resolution_restore = restore
        lock.resolution_request_id = request_id
        lock.kind = "transfer"
        lock.phase = SOURCE_TRANSFER_PHASE_PRE_COMMIT
        return true, nil
    end

    function SurfaceLock.restore_resolution_protection(lock)
        local restore = type(lock) == "table" and lock.resolution_restore
        if type(restore) ~= "table" then return false end
        for _, field in ipairs(RESTORED_FIELDS) do lock[field] = restore[field] end
        lock.resolution_restore = nil
        lock.resolution_request_id = nil
        return true
    end

    function SurfaceLock.release_for_resolution(platform_index, token)
        if storage.source_recovery_ready ~= true then return false, "Startup recovery is not ready" end
        local record = type(token) == "string" and token ~= "" and (storage.surface_export_resolutions or {})[token] or nil
        local lock = SurfaceLock.get_lock_data(platform_index)
        if not (record and record.release == true and record.platform_index == platform_index
            and lock and lock.platform_uid == record.platform_uid) then
            return false, "Resolution token does not authorize releasing this platform"
        end
        if not SurfaceLock.is_resolution_candidate(lock) then return false, "Platform is not quarantined or tombstoned" end
        return unlock_platform(platform_index, nil, nil, nil, nil, lock, "resolution")
    end

    function SurfaceLock.transfer_delete_identity_ok(lock, current_surface, expected_job_id)
        local owned_quarantine = SurfaceLock.transfer_owns_quarantine(lock, expected_job_id)
        if not lock or (lock.kind ~= "transfer" and not owned_quarantine) then
            return false, "source is not locked-for-transfer (released by an administrator, or never locked)"
        end
        if type(expected_job_id) ~= "string" or expected_job_id == "" or (lock.transfer_job_id ~= expected_job_id and not owned_quarantine) then
            return false, string.format("lock belongs to a different transfer (job_id '%s' != requested '%s')",
                tostring(lock.transfer_job_id), tostring(expected_job_id))
        end
        if not (current_surface and current_surface.valid and current_surface.index == lock.surface_index) then
            return false, "surface identity mismatch (index reused since lock?)"
        end
        if not has_location(lock) then
            return false, "platform location unavailable"
        end
        local force = game.forces[lock.force_name]
        if not SurfaceLock.matches_platform(lock, force and force.platforms[lock.platform_index]) then
            return false, "platform identity changed or is unavailable"
        end
        return true, nil
    end

    function SurfaceLock.find_lock_key_by_name(platform_name)
        if not storage.locked_platforms then
            return nil
        end
        local found, count = nil, 0
        for idx, lock_data in pairs(storage.locked_platforms) do
            if lock_data.platform_name == platform_name then -- lint-lua:allow sanctioned name→index resolver at the ADMIN tooling boundary (fails loud on ambiguity below) — the owner-approved exception to "identity = surface.index"
                found = idx
                count = count + 1
            end
        end
        if count > 1 then
            return nil, "ambiguous: " .. count .. " locked platforms named '" .. tostring(platform_name) .. "' — unlock by index"
        end
        return found, nil
    end

    function SurfaceLock.scan_transfer_expiries()
        if not storage.locked_platforms then
            return { checked = 0, expired = 0, skipped = 0, failed = 0, committed = 0 }
        end

        local checked, expired, skipped, failed, committed = 0, 0, 0, 0, 0

        for platform_index, lock_data in pairs(storage.locked_platforms) do
            if type(lock_data) == "table" and EXPIRABLE_LOCK_KINDS[lock_data.kind] then
                checked = checked + 1
                if SurfaceLock.source_lock_is_committed(lock_data) then
                    committed = committed + 1
                    skipped = skipped + 1
                elseif lock_data.kind == "transfer" or (storage.async_jobs or {})[lock_data.transfer_job_id] then
                    skipped = skipped + 1
                else
                    local locked_tick = lock_data.locked_tick
                    if not locked_tick then
                        skipped = skipped + 1
                    else
                        local expires_tick = lock_data.expires_tick or (locked_tick + DEFAULT_TRANSFER_LOCK_TTL_TICKS)
                        if game.tick >= expires_tick then
                            log(string.format("[SurfaceLock] Export lock expired: '%s' (index %s, locked_tick=%s, expires_tick=%s)",
                                tostring(lock_data.platform_name), tostring(platform_index), tostring(locked_tick), tostring(expires_tick)))
                            local ok, err = SurfaceLock.unlock_current_lock(platform_index, lock_data)
                            if ok then
                                expired = expired + 1
                            else
                                failed = failed + 1
                                log(string.format("[SurfaceLock] Transfer-lock expiry UNLOCK FAILED for '%s' (index %s): %s",
                                    tostring(lock_data.platform_name), tostring(platform_index), tostring(err)))
                            end
                        end
                    end
                end
            end
        end

        SurfaceLock.prune_committed_source_tombstones(game.tick)
        return { checked = checked, expired = expired, skipped = skipped, failed = failed, committed = committed }
    end
end
