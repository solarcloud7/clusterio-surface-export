# Configuration

Controller and instance settings are registered under the `surface_export.` prefix in
[index.ts](../../docker/seed-data/external_plugins/surface_export/index.ts). Edit them in
**Surface Export → Settings** (`core.controller.get_config` / `core.controller.update_config`).
Instance settings take effect after restarting that instance.

## Controller settings

| Field | Default | Behavior |
|---|---|---|
| `max_storage_size` | `20` | Maximum stored platform snapshots retained for download/restore (oldest evicted first). Separate from transaction log history. |
| `transaction_log_detail_entries` | `100` | Retained detailed transfer logs with timings and audit rows (UI range `10`–`5000`; failures prioritized). Summaries are retained separately. |
| `transfer_validation_timeout_seconds` | `30` | Delay before polling destination job status after payload acceptance (clamped `5`–`120` s). |
| `platform_source_of_truth` | `plugin_history` | `plugin_history` quarantines every uncertain restored copy for admin review. `save_game` also auto-adopts a restored copy if the recorded holder confirms it no longer has it (duplicates and unverified copies stay quarantined). Applied at instance restart. |
| `max_inflight_transfers_per_instance` | `1` | Shared incoming + outgoing transfer concurrency limit (`1` or `2`) per instance. |
| `passenger_carry_armor` | `true` | Carry worn armor (with equipment grid) when a passenger transfers through a gateway. See [passenger transfer](passenger-transfer.md). |
| `passenger_carry_inventory` | `false` | Carry main inventory, weapons, ammo, and logistic trash on passenger transfer. |

## Instance settings

| Field | Default | Behavior |
|---|---|---|
| `planets` | `""` | Comma-separated planet names hosted on this instance. First planet is the default (arrival/spawn/evacuation target); all unlisted planets are unavailable. Empty enables all installed planets with Nauvis as default. |
| `batch_size` | `50` | Entities processed per Lua tick callback. |
| `belt_batch_size` | `500` | Target stacks/belt lines per restoration callback (connected lane groups are indivisible). |
| `belt_capture_budget` | `100` | Belts read and cleared per callback during source transfer capture. |
| `show_progress` | `true` | In-game progress notifications during export/import. |
| `belt_trace` | `false` | Extra per-stack belt position tracing after successful restores (failures always log trace automatically). |
| `profile_batches` | `false` | Record up to 2,000 per-batch timing entries per job (phase totals are always recorded). |
| `debug_mode` | `false` | Enables diagnostic JSON output and admin test/clone commands. Keep `false` in production. |
| `debug_destination_snapshot` | `false` | Extra post-validation destination scan (requires `debug_mode`). |

### Per-instance planets

Set `surface_export.planets` (e.g. `fulgora` or `gleba,aquilo`) in instance configuration and
restart. Names must match installed planets; invalid names block startup recovery until fixed.

- Unlisted planets are hidden from the Surfaces list and locked against local journeys (already
  hidden mod planets such as Maraxsis trench are left untouched).
- Players on an unavailable planetary surface are relocated near `(0, 0)` on the default
  planet; players aboard valid platforms stay aboard.
- Platforms whose next stop is an unavailable planet route through the Gateway automatically
  when exactly one linked online server hosts that planet and the force has researched it. If
  a server restarts without a planet an incoming ship was heading for, the ship waits at the
  Gateway with a map alert.
- Use `tools/surface-export/prepare-world.mjs` to clear hazards around `(0, 0)` on non-Nauvis
  starting planets; see [deployment](deployment.md#prepare-a-non-nauvis-starting-planet).

## Discord arrival notices (Chat Relay)

With [Chat Relay](https://github.com/PHIDIAS0303/chat_relay) (`>=2.2.0`) installed on the
controller, completed platform transfers can post `[Server] Odyssey arrived from Nauvis` to
the destination server's chat channel:

1. Open the **Chat Relay** page in Clusterio and enable **Platform Transfer Complete** under
   notifications.
2. Save (`core.controller.update_config`).

Only completed transfers are announced (not exports, imports, or failures). Notice failures
never block transfers and are logged on the controller.

## Optional Asset Library icons

When `@solarcloud7/clusterio-asset-library` (`^0.10.1`) and an Asset Library provider plugin
are installed on the controller, Surface Export automatically serves pack-scoped
`space-location` PNG icons to the Gateways map, Settings, and Transfer dialog (only the
selected PNG bytes and dimensions cross the wire via `GetLocationIconRequest`). When
unavailable, the UI falls back cleanly to standard Clusterio icons and text labels.

## Companion mod setting

`surfexp-platform-boarding` (runtime-global boolean, default `true`) toggles same-location
platform boarding on an instance without requiring a restart.
