# Backups and recovery

Save games hold world state; controller and instance files hold transfer ownership records.
Always keep saves and controller data aligned. For a player-level explanation, see
[when a server loads an older save](../users/restored-saves.md).

## Recovery modes

Configure **Platform recovery** (`surface_export.platform_source_of_truth`) in
**Surface Export → Settings → Cluster → Queue & recovery** (applied on instance restart):

| Mode | Behavior on restored saves |
|---|---|
| `plugin_history` (default) | Quarantines every restored copy whose travel history is uncertain until an admin resolves it. |
| `save_game` | Auto-adopts a restored copy only if the server recorded as holding the latest copy confirms it no longer has it. Duplicates and unverified copies are still quarantined. |

If `surface_export_lineage_registry.json` is missing while completed transfers or stored
exports exist, the controller treats it as unreadable rather than empty — restore it from
backup. Only replace it with `{"version":1,"entries":[]}` if you intentionally reset every
server together so no duplicate copies can exist.

## Quarantine reasons

On startup, each server reconciles its platforms against the controller's lineage registry.
Uncertain copies are hidden and paused individually while the rest of the server starts
normally:

| Reason | Meaning |
|---|---|
| `duplicate` | Another server currently holds the latest copy of this lineage. |
| `rollback_other` | Recorded holder confirmed it no longer has this platform. |
| `unverified` | Recorded holder is offline or did not answer. |
| `in_transit` / `unresolved_handoff` | An active transfer or resolution owns this platform; resolves automatically when that operation settles. |
| `stale_self` | This server already received a newer generation of this platform. |
| `ahead_of_registry` | Copy's generation is newer than the controller's record. |
| `unregistered` | Copy has been transferred before but is absent from the registry. |
| `legacy_unclassified` | Pre-lineage platform matching one this server transferred away. |
| `duplicate_local` | Two platforms (or a platform and a hold) on this server share one lineage. |
| `no_identity` | Platform has no hub. |
| `reconcile_error` | Startup verification failed. |

## Resolve a quarantined copy

Quarantines appear in **Surface Export → Gateways → Quarantined Platforms** (requiring
`surface_export.recovery.resolve`) and via `clusterioctl surface-export conflicts`.

| Live state | Left **Delete** | Right **Delete** | Centre |
|---|---|---|---|
| `duplicate` | Snapshot + delete quarantined copy | Snapshot + delete other server's copy; release quarantined copy as current | **Keep both** (mints new lineage; items exist twice) |
| `rollback_other`, `unregistered`, `ahead_of_registry` | Snapshot + delete | — | **Keep** (requires all other servers online confirming absence) |
| `stale_self` | Snapshot + delete older copy | — | **Keep both** |
| `legacy_unclassified` | Snapshot + delete | — | **Keep** as new lineage (unless retired by history) |
| `duplicate_local` | Snapshot + delete | — | — |
| `reconcile_error` (live matches record) | Snapshot + delete | — | **Keep** |
| `no_identity`, `unverified`, `in_transit`, `unresolved_handoff` | Waiting (no action until condition clears) | — | — |

- Every delete stores a snapshot in `surface_export_storage.json` first (subject to normal
  export eviction — download if you need to keep it permanently) and evacuates aboard players
  to the default planet.
- Every action re-validates live cluster state and persists progress under an idempotent
  `requestId`, so lost replies are safe to retry with the same `requestId`.
- **Abandon** cancels a stuck resolution only before any copy is deleted or registry mutated.

CLI equivalents:

```text
clusterioctl surface-export conflicts [instanceId]
clusterioctl surface-export resolve-platform <instanceId> <platformIndex> <platformUid> <action> <requestId>
clusterioctl surface-export abandon-resolution <requestId>
```

## Server starts without the controller

If the controller is unreachable at instance startup, unconfirmed platforms stay locked and the
instance retries automatically (10 s backoff up to 5 min) with no restart needed. If startup
recovery is explicitly **blocked** (e.g. corrupt controller file or invalid `planets` config),
fix the cause and restart the instance.

## When the controller cannot read or save a file

Unreadable files are never overwritten; the UI and controller logs name the exact file and
cause. Stop the controller, repair or restore the file from backup, start the controller, and
restart any blocked instances (for full-disk save errors, freeing disk space recovers
automatically within ~30 s):

| Controller database file | Impact while unreadable |
|---|---|
| `surface_export_storage.json` | Stored downloads/snapshots unavailable; quarantine deletes refused. |
| `surface_export_transaction_logs.json` | Detailed history unavailable; starting instances blocked. |
| `surface_export_transaction_audit.jsonl` | Corrupt individual lines are skipped with a warning; totally unreadable file blocks starting instances. |
| `surface_export_pending_transfers.json` | New transfers and quarantine resolutions refused; unfinished transfers pause; starting instances blocked. Do not delete — restore or repair it. |
| `surface_export_transfer_queue.json` | New transfers refused; starting instances blocked. |
| `surface_export_lineage_registry.json` | Transfers and quarantine resolutions refused; starting instances blocked. |
| `surface_export_player_locations.json` | First player server-change notice skipped; servers still start. |

## Completed with a warning

Post-release steps (burner heat beside an unpowered efficiency beacon, furnace crafting
progress, circuit memory) run after the source is deleted. If one fails, the transfer stays
**Completed** and attaches up to 20 warnings in **Transaction Logs** (all warnings are also in
the server log).

## Restore an available snapshot

1. Inspect both source and destination worlds first (restoring creates a new platform without
   touching any existing copy).
2. In **Transaction Logs**, select the operation and click **Restore from snapshot**, or run:
   ```text
   clusterioctl surface-export restore-snapshot <exportId> <targetInstanceId> <requestId> [platformName]
   ```
3. The restored platform arrives paused and reports any differences from the stored snapshot.

## Close an import without a result

If an import or snapshot restore stays stuck on **Finishing** because the destination server
no longer has the job record (blocking that instance's queue), check on the destination server
whether the platform arrived, then click **Close without a result** in **Transaction Logs** or
run:

```text
clusterioctl surface-export close-import <operationId>
```

Requires `surface_export.recovery.resolve`. Only allowed when the destination confirms it is
not running the job and has no result (or the instance was deleted). Transfers cannot be
closed this way.

## Unresolved cleanup

Before intervening on **Cleanup needs attention**, back up both worlds, controller data, and
instance retirement journals. Repair connectivity and restart the affected instance cleanly so
retained handoffs retry automatically. Do not delete journals, clear holds, or use
`/unlock-platform` while ownership is uncertain.

## Backups

Stop instances and controller cleanly before copying persistent stores as a single checkpoint:
saves, controller database directory (`surface_export_*.json*`), mod packs, `surfexp_gateways`,
and Clusterio config/lockfiles. Never use `docker compose down -v` as a backup step (it deletes
volumes). Test restores into separate resources before replacing production data.
