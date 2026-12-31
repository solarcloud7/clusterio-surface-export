# Changelog

Versions follow the npm package. Each entry lists what an administrator or player
sees; internal refactors are omitted. Pull request numbers refer to
[clusterio-surface-export](https://github.com/solarcloud7/clusterio-surface-export).

## Unreleased

- Planet, platform, and space icons in the web UI can now load real Factorio artwork when
  `@solarcloud7/clusterio-asset-library` (`^0.10.1`) is installed on the controller, falling back cleanly when it is not.
- Controller restarts during an active transfer now recover persisted transfer state and clean up locks instead of
  stranding surfaces.
- Canary builds no longer reset `surface_export.max_inflight_transfers_per_instance` back to `1` on controller restart.
- A very full machine no longer stops a transfer. This was a furnace whose input was full while it crafted, or a
  recycler that held more than one stack of a product. Both now arrive with everything.
- The page, the messages and the guides now say "import" where they said "upload". The commands are called
  `close-import` and `import`. The old names `close-upload` and `upload-import` still work.
- Creatures no longer travel with a ship: biters, spawners, worms, pentapods and demolishers. They are deleted with the
  original after a successful transfer. The server log says how many there were. Fish and combat robots still travel.
- Items on the floor, vehicles, robots and the arms of inserters arrive exactly where they were. They could be off by
  1/256 or 2/256 of a tile, because positions were saved with two decimals.
- A furnace or recycler that was in the middle of a craft keeps the quality it had already rolled for its products. Before,
  the copy rolled again.
- The progress and the productivity bonus of a furnace or recycler arrive to the last digit. About one in six fractions
  was changed there.
- A transfer stops when a machine or an item is not put exactly where the original stood. Before, an item on the floor
  could land up to 8 tiles away without a message when its place was taken. It now goes to its exact place. The game
  sets a train on its rail, so a wagon may be up to a quarter of a tile off.
- A ship with an electric energy interface whose output, use or storage was changed is no longer refused. The copy gets
  the same values.
- An export file from an older version that holds creatures can still be imported. They are left out, and the server log
  says how many there were.

## 0.13.0-beta.8

- The Gateway stays unlocked when a command or a mod resets the technology effects or the whole force, and for a new
  force. Since 0.13.0-beta.6 it stayed locked until the next server start.
- Update all servers together, as always. The export format is the same as in 0.13.0-beta.7, so the two versions accept
  each other's transfers and export files.
- An unexpected error during a transfer is now logged with the place in the code where it happened.
- Correction to 0.13.0-beta.6: the progress and productivity bonus of furnaces and recyclers are not compared before the
  original is deleted, because the game accepts them only when the machine runs again. Transaction Logs shows a warning
  when they could not be put back.
- The list in 0.13.0-beta.5 of what is not compared was incomplete. Items and fluids are counted for the whole ship, so
  the comparison does not see which tank holds a fluid or how warm it is. Each item is checked when it is put in place.
  These are copied without a comparison, so a transfer would not stop if one was lost:
  - Machines: energy other than in accumulators, turrets, roboports and lightning attractors, the direction a turret
    faces, mining progress, the quality of a finished product that waits for room, and who built it.
  - Circuits: values that a circuit is changing at that moment, whether a circuit sets a recipe, and circuit memory.
  - The hub's switch to take from buffer chests, the growth of plants, and the time since a body was left.
  - What only mods add: status texts, protection and bonuses of a machine, whether a script had switched it off, vehicles
    with their equipment and autopilot, train routes, and finished parts in a rocket silo.
- Counters of finished products, and of the kills and damage of a turret, are not copied.

## 0.13.0-beta.7

- Update all servers together. This version and the earlier betas refuse each other's transfers. Export files from
  earlier betas can still be imported here. Those betas refuse files exported by this one.
- An older floor under foundation, and one two layers deep, now arrives with the ship. Before, it was lost without a
  message, and an asteroid that destroyed the foundation left a hole. Only a mod, a script or the map editor puts floor
  there. A transfer is refused when the copy lacks it.

## 0.13.0-beta.6

- Update all servers together. This version and the earlier betas refuse each other's transfers. Export files from
  earlier betas can still be imported here. Those betas refuse files exported by this one.
- Settings groups changes by cluster and server, shows confirmed running values alongside saved values, and reviews all edits together. The Performance tab links directly to batch profiling.

- The first upgrade to 0.13.0-beta.6 or later resets simultaneous transfers per server to 1. Set 2 to allow overlap again. Current transfers finish when you lower the limit.

- Platform Transfer Complete replaces the export notice. Chat Relay posts the name of the ship that arrived and the server it came from in the Discord channel of the destination server. In Chat Relay 2.2.x, turn the event on once: the switch of the old export notice does not carry over. Later versions start with it on.
- When a request of a user is refused or fails, its line in the controller log now ends with the reason.
- Requires Clusterio 2.1.2 or later, also for the Cluster Pause plugin. On 2.1.0, `clusterioctl surface-export` commands
  ended with an error after the request was already sent.
- A ship that is flying, has no name or belongs to a force other than `player` is refused before it is locked. So is a
  transfer to a place that is not unlocked on the destination. The player sees the reason at once, and is told why a ship
  stays locked after a refused transfer.
- While a server starts, every ship on it stays locked until it is checked, also one that cannot be read or that an older
  version had locked. The check goes on by itself when the controller returns.
- Running crafts and the flight schedule are now compared too before the original is deleted. The heat of reactors and
  heat pipes and the productivity bonus of furnaces and recyclers arrive exactly. A science pack that a lab has started no
  longer makes a transfer fail.
- A ship that waits at a stop for a time without activity goes on waiting where it was, after a transfer and after a lock
  such as the one at each server start. Before, the wait started again. A "time passed" wait still starts again, because
  the game lets no script set it.
- A ship on which a mod or script switched surface conditions off keeps that after a transfer, a restore or an import.
  No surface condition applies while the ship is built.
- A restored ship is compared with its stored copy. It is kept when it differs, and the page lists the differences. A
  quarantined copy is deleted only after its snapshot is saved.
- An import or upload is called unknown when its result was lost, not failed or started. An administrator can close an
  upload whose result no longer exists. The game tells the player how `/plugin-import-file` ended.
- Transaction Logs shows what a waiting transfer waits for and what could not be put back after an arrival. The new
  Performance tab compares the measured times of two transfers.
- The page names a file of the controller that cannot be read or saved, and says what to do. While the list of open
  transfers is damaged, it is kept and no transfer starts.
- The controller log names the user who moved, copied or decided about a ship. A failure that repeats is one line.

## 0.13.0-beta.5

- Update both servers together. This version and the earlier betas refuse each other's transfers, because the older one
  would skip the new comparisons without saying so. Export files from earlier betas can still be imported here. Those
  betas refuse files exported by this one.
- A transfer is now refused when a wire, a link or a machine setting that a blueprint keeps differs on the copy, or
  when damage on a machine was lost. That includes recipes, circuit conditions and every kind of combinator. The refusal
  names the first difference, and the destination's server log lists up to 20.
  Still restored without a comparison: values that a circuit is changing at that moment, such as a power switch it
  holds, whether a circuit sets a machine's recipe, circuit memory and the flight schedule. The hub and machines that
  heal themselves may arrive with less damage.
- A dock or other container that shows another machine's contents keeps the inventory a player chose, also while
  nothing is docked.
- When a transfer started in the game stops because its finished export cannot be read, or because sending it gave no
  clear result, everyone on that server sees a message that says what to do with the ship. Before, only the server log
  said so.
- A transfer, import or blueprint build for a server number that does not exist is always refused.
  `/transfer-platform`, imports and blueprint builds used to try the number as a server name and as a host number too, so
  a ship could arrive on a server nobody chose.
- The Gateways page says so when the ships of a server cannot be read, with the reason.
- The transfer history shows "Not recorded" for missing cargo counts and "Start unavailable" for a missing start
  time. It used to show 0, and the time of saving or the current time.
- The in-game transfer history also lists exports and imports that were running when the server restarted.
- A file of stored exports with unexpected content is reported and kept, like one that cannot be read at all. It used to
  load as empty or incomplete and was then overwritten. Until it is repaired, new stored exports are lost when the
  controller restarts.
- While the controller's record of past transfers cannot be read, recovery is blocked on every server that starts, and
  its ships stay protected. Repair the file, then restart the controller and those servers. Recovery used to go on with
  only the transfers whose details were still kept.
- When the game does not confirm the instance settings at startup, the server log reports an error and says what to do.
  The game may then still use the settings of its save, including debug mode. It used to be a short warning.
- Metrics now also name the failure stages `setup`, `entities`, `cargo_integrity`, `destination_hold` and `other`. These
  used to count as `none`. A failure before the ship reaches the destination still does.
- Saves no longer keep the results of the last 100 transfer checks, and an import no longer writes log lines for each
  crafting machine, beacon module and wired machine.
- A player who joins during a transfer can no longer fall out of sync over the timings in the in-game transfer history.
  Those timings are now only in the web transaction log.
- The experimental instance setting `surface_export.sectioned_codec` is removed. A desired-state file that still sets
  it is refused by `reconcile.mjs`.
- Removed: the "Preview logs" button and the map's debug panel, `/test-entity`, `/test-entity-at`, `/step-tick`,
  `/export-sync-mode` and `/test-clear`.
- Removed remote functions of `surface_export`: `get_export`, `get_source_transfer_lock_state` and `destination_hold`
  (the `_json` form of these three stays), `list_exports_json`, `clear_old_exports`, `lock_platform_for_transfer`,
  `reapply_gateway_locks`, `get_planet_directory`, `get_planet_directory_json`, `test_import_entity`,
  `timing_selftest`, `no_tick_sync_selftest`, `no_tick_sync_selftest_json`, `clone_platform_json`,
  `selection_lab_drive_json` and `lifecycle_leftovers`.

## 0.13.0-beta.4

- Update both servers together. A server with this version and an older one refuse each other's transfers,
  because the older one would drop settings without saying so. Export files from older versions can still be
  imported here. Older versions refuse files exported by this one.

### Kept by a transfer, lost or changed before

- Every hand-set logistic request keeps its planet and its smallest delivery size. The requests for zero that
  the hub makes for its own construction are kept too. Without them, planets sent cargo the original never asked for.
- Labs, radars and roboports keep their names. They used to arrive with a random one.
- Foundation under concrete or other floor arrives too. Taking the concrete away after a transfer used to leave a hole.
  The floor beside the hub arrives as it was, and gaps in it are no longer filled.
- A beacon keeps who built it, like other machines, if that player has already joined the destination server.
- A plant that was fully grown long ago no longer starts growing again on a younger server.
- Filters keep their quality rule ("any quality", "rare or better") on inserters, loaders, splitters and infinity
  chests, and asteroid collectors keep their filters.
- Machines that are not built yet keep their recipe, filters, signals, priorities, text and description. Nine of ten
  used to arrive empty.
- Programmable speakers keep their volume and playback settings.
- Accumulators, turrets, roboports and lightning collectors arrive with exactly the charge they had.
- A machine beside a beacon keeps the heat and the extra ingredients that the beacon made room for. The original keeps
  them as well when a transfer is refused.
- A burner machine that has used up its fuel no longer arrives with free wood, and a burner generator keeps its heat.
- An item in an inserter's hand keeps its rounds, wear, freshness and contents.
- A machine that robots or the hub build while the copy is waiting stays switched on.
- A named list of requests or signals that the destination already has is used as it is, like a blueprint paste does.
  It used to be overwritten for every ship and base on that server.
- A furnace keeps its full input buffer, even when it holds more than a single
  item stack. A furnace transferred mid-craft gets its consumed items back. A running furnace
  resumes its saved progress when it starts the same recipe at the same quality
  within 300 ticks of release. A stopped furnace keeps the items. If the input
  cannot accept them, the recipe uses fluids, or the servers disagree on the ingredients,
  the transfer fails before source deletion. Importing an older export file skips the refund when the
  ingredients are unknown.
- An import no longer raises the destination's inserter stack bonuses for good. Inserters and machines still arrive
  with everything they held, also when the destination has less inserter research.
- Items arrive complete wherever they lie, including on the floor: damage, wear, rounds, freshness, names and
  contents. A packed spidertron or tank keeps its equipment, name and targeting settings, and a blueprint keeps
  the lock on its label. An item that cannot be restored completely refuses the transfer.
  The exception is what a machine still holds from an earlier recipe: if no slot of the copy takes it, it is left behind
  and named in the import log.
- Circuits keep what they remember. Counters, latches and memory cells used to arrive empty. A ship short of
  power keeps them too, and a refused transfer gives the original's circuits back as they were.
- An idle machine keeps the recipe its circuit chose, and its ingredients, while the circuit is being restored.
- Equipment that is planned or marked for removal in armor or a vehicle arrives that way. Planned equipment used to
  refuse the transfer. A bonus or protection that a mod gave a machine now arrives too.
- Orders to upgrade or remove machines, floor or loose items stay open after a transfer. Damaged floor stays
  damaged, and a lab keeps what is left of the science packs it has started.
- Machines that the hub builds or upgrades while a transfer is being prepared are no longer lost, and cargo it
  would have sent to a planet meanwhile stays aboard instead of arriving twice.
- The hub and asteroid collectors keep the limit (red bar) on their slots.
- A requester chest keeps its "request from buffer chests" and "trash unrequested" switches, and a machine keeps its open module swaps.

### Refusals and recovery

- Before the original is deleted, the contents and many settings of both ships are read separately and compared. If
  one of them differs or cannot be read, the transfer is refused and the original stays.
- Not compared: wires, links, circuit conditions, recipes of built machines, decider and selector combinators, circuit
  memory and damage on machines. They are restored, but if that fails the transfer still succeeds, and at most the
  server log says so.
- A transfer that would take a name tag away from a machine is refused.
- A failed read or an unfinished write while belts are emptied or refilled no longer counts as success.
- A platform that left a planet with cancelled construction requests is no longer refused.
- A ship is no longer refused when a planned part is to come from something that was marked for removal later.
- A platform cannot be locked, exported or sent on while it is still being imported. Before, it could leave without
  the part that was not placed yet, or stay without hub deliveries.
- `/resume-platform` refuses a locked platform. `/unlock-platform` puts back everything a lock stopped.

### Limits

- Both servers need the same mods and the same research.
- Not covered: creatures, surface settings, rocket silo circuits, and special inventories added by mods.
- A radar starts its current scan again, and the hub may arrive repaired.
- A mod that keeps its own list of machines is not told that they arrived. Such a machine may have to be picked up and
  placed again.
- An arrival location that is not a planet is unlocked for the destination's force.

### Dashboard and settings

- Debug mode is off by default, and its tool that copies and pastes machines is only for administrators. With debug mode
  on, every player could use it to copy items. It was on by default until now, so an instance created before this version
  still has it on unless you switched it off. Set `surface_export.debug_mode` to `false` and restart the instance.
- Only administrators can import a ship from a file with `/plugin-import-file`.
- Chat Relay can announce a finished platform export. The notice is off until an administrator switches it on.
- The passenger settings are titled "Transfer player armor" and "Transfer player inventory", and every
  instance setting has a title; the diagnostic ones start with "Diagnostics:".
- A transfer started from the dashboard no longer leaves a second entry behind that stays "preparing"
  forever. The Gateways tab drew that entry as a ship waiting at the source server, and the transfer
  list showed it beside the finished transfer. An entry left by an earlier version is removed from the
  list the first time the controller starts with this version, as long as the finished transfer is
  still among those whose details are kept (`surface_export.transaction_log_detail_entries`, 100 by
  default). Once retired, a stale checkpoint can no longer reserve either server on restart.
- Unsaved cluster and instance settings survive a switch to another dashboard tab. If the
  selected instance goes offline or disappears from the list, its edits stay with that instance.
- Stopping the controller no longer logs "Failed to push gateway config" and "Gateway status refresh
  ... failed: Session Closed" for an instance whose host is being disconnected. Instances get their
  gateway config when the controller is back, as before.
- The Settings tab shows each setting as its name and its value. What a setting does and when a change
  takes effect is in the mark beside its name, and what the two platform source of truth modes do is
  under "What each mode does".
- The Settings tab edits each instance's batch and diagnostic settings under "Instance settings": pick
  the instance, change the values, save. A change applies when that instance next starts, as before.
  The tab refuses a number the instance would refuse at startup. "Planets on this server" is shown
  there as planet icons but edited on the instance's own configuration page.
- The Surface Export page reopens on the tab this browser had open last, instead of always on Gateways.
- `surface_export.max_inflight_transfers_per_instance` defaults to 2 on a new cluster. A cluster that
  already stores a value keeps it.

### Removed

- The plugin no longer prints a Discord invite to joining players, and the `surface_export.discord_invite`
  controller setting is removed. A desired-state file that still sets it is refused by `reconcile.mjs`.
- The `surface_export.max_concurrent_jobs` instance setting ("Jobs advanced per tick") is removed. An instance
  advances one import or export job per tick, which was the default. An instance that stored a higher
  value goes back to one per tick at its next start; the stored value is ignored. A desired-state file
  that still sets it is refused by `reconcile.mjs`.
- The `surface_export.max_export_cache_size` instance setting ("Exports kept in the save") is removed. Every
  instance keeps 10 completed exports in its save, which was the default. A save that stored another
  number goes back to 10 at the instance's next start. An export belonging to a transfer still in flight
  is never discarded, as before. A desired-state file that still sets it is refused by `reconcile.mjs`.
- The test-only remote functions `run_tests`, `set_test_roster`, `set_test_roster_begin`, `set_test_roster_chunk`,
  `set_test_roster_commit`, `get_test_roster_summary` and every `*_selftest` except `timing_selftest` and
  `no_tick_sync_selftest` are removed, with their `_json` forms.

## 0.13.0-beta.3

- Items in a machine's dump slots no longer fail a transfer. A machine whose recipe is set by a circuit
  moves what it holds into its dump slots when the circuit takes the recipe away, and the game lets no
  script put items back there. On arrival they now go into the machine's recipe slots, with a recipe set
  for them where the circuit had taken it away; the circuit decides again once the platform runs. What no
  slot of the machine takes is left behind as surplus: it is not counted, the import log names the machine
  and the items, and the transfer's validation evidence lists it under inventory overflow. Before, such a
  platform failed validation and the transfer was rolled back, which happened on every transfer after a
  rolled-back one.
- Items on belts no longer arrive stacked on top of each other. Before, a large platform with long
  full belts could arrive with several stacks at one spot of a belt and more on a belt piece than
  fits, and a platform put back after a refused transfer showed the same. No items were lost; only
  their places on the belts were wrong.
- A transfer fails validation when a belt, underground belt or splitter arrives facing another way than
  it was exported, and the result names how many and where.
- An import no longer tries to set a recipe or a crafting progress on a furnace, which the game refuses
  or ignores, so it no longer logs two errors for every furnace. A furnace picks its recipe again from
  its input once it runs.
- Paired underground belts keep their direction through a transfer. Before, a pair could arrive
  reversed, entrance and exit swapped, when another underground belt of the same tier faced it within reach.
- The dashboard's Import dialog also accepts a file holding a Factorio space-platform blueprint
  string, and `clusterioctl surface-export import-blueprint` does the same from the command line.
  The game builds a new, paused platform from the blueprint on the chosen instance and reports
  what it built against what the blueprint holds; blueprint books and planners are refused.
- A transferred or imported platform keeps every circuit setting of its entities. Before, only a
  fixed list was carried. "Set filters" on inserters and asteroid collectors, "set recipe", "read
  working" and "recipe finished" on machines, the belt read mode, the hub's speed and damage
  readings and a lamp's colour mode arrived switched off, and a setting that is on by default (a
  chest's "read contents", a constant combinator's on/off switch) arrived on even when it had been
  switched off. A machine's "set recipe" is switched on as the last step of the import. Turret
  target lists keep their slots. An export stored by an earlier version still restores, without
  the settings it never held.
- The four coloured portals are no longer used: every trip to another server goes through
  the Gateway. The controller assigns no colours, a schedule stop at a coloured portal no
  longer sends a platform anywhere, and `clusterioctl surface-export portal assign` and
  `portal release`, the `surface_export_portal_slots.json` file and the portal markers on
  the Gateways page are removed. `clusterioctl surface-export gateways` prints only the
  links. With gateway mod 0.7.11 or earlier the portals still appear on the star map and
  stay locked. The Gateways page draws a line for each link and each transfer in flight;
  it no longer draws platforms scheduled to another server. The export field
  `platform.route_portal` is now `platform.route_stop`. Update the controller and every
  host together.
- A platform parked at the Gateway shows "Choose a server" in the Cluster route panel beside its hub
  screen. It opens the Gateway transfer window, where a player picks a linked server and sends the
  platform there with its schedule. That window now shows each server's planets. A stop at a planet
  that more than one linked server has still waits, and its reason now says to stop at the Gateway
  and choose one.
- The Cluster route panel lists the stops it can add by server. Each linked server has one row: its
  name, then an icon button for each of its planets. A planet the platform would wait for has an
  amber button, and its tooltip gives the reason. An offline server has "offline" under its name. A
  planet that more than one server has appears under each of them and adds the same stop. Before,
  each planet had a full-width button and a line of text.
- In the Cluster route panel, the temporary Gateway stop a platform takes on its way to another
  server names where it leads, for example "via the Gateway to Vulcanus on Dev Two". It still reads
  "via the Gateway" when the stop after it cannot be sent to one server.
- The Cluster route panel can be hidden. A button with the Gateway's icon in the panel's header
  collapses the panel to that icon beside the hub screen, and a click on the icon shows the panel
  again. The choice is kept for each player in that server's save. While the panel is hidden, the
  icon turns amber when the platform is parked at the Gateway or one of its stops is waiting, and
  its tooltip gives the reason.
- The teleport button takes its icon from gateway mod 0.8.3 (the sprite `surfexp-teleport`).
  With an older gateway mod it shows a generic icon.
- Gateway links are back: a server's Gateway offers only the servers an administrator has
  linked to it, on the Gateways page, with `clusterioctl surface-export set-gateway-links`
  or with `gatewayLinks` in a reconcile desired-state file, and the controller refuses a
  transfer between servers that are not linked. A link works in both directions. On
  upgrade, a cluster without `surface_export_gateways.json` has no links and offers no
  Gateway destination until servers are linked; links saved by 0.11.0-beta.5 or earlier
  are read again, each one now in both directions.
- A platform whose planet-stop transfer starts and is then refused or rolled back now
  waits at the Gateway with a map alert that gives the reason when the controller or the
  export supplied one. It is not retried
  automatically; unpausing it tries again. Before, it stayed paused without an alert.
- The `belt_cargo_override`, `get_validation_result` and `get_validation_result_json`
  remote interface functions are removed. Use the `/belt-cargo` command for belt cargo a
  transfer cleared from a locked platform.
- The `ImportPlatformFromFileRequest` plugin message is removed. Nothing sent it;
  `/plugin-import-file` keeps importing a platform from a file.
- Platform listings no longer carry a flight-time estimate. It was never computed and
  the web interface never showed it.
- Platform listings no longer carry a departure tick or departure time; nothing showed them.
- The `surface_export.default_planet` and `surface_export.disabled_planets` instance
  settings are removed, and values stored for them are ignored. A server whose
  `surface_export.planets` list is empty has every planet, with Nauvis first, whatever
  the old settings said; set `surface_export.planets` to restrict it. Update the
  controller and every host together.
- Other servers and the web map now see the planets a server's game applied at its last
  start, not its configuration, so an edited list changes nothing until a restart. A
  listed hidden planet is offered only when it is the default. A server with an empty
  list offers every visible planet, so two such servers both have each planet and a trip
  to one of them waits with "more than one server". After a controller restart a server
  offers no planets until it reconnects and reports them again; the web map shows such a
  server as not reported.
- A machine that only its circuit condition had stopped was left disabled by script, and
  stayed off when the condition turned true: an assembling machine, furnace or mining drill
  after a transfer, a platform lock and unlock or a server start, and a turret after a
  transfer. These now keep their own state. While a platform is locked or held, an
  assembling machine, furnace or mining drill stopped by its circuit condition is stopped
  with the rest and cannot start if the condition turns true; turrets are not stopped by a
  lock or a hold, as before. Machines an earlier version left disabled are not repaired.
- The Selection Lab tool (debug mode) left a machine or turret disabled by script when only
  its circuit condition had stopped it: in a pasted copy, and in an entity that a forced
  paste replaced and an undo re-created. These are now disabled by script only if the
  original was. A selection or an undo entry that a save holds from an earlier version
  still pastes the state that version recorded.
- Asteroids no longer travel with a platform. An export leaves out asteroids and explosion
  effects, and the lock a transfer or an administrator's conflict resolution takes on the
  leaving platform removes every asteroid on it. Before, they were copied to the other
  server with the platform. Asteroid chunks on belts and in machines still travel. The
  removed asteroids do not come back if the transfer is then refused or fails. An asteroid
  that arrives after the lock stays on the leaving platform and is left out. An export
  stored by an earlier version still holds its asteroids.
- `/resume-platform` switches on every entity that is disabled by script, turrets included.
  Before, it switched on machines and left turrets off. This includes an entity that was
  disabled on purpose, and a later unlock does not switch a turret off again.

## 0.13.0-beta.2

Requires Clusterio `^2.1.0` (built and tested on `2.1.2`), Factorio Space Age `2.1.25`
and the `surfexp_gateways` mod `0.7.11`. Update the controller and every host together:
an instance still on `0.13.0-beta.1` rejects the Gateway configuration a `0.13.0-beta.2`
controller sends. It logs a validation error and, after its next start, has no Gateway
destinations.

- New instance setting `surface_export.planets`: a comma-separated list of the planets a
  server has, the first being its default planet. Every other planet is unavailable there,
  including one from a mod added later. It applies when the instance restarts.
  `default_planet` and `disabled_planets` keep working while `planets` is empty. (#436)
- A platform whose schedule stops at a planet that another server has now gets there
  without a coloured portal stop. It flies to the Gateway, transfers to the server that
  has the planet and continues to it. This needs the planet unavailable on this server,
  listed on exactly one other server (its `surface_export.planets`, or its default planet
  while `planets` is empty), and researched by the force on both servers. Coloured portal
  stops keep working. (#440)
- When that trip is not possible the platform waits with a map alert that gives the
  reason: the server is offline, the planet is not researched, no server or more than one
  server has it, the Gateway is not unlocked on this server, or the transfer could not
  start. It leaves by itself when the reason clears, for example when the server returns
  or the research finishes. A transfer that starts and is then refused or rolled back
  leaves the platform paused at the Gateway without an alert; unpausing it tries again. A
  platform that arrives for a planet the server does not have yet, because its planet list
  was edited without a restart, is held at that server's Gateway with an alert naming the
  planet until someone edits its schedule and unpauses it. (#440)
- A platform showing "no path" to a planet its own server has but the force has not
  unlocked gets a map alert saying so. (#440)
- A server counts as offline from when it starts until it has finished checking its save.
  Before, it counted as online for a moment after it reported running, and a transfer
  started then was refused and its platform left paused at the Gateway. (#440)
- A transferred platform keeps a pump's fluid filter and the "Read empty slots" circuit
  setting, with its signal, on chests and the platform hub. Before, both were dropped on
  arrival. (#434)

## 0.13.0-beta.1

Requires Clusterio `^2.1.0` (built and tested on `2.1.2`), Factorio Space Age `2.1.25`
and the `surfexp_gateways` mod `0.7.11`. It does not install on Clusterio 2.0: upgrade
the controller and every host to 2.1 first, following Clusterio's and the image's own
upgrade notes.

- The plugin runs on Clusterio 2.1. Its web interface is built with Vite, as Clusterio
  2.1 requires; a controller on 2.0 cannot load it.
- `clusterioctl surface-export` commands print their result through clusterioctl's
  `--output` option. `--output json` gives one line of JSON for every command; the
  default output is unchanged.
- Built and tested on Factorio 2.1.25, with maraxsis 1.42.1 and PlanetsLib 2.5.4 in the
  development pack.

## 0.12.0-beta.5

Requires Clusterio `^2.0.0` (built and tested on `2.0.2`), Factorio Space Age `2.1.22`
and the `surfexp_gateways` mod `0.7.11`.

- The web map draws each server's planet icons from the mod pack that server runs.
  Before, every icon came from the controller's default mod pack, so a default pack
  without exported icons showed "?" on every planet. A missing icon's tooltip now names
  the pack. (#427)
- Built and tested on Factorio 2.1.22, with maraxsis 1.39.22, PlanetsLib 2.0.10,
  FluidMustFlow 1.5.1 and SpidertronPatrols 2.7.1 in the development pack. (#425)

## 0.12.0-beta.4

Requires Clusterio `^2.0.0` (built and tested on `2.0.2`), Factorio Space Age `2.1.20`
and the `surfexp_gateways` mod `0.7.11`.

- `surfexp_gateways` 0.7.11: every planet, modded planets included, has a route to the
  Gateway, so a platform on any server's planet can fly there. Planets sit on a ring
  around the Gateway; the startup setting `surfexp-ring-layout` turns that off. (#423)
- Surface Export takes part in the new `cluster_pause` plugin when it is loaded: it holds
  the pause while transfers, passengers, admissions or startup recovery are in flight,
  and refuses new transfers and imports while the cluster pauses. Without
  `cluster_pause`, nothing changes. (#422)

## 0.12.0-beta.3

Requires Clusterio `^2.0.0` (built and tested on `2.0.2`), Factorio Space Age `2.1.20`
and the `surfexp_gateways` mod `0.7.10`.

- A platform whose foundation reaches beyond the area the destination server had
  generated no longer arrives with missing foundation. The import generates every
  chunk the platform covers before it places tiles, a bounded number per tick. (#418, #419)
- Transfer validation counts foundation and other tiles per chunk. A transfer that
  loses tiles now fails validation at the `tiles` stage instead of reporting success.
  Extra tiles on the destination are reported but accepted. (#418)

## 0.12.0-beta.2

Requires Clusterio `^2.0.0` (built and tested on `2.0.2`), Factorio Space Age `2.1.20`
and the `surfexp_gateways` mod `0.7.10`.

- Each player sees the name of the server they are on as a small label at the top
  right, just left of the research and minimap column. (#410)
- With `surfexp_gateways` 0.7.10, the Gateway's name on the star map sits above the
  portal names instead of level with Purple and Blue. (#411)
- Built and tested on Clusterio 2.0.2. Installs on 2.0.1 remain supported. (#412)

## 0.12.0-beta.1

Requires Clusterio `2.0.1` (peer range `^2.0.0`), Factorio Space Age `2.1.20` and the
`surfexp_gateways` mod `0.7.9`. Earlier plugin versions do not load on Clusterio 2.0,
and this version is not supported on the 2.0.0 alphas.

### Clusterio 2.0

- The plugin runs on the stable Clusterio 2.0 release. Node.js 22 or newer is
  required. The package is an ES module and its controller, instance, ctl and web
  entry points are the functions Clusterio 2.0 calls with a plugin context, so
  Clusterio no longer logs a deprecation warning for each of them at startup. Nothing
  changes for administrators or players.
- The web interface keeps listening to its controller connection directly to
  resubscribe after a reconnect, because Clusterio 2.0.1's web connection hook does
  not pass the event name.
- The five `surface_export.*` permissions are declared on the plugin itself. Roles
  keep their grants.
- The Gateways and Transaction Logs pages resubscribe after the browser reconnects
  to the controller. Clusterio 2.0's web interface no longer tells a class-based
  plugin which connection event fired, so the plugin listens to the connection
  itself.
- Passengers carry no gear when a `player_sync` remote interface is present, the
  Clusterio 2.0 name of `inventory_sync`; the old name is still honoured.
- The repository tools read the clusterioctl token from either the Clusterio 2.0
  `ctl.controller_token` key or the alpha `control.controller_token` key, and the
  ctl wrapper keeps `config` (formerly `control-config`) local to the development
  cluster. The deployment wrapper compares the served web bundle by file name,
  because Clusterio 2.0 advertises it without the manifest's `static/` prefix.
  Seed instances and the production-profile lab refer to `player_sync`.

## 0.11.0-beta.6

Requires Clusterio `2.0.0-alpha.27`, Factorio Space Age `2.1.20` and the
`surfexp_gateways` mod `0.7.9`.

### Platforms that travel between servers

- Every platform carries a travel history (a travelling ID and a trip counter) that
  moves with it through transfers. (#383)
- When a server loads an older save, only the platforms whose history is uncertain
  are quarantined; the rest keep working. Startup recovery no longer refuses every
  export because of one restored platform. (#383)
- A **Quarantined Platforms** list on the Gateways page shows each quarantined copy
  beside the copy the records call current, with the server, trip count, how long
  that server has been online and the players aboard. Each side has **Delete**;
  the centre has **Keep both** (a duplicate gets a new platform history and
  identity) or **Keep**. Confirmations name the server and the platform only. (#385)
- A quarantine is announced once: a browser notification while the page is open,
  and one in-game chat line to the first administrator who joins. The Surface Export
  sidebar entry and the Gateways tab show a red count while anything waits. (#385)
- Quarantined platforms stay listed under their server on the map with a red
  highlight. Transfer history has a platform filter, most recently active first. (#385)
- `clusterioctl surface-export conflicts`, `resolve-platform` and
  `abandon-resolution` for command-line resolution; the
  `surface_export.recovery.resolve` permission gates resolutions. (#383)
- A transfer to a server that already holds any copy of the platform is refused
  before it starts. (#383)

### Portals and routing

- Four coloured portals (Blue, Green, Orange, Purple) orbit the Gateway. The
  controller assigns each server a colour; a platform scheduled to a portal
  transfers to that server automatically and continues its schedule there. Manual
  gateway links and the four-gateway layout mode are gone. (#372, #373, #375)
- Portal colours are kept while a server's plugin is off. (#382)
- Portals orbit close to the Gateway on straight routes. (#369, #375)

### Servers and players

- The in-game Discord button is gone; the invite is printed in the join message
  and configured by `surface_export.discord_invite`. (#370)
- Instance names are used consistently in the web interface and tools. (#371, #376)

### Operations

- Stored validation results are capped. (#382)
- Startup recovery that is blocked fails boot checks explicitly; seed resets archive
  recovery history instead of discarding it. (#377, #379)
- Scripted instance starts are bounded, a hung start is diagnosed and retried once. (#380)

## 0.11.0-beta.5

- Production desired state for the four-server cluster and the reconcile tool. (#367)
- Isolated Lua mutation checks; stale workflow locks are reclaimed. (#368)

Earlier versions have no changelog; see the git history.
