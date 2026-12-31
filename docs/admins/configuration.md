# Configuration

[index.ts](../../docker/seed-data/external_plugins/surface_export/index.ts) registers
the plugin's controller and instance fields. The tables below use the
`surface_export.` prefix. They describe registered defaults, not the values
currently applied to an existing cluster.

## Controller settings

The [Settings tab](../../docker/seed-data/external_plugins/surface_export/web/SettingsTab.tsx)
reads and writes Clusterio controller configuration. Reading requires
`core.controller.get_config`; saving requires `core.controller.update_config`.
Choose **Cluster** or a server in **Applies to**. Drafts stay with the target ID
while you switch. **Review changes** includes every edited target. Each saves
separately. The tab checks the stored values again, so a lost reply can be
confirmed without repeating the write. Discarding a draft does not undo a save.

**Running** shows the current game's report. A saved change can still need a
restart. An unavailable, older or disconnected game can show **Unknown**.
The tab does not restart servers. Use **View measured timings** to check
batch evidence from a job after enabling individual timings.

| Field | Default | Behavior |
|---|---|---|
| `max_storage_size` | 20 | Stored Payload Downloads: retained platform payload files. The oldest file is removed when the limit is reached on a subsequent store. Transfer history is separate. |
| `transaction_log_detail_entries` | 100 | Saved Detailed Transfer Logs: retained timings and audit evidence, with failures prioritized. The UI accepts 10–5,000. Other operations retain summaries. |
| `transfer_validation_timeout_seconds` | 30 | Delay before verifying job status after payload acceptance. Clamped to 5–120 seconds; takes effect on the next transfer. Queued or progressing work stays nonterminal. Missing status retains ownership for recovery. |
| `platform_source_of_truth` | `plugin_history` | `plugin_history` quarantines every restored copy whose travel history is uncertain until an administrator decides. `save_game` additionally accepts a restored copy when the server recorded as holding the platform confirms it no longer has it; duplicates and unverifiable copies are quarantined in both modes. Applied at instance restart. See [recovery](recovery.md). |
| `max_inflight_transfers_per_instance` | 1 | Incoming and outgoing transfers share a limit of 1 or 2 per server. The next queue check uses the limit and active transfers finish. Unresolved recovery blocks admission. The first upgrade from before 0.13.0-beta.6 resets this to 1 once. Check any external configuration that reapplies 2. |
| `passenger_carry_armor` | `true` | Transfer player armor: passengers take their worn armor through a gateway. Set it in the plugin's Settings tab under **Gateway passengers**; it is sent with the gateway configuration and applies to the next transfer. See [passenger transfer](passenger-transfer.md). |
| `passenger_carry_inventory` | `false` | Transfer player inventory: passengers take their main inventory, weapons, ammunition and logistic trash. Set it in the plugin's Settings tab under **Gateway passengers**; it is sent with the gateway configuration and applies to the next transfer. |

The Settings tab shows configured and applied recovery modes and restart
requirements. Both modes retain active-transfer protections and existing outcomes.

## Instance settings

[InstancePlugin.sendConfigurationToLua](../../docker/seed-data/external_plugins/surface_export/instance.ts)
sends these settings, except `planets`, at instance startup. [configure.lua](../../docker/seed-data/external_plugins/surface_export/module/interfaces/remote/configure.lua)
applies them to the game. The scheduler holds batch size and progress locally. The planet setting is applied as described in
[planets on each instance](#planets-on-each-instance). Changing the configuration
requires restarting the instance before its Lua behavior changes.

In **Settings**, select a server under **Applies to**. The tab checks numeric limits before you save. Edit `planets` on the linked instance configuration page. The running list shows the home planet first, then other available planets in alphabetical order.

| Field | Default | Behavior |
|---|---|---|
| `planets` | Empty | Comma-separated installed planet names this instance has. The first is the default planet: new players, displaced passengers and imports with no requested destination arrive there, so it must have a safe arrival position near 0,0. Every other planet is unavailable. Empty makes every planet available with Nauvis the default; normal research still controls discovery. |
| `batch_size` | 50 | Entities processed per batch; not a time limit on a callback. |
| `belt_batch_size` | 500 | Target stacks or belt lines per restoration batch. A lane group remains indivisible and can exceed the target. |
| `belt_capture_budget` | 100 | Belts whose cargo a transfer reads and clears per callback on the source; the items that drifted onto cleared belts meanwhile are swept in one more callback. Clones and file exports still capture every belt in one callback. |
| `show_progress` | `true` | In-game batch progress notifications. |
| `belt_trace` | `false` | Additional belt positions after successful restoration; failures retain evidence independently. |
| `profile_batches` | `false` | Up to 2,000 individual batch timing records per job. Phase totals remain available when off. |
| `debug_mode` | `false` | Diagnostic JSON output and development instruments. These include a tool for administrators that can copy items. Normal transfer logs and validation do not depend on this flag. |
| `debug_destination_snapshot` | `false` | Additional full destination scan after successful validation; also requires debug mode. |

Leave `debug_mode`, `debug_destination_snapshot`, `belt_trace`, and `profile_batches` off
unless investigating a problem. Up to 0.13.0-beta.3 the default for debug mode was `true`,
and an instance created then keeps it. Set it to `false` there.

Test commands, cloning, and lifecycle fixtures require `debug_mode` to be explicitly
`true` at invocation.

### Planets on each instance

Set `planets` in that instance's Clusterio configuration, then restart it. For
example, `fulgora` makes a Fulgora instance and `gleba,aquilo` an instance with
both, whose default planet is Gleba. Every planet that is not listed is unavailable,
including a planet from a mod added later. A planet the mod itself hides, such as
the Maraxsis trench, is left as it is; other servers see it on this server only when
it is the default planet. Names must match installed planets; invalid
configuration prevents startup recovery from releasing platforms.

The older `default_planet` and `disabled_planets` settings are removed, and values
stored for them are ignored. While `planets` is empty the instance has every planet,
with Nauvis first, whatever the old settings said; set `planets` to restrict it.

The checked planet-policy exchange runs before the startup recovery gate opens;
it is separate from `configure.lua`. These are runtime restrictions, so instances
can share the same mod pack and startup settings. They do not filter the pre-game
map generator or remove planet prototypes, surfaces, factories or schedule stops.

Disabled planets are hidden from the surface list and locked against new journeys.
Prototypes, surfaces, factories and schedule stops are left as they are. A platform
whose next stop is an unavailable planet goes there through the Gateway when exactly
one other server has that planet, that server is online and the force has researched
the planet on this server. A server has the planets its game applied at its last
start, as it reported them to the controller. After a controller restart a server
has none until it reconnects and reports them again; the web map shows it as not
reported. If the other server has not researched the planet, the platform
transfers and then waits at that server's Gateway with an alert saying so. Otherwise
the platform waits on this server with a map alert giving the reason; see
[travel through an in-game gateway](../users/transfers.md#travel-through-an-in-game-gateway).
An edited planet setting changes nothing, here or on other servers, until the
instance restarts and its game applies it. A platform already on its way to a server
that restarts without the planet it is heading for is held at that server's Gateway
with an alert naming the planet until someone edits its schedule and unpauses it.

Players on an unavailable planetary surface are moved near 0,0 on the default
planet. Occupants of valid platforms remain aboard. New players use the default
even if Nauvis is enabled; existing residents of enabled planets are not moved.
Relocation that Factorio temporarily refuses is retried once per second of
simulation time. Changing the default does not make its terrain or technology a
playable starting scenario. `tools/surface-export/prepare-world.mjs` clears the
hostile entities around 0,0 on the default planet and checks the arrival position
(see [prepare a server that starts on another planet](deployment.md#prepare-a-server-that-starts-on-another-planet)); technology
and starter inventories remain the administrator's to prepare.

The in-game **Instance** panel shows the applied instance name and unavailable
planets. A configuration edit does not change that panel until restart applies it.

## Announce arrivals in Discord

[Chat Relay](https://github.com/PHIDIAS0303/chat_relay) is a separate Clusterio
plugin that connects the servers to Discord. From version 2.2.0 it can post
"[Gleba] Odyssey arrived from Nauvis" when a transfer has finished and the ship is
live on its new server.

1. Install Chat Relay and give it a bot and a channel, as its own guide describes.
2. Open the **Chat Relay** page and find **Platform Transfer Complete** among its
   notifications. It is listed only while Surface Export is enabled on the controller.
3. Turn it on and save. This needs `core.controller.update_config`. In 2.2.x the
   notice starts off. Later versions start with it on.

The notice goes to the chat channel that Chat Relay uses for the destination server.
If that server has only a maintenance channel, nothing is posted and no log says so.
Choose the maintenance channel for this notice on the **Chat Relay** page instead.

The notice names the ship as it is called there, for example `Odyssey #1` when that
server already had an Odyssey. A slash in a name is shown as a similar character,
because Chat Relay refuses text that looks like a path. The new server's name in front
comes from Chat Relay's own message template. If you removed it there, the notice does
not say where the ship arrived.

Exports, imports and failed transfers are not announced. The
[transaction log](../users/transaction-logs.md) shows those. When many ships arrive
within a few seconds, Chat Relay leaves some of the notices out.

A failed notice never stops a transfer. The controller log then names the ship and
the reason, or Chat Relay logs that it cannot use the notifications.

## Optional Asset Library icons

If `@solarcloud7/clusterio-asset-library` (`^0.10.1`) and an Asset Library provider plugin are installed
on the controller, Surface Export automatically serves pack-scoped `space-location` PNG icons
to the Gateways map, instance settings and Transfer dialog. Only the selected PNG bytes and
dimensions cross the wire (`GetLocationIconRequest`); catalog paths, ZIPs and full sheets stay
on the controller. When the optional library or icon is unavailable, the UI falls back cleanly
to Clusterio's standard `FactorioIcon` and text labels in the same fixed box size.

## Mod map setting

`surfexp-platform-boarding` is a runtime-global boolean in the companion mod,
defaulting to `true`. It permits boarding another enabled platform at the same
space location on the same instance. It does not connect players to another server.
Changes apply without an instance restart. Both the updated plugin and companion
mod are needed for this control.
