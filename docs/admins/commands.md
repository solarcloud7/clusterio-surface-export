# Commands and permissions

## In-game commands

Admin-only (except `/teleport`, which is available to admins and members of the `Teleport`
permission group). Development/test commands also require `surface_export.debug_mode = true`.
See [module/interfaces/commands/](../../docker/seed-data/external_plugins/surface_export/module/interfaces/commands/)
for exact argument handlers.

| Command | Purpose |
|---|---|
| `/list-platforms` | List platforms and their current local indexes |
| `/list-surfaces` | List surfaces on this instance |
| `/transfer-platform <platform_index> <destination_instance_id>` | Request a platform transfer |
| `/gateway-gui <platform_index>` | Open the gateway destination dialog for a parked platform |
| `/gateway-transfer <platform_index> <destination_instance_id>` | Request a gateway transfer |
| `/export-platform <platform_index>` | Queue a standalone export (keeps source) |
| `/export-platform-file <platform_index>` | Export to script-output file |
| `/transaction-dashboard [limit]` | Open the in-game transaction history view |
| `/lock-status` | Show currently locked platforms |
| `/teleport` | Open the player-only server teleport window |

Do not use `/unlock-platform` to bypass an unresolved transfer or quarantine — committed locks
refuse generic unlock. Use [recovery](recovery.md) instead.

## Clusterio CLI (`clusterioctl`)

With `@solarcloud7/plugin-surface-export` registered in your control client:

```text
clusterioctl surface-export --help
clusterioctl surface-export list
clusterioctl surface-export list-transfers
clusterioctl surface-export start-transfer <sourceInstanceId> <sourcePlatformIndex> <targetInstanceId> [forceName]
clusterioctl surface-export transfer <exportId> <instanceId>
clusterioctl surface-export import <file> <targetInstanceId> [forceName] [platformName]
clusterioctl surface-export restore-snapshot <exportId> <targetInstanceId> <requestId> [platformName]
clusterioctl surface-export close-import <operationId>
clusterioctl surface-export gateways
clusterioctl surface-export set-gateway-links link|unlink <instanceA> <instanceB>
clusterioctl surface-export conflicts [instanceId]
clusterioctl surface-export resolve-platform <instanceId> <platformIndex> <platformUid> <action> <requestId>
clusterioctl surface-export abandon-resolution <requestId>
```

Notes:
- `start-transfer` only accepts force `player` and refuses flying or unnamed platforms before locking.
- `transfer` sends an already-stored export only if its source platform is still locked for that exact export; use `restore-snapshot` to recreate a platform from a stored copy.
- `set-gateway-links` updates bidirectional gateway links immediately and pushes them to both servers without a restart (`surface_export.exports.transfer`).
- `close-import` closes a stuck import whose server no longer holds its job record (`close-upload` and `upload-import` remain as aliases).
- `resolve-platform` accepts `keep_this`, `keep_other`, `adopt`, `stale_copy`, `new_platform`, or `release` as offered by `conflicts`.

## Audit logging

Every Clusterio user action (web UI or `clusterioctl`) — transfer, import, restore, blueprint
build, download, gateway link edit, quarantine resolution/abandon, and `close-import` — writes
one `audit` log line on the controller naming the user, platform, instances, operation/export
ID, outcome, and failure reason (truncated at 300 chars). In-game player transfers do not have
a Clusterio user and are recorded in Transaction Logs instead.

## Permissions

| Permission | Grants |
|---|---|
| `surface_export.ui.view` | Web UI, platform tree, gateway links, optional location icons, and quarantined list (live settings also require `core.instance.get_config` / `core.controller.get_config`). |
| `surface_export.exports.list` | List and download stored exports. |
| `surface_export.exports.transfer` | Start transfers, exports, imports, blueprint builds, snapshot restores, and gateway link edits. |
| `surface_export.logs.view` | View transaction summaries and detailed logs. |
| `surface_export.recovery.resolve` | Resolve or abandon quarantined platform copies and run `close-import`. |
| `core.controller.get_config` / `core.controller.update_config` | Read / save controller settings. |
