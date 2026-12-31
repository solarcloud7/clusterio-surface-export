# Factorio 2.1 Subsystem Tricks & Invariants

Every Factorio Space Age subsystem has specific engine behaviors that can silently lose, duplicate, or corrupt platform state during a cross-instance transfer. This guide records **what the engine does**, **the exact trick Surface Export uses**, **which files own it**, and **which tests pin it**.

Read the relevant section before refactoring any transfer phase or Lua module.

---

## 1. Belts

- **Engine quirk:** `disabled_by_script` does not stop transport belts, so items keep moving on a locked/paused platform. A 1-tick full-ship scan stalls simulation and disconnects players on large ships, while an unguarded multi-tick scan double-counts or drops moving cargo.
- **Our trick:**
  - **Staggered transfer capture + drift sweep:** Transfers refuse cross-surface linked belts, partition connected lines via `line_equals` BFS (`BeltRestoration.partition_side_groups`), and walk belts upstream-first (`BeltBatches.upstream_rank`, cutting loops once) within `belt_capture_budget` (default 100 belts/callback). Each callback reads `1/256` positions + item state and immediately calls `line.clear()`. After all belts are visited, one final drift sweep catches items that crossed a loop cut. Reappearing cleared items or a hub-built belt mid-capture aborts the export; rollback restores cleared belts via `SourceBeltCargo.restore` or `/belt-cargo`. *(Standalone non-transfer exports cannot mutate live belts and use 1-tick `capture_belts_atomically`.)*
  - **Downstream-first batched restore:** `BeltBatches.plan` (default `belt_batch_size = 500`) restores connected side groups downstream-first so newly placed cargo cannot slide into waiting belts. Unsupported types (`loader`/`loader-1x1`) or external belt links fall back to one atomic batch.
  - **Position & item-state verification:** `BeltRestoration.restore_side_groups` clamps `k` to `[0, line.line_length * 256]`, inserts via `VersionCompat.belt_force_insert_at`, matches landed stacks by `unique_id` delta to restore metadata, and checks exact per-side-group item deltas.
- **Owned by:** `module/core/source-belt-cargo.lua`, `module/core/export-pipeline.lua`, `module/import_phases/belt_batches.lua`, `module/import_phases/belt_restoration.lua`, `module/utils/version-compat.lua`, `module/interfaces/commands/belt-cargo.lua`.
- **Pinned by:** `tests/lua/source-belt-cargo.lua`, `tests/lua/belt-batches.lua`, `tests/lua/belt-line-groups.lua`, `tests/lua/belt-position.lua`, `tests/lua/belt-entity-types.lua`, `tests/lua/belt-orientation-check.lua`, `tests/lua/underground-placement-order.lua`, `tests/lua/export-phase-yields.lua`.
- **Known limits:** Standalone exports remain 1-tick atomic; `loader`/`loader-1x1` or external belt links force 1 atomic restore batch; rebuilt corner lines can shift longitudinal `k` (lane/count/state stay exact).

---

## 2. Fluids

- **Engine quirk:** Every entity in a fluid segment reports the entire segment's total volume (summing per box double-counts). Segment getters throw on segmentless boxes (e.g., fusion generators), and any tick between restore and validation lets volume/temperature drift.
- **Our trick:**
  - **Deduplicated registry capture:** `FluidRegistry.capture_entity` deduplicates segmented boxes by `get_fluid_segment_id` using whole-segment `get_fluid_segment_fluid`, stores standalone records for segmentless boxes (`get_fluid`), and records per-box `local_amount`/`local_temperature`.
  - **Conserving segment restore:** `FluidRestoration.restore` maps source refs to live destination segments and segmentless boxes—splitting proportionally if a segment split, merging with volume-weighted temperature if same-fluid segments merged (writing nothing on cross-fluid collision so validation refuses), writing once per segment via `set_fluid_segment_fluid` (clamped to capacity), and retrying shortfalls with `insert_fluid`.
  - **Same-tick gate:** `ImportCompletion.run_phase2` runs restore, `CargoCounter.count_fluids`, and `DestinationHold.stage` in one callback. `TransferValidation.validate_fluid_counts` checks aggregate volume per fluid name within `1e-6`.
- **Owned by:** `module/export_scanners/fluid-registry.lua`, `module/export_scanners/inventory-scanner.lua`, `module/import_phases/fluid_restoration.lua`, `module/validators/cargo-counter.lua`, `module/validators/verification.lua`, `module/validators/transfer-validation.lua`, `module/core/import-completion.lua`.
- **Pinned by:** `tests/lua/validation-results.lua`, `tests/lua/cargo-integrity.lua`, `tests/lab-gallery/roundtrip.mjs`.
- **Known limits:** Transfer gate checks aggregate volume by fluid name, not per-segment temperature distribution.

---

## 3. Furnaces & Recyclers

- **Engine quirk:** Furnaces and recyclers have no `set_recipe`; they silently ignore `crafting_progress`, `bonus_progress`, and `result_quality` until actively crafting. They consume ingredients when a craft starts, clip `set_stack` on >1-stack input buffers and blocked multi-stack recycler outputs, native JSON rounds ~15% of crafting fractions, and tiny negative `bonus_progress` (`-2.5e-13`) throws on write.
- **Our trick:**
  - **Hex-float capture:** `EntityHandlers["furnace"]` encodes `crafting_progress`/`bonus_progress` with `string.format("%a", ...)` (clamped `>= 0`), captures `result_quality`, `furnace_ingredients` (already-consumed inputs), and idle `bonus_recipe` (`previous_recipe`).
  - **Full-slot handling:** `Deserializer.restore_inventories` uses `inventory.insert` for 1-slot furnace `crafter_input` buffers and spills >1-stack recycler `crafter_output` stacks across remaining free output slots (`place_rest`).
  - **Post-release restore & `owed_furnace_inputs`:** `FurnaceProgress.restore` refunds consumed ingredients (deferring to `storage.owed_furnace_inputs` if `crafter_input` is full so the copy starts crafting and frees room one tick later). Active crafts wait up to `START_TIMEOUT = 300` ticks (paused while locked/held) in `storage.pending_furnace_progress`; idle bonuses wait indefinitely in `storage.waiting_furnace_bonus`. Once `entity.is_crafting()`, `put_back` writes `math.max(progress, saved)`, additive `bonus_progress`, and `result_quality`.
- **Owned by:** `module/export_scanners/entity-handlers.lua`, `module/utils/game-utils.lua`, `module/core/deserializer.lua`, `module/import_phases/active_state_restoration.lua`, `module/import_phases/furnace_progress.lua`.
- **Pinned by:** `tests/lua/furnace-recipe-restore.lua`, `tests/lua/cargo-integrity.lua`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Progress/bonus/rolled quality restore post-release (not pre-delete gated; lost restores emit `ArrivalWarnings`); blocked recycler outputs spread across free slots (accepted by manifesto as long as items match); mining a full furnace before `owed_furnace_inputs` pays out loses that one craft's inputs.

---

## 4. Beacons, Heat & Power

- **Engine quirk:** Stopping a beacon lowers nearby machines' max burner heat and irreversibly clamps stored heat. Heat conducts between reactors/heat-pipes even while locked or held. Writing `entity.temperature` shifts by up to 1 ULP. Energy-storage entities (accumulators, turrets, roboports, lightning-attractors) ignore `disabled_by_script` and keep charging/draining. New burner inserters spawn with free starter wood.
- **Our trick:**
  - **Beacon order:** `SurfaceLock.freeze_entities` records every burner's `heat` first, freezes non-beacons, then stops beacons last (`GameUtils.run_beacons(beacons, false)`). On import, beacons are placed disabled, module-filled first (`beacons=true` pass), toggled on only during inventory-fill callbacks and `restore_burner_heat` (falling back to off if an unpowered efficiency beacon lowers the cap). On `DestinationHold.go_live` and `SurfaceLock.unfreeze_entities`, entities/beacons enable first and `GameUtils.write_burner_heat` rewrites heat before a tick runs.
  - **Single-tick heat snapshot & 1-ULP check:** `ExportPipeline.complete` reads all `heat_entities` in one tick as `%a` hex floats (excluding ghosts, which always read 15°C). Copy writes temperatures on creation, in `run_phase2`, and again on `go_live`; validation allows `<= wanted * 2^-52` (`GameUtils.same_temperature`).
  - **Stored energy, burner fuel & EEIs:** `restore_stored_energy` rewrites `ENERGY_STORAGE_TYPES` in `run_phase2` (checked exact) and again on `go_live`. `Deserializer.restore_entity_state` clears starter free fuel (`currently_burning = nil`) when source had none. Electric energy interface buffer/production/usage travel as `%a` hex floats.
- **Owned by:** `module/utils/surface-lock.lua`, `module/utils/game-utils.lua`, `module/core/export-pipeline.lua`, `module/core/import-pipeline.lua`, `module/core/import-completion.lua`, `module/core/destination-hold.lua`, `module/export_scanners/entity-handlers.lua`, `module/core/deserializer.lua`, `module/validators/entity-flags.lua`.
- **Pinned by:** `tests/lua/ship-heat.lua`, `tests/lua/script-state-capture.lua`, `tests/lua/destination-transfer-gate.lua`, `tests/lua/restore-behavior.lua`, `tests/lua/furnace-recipe-restore.lua`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Burner heat exceeding an *unpowered* efficiency beacon's cap passes validation then clamps when that beacon restarts on `go_live` (reported via `"burner_heat"` arrival warning).

---

## 5. Hub Requests & Named Logistic Groups

- **Engine quirk:** Automatic zero-count construction requests (`min == 0` in `request_missing_materials_controlled`) stop a platform hub from dumping materials to Nauvis; departing a planet leaves empty `{}` slots in that section. Force-level named logistic groups are shared across every hub/combinator/ghost on the force, so writing slots into an existing destination group silently overwrites resident platforms.
- **Our trick:**
  - **Automatic zero-count requests:** `ConstructionRequests.capture` captures `request_missing_materials_controlled` (accepting empty `{}` slots). Before cargo/ghosts are restored on the empty starter hub, `ConstructionRequests.restore` disables hub logistics, places one temporary `item-request-proxy` for all zero items, and destroys it next tick so the engine registers the zero slots. After orders/ghosts restore, `ConstructionRequests.relist` toggles `request_missing_construction_materials` off/on (when `source.size == 0`) to clear spurious zeros from deconstruction marks.
  - **Hand-set requests:** `ConnectionScanner.capture_sections` and `Deserializer.restore_sections` preserve exact slot `index`, `value`, `min`, `max`, `import_from`, `request_from`, `minimum_delivery_count`, `multiplier`, `active`, and `trash_not_requested`, verified slot-for-slot by `LogisticRequests.check`.
  - **Shared named lists:** `Deserializer.add_section` (and `restore_ghost_settings`) checks `force.get_logistic_group(name)` first: existing destination groups are joined without writing slots; new groups are populated once and deleted in `sweep_created_logistic_groups` on refusal if unused elsewhere.
- **Owned by:** `module/core/construction-requests.lua`, `module/export_scanners/connection-scanner.lua`, `module/core/deserializer.lua`, `module/import_phases/platform_hub_mapping.lua`, `module/core/import-completion.lua`, `module/validators/logistic-requests.lua`, `module/validators/ship-settings.lua`.
- **Pinned by:** `tests/lua/cargo-integrity.lua`, `tests/lua/restore-behavior.lua`, `tests/lab-gallery/hub-delivery.lua` + `hub-delivery.mjs`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Zero requests with `request_from` other than `nil`/`"all"` are refused; `relist` skips ships that already have `source.size > 0` zeros.

---

## 6. Circuit Memory & Control Behaviors

- **Engine quirk:** Scripts cannot stop combinators. Circuit memory lives only in `signals_last_tick`, so clearing belts during transfer capture flips belt-reading latches and causes idle `circuit_set_recipe` machines to drop recipes and trash ingredients within 2 ticks even while `disabled_by_script = true`. Circuit-driven filters/recipes fluctuate live on wires.
- **Our trick:**
  - **1-tick pre-belt capture & `set_recipe` guard:** `ExportPipeline.capture_circuit_outputs` reads every combinator's `signals_last_tick` in 1 tick *before* `SourceBeltCargo.begin` clears any belt, and temporarily disables `circuit_set_recipe = false` on recipe-controlled machines (re-recording `true` in export data). Rollback replays saved outputs on the source after belts refill.
  - **Post-release replay:** `CircuitMemory.schedule` waits `SETTLE_TICKS = 3` after release: `supply` tops up each combinator's `electric_buffer_size`, silences its parameters, and wires temporary `constant-combinator`s onto `combinator_output_red`/`green` with the saved outputs; `resume` (next tick) restores original parameters; `finish` (1 tick later) removes temporary combinators and re-enables `circuit_set_recipe`.
  - **Settings & wire verification:** `ShipSettings.read` compares all settings and wires via full-ship engine blueprints (+ direct reads for marked/hidden entities, stripping live `.fulfilled`), skipping `SET_BY_CIRCUIT` dynamic fields only when built, enabled, and wired. `ConnectionRestoration.prune_pole_copper` removes extra copper links at both `player` and `script` wire origins.
- **Owned by:** `module/core/export-pipeline.lua`, `module/import_phases/circuit_memory.lua`, `module/export_scanners/control-behavior-attributes.lua`, `module/export_scanners/connection-scanner.lua`, `module/core/deserializer.lua`, `module/import_phases/connection_restoration.lua`, `module/validators/ship-settings.lua`.
- **Pinned by:** `tests/lua/control-behavior-settings.lua`, `tests/lua/small-modules.lua`, `tests/lua/destination-transfer-gate.lua`, `tests/lua/export-phase-yields.lua`, `tests/lua/restore-behavior.lua`, `tests/lab-gallery/speaker-circuit.lua` + `speaker-circuit.mjs`.
- **Known limits:** Replayed circuit loops resume 1 tick behind the original; script cannot create `radars`-origin copper wires (script-origin copper wires arrive as player-origin).

---

## 7. Inserters, Hands, Filters & Force Bonuses

- **Engine quirk:** Force inserter bonuses cap hand size and crafter ingredient slots (+4 items per bulk-bonus point), and manual/circuit stack-size overrides clip hand writes—even though already-held items survive once bonuses/limits drop. `get_filter` uses `quality = nil` for "any quality" vs bare string for "normal =". Food in a hand ages even while `disabled_by_script = true`. `held_stack_position` is read-only, so fresh inserters spawn retracted and spend 2,000 J (electric) or 14,000 J over 8 ticks (burner) extending after release.
- **Our trick:**
  - **Same-tick force bonus lift:** `ActiveStateRestoration.with_full_room` temporarily lifts destination `bulk_inserter_capacity_bonus` and `inserter_stack_size_bonus` to `254` inside `pcall` during `restore_inventories` and `restore_held_items_only`, and restores original values before the tick ends (zero permanent force mutation).
  - **Stack limit lift & same-tick hand check:** `restore_inserter_held` temporarily clears `circuit_set_stack_size` and `inserter_stack_size_override`, places the full-state stack, and restores both. `ImportCompletion.run_phase2` runs `restore_held_items_only` in the same tick as validation (`validators/inserter-hand.lua`) so hand spoilage cannot drift.
  - **Any-quality filters:** `extract_entity_filters` and `EntityHandlers["splitter"]` expand bare string filters to `{name, quality="normal", comparator="="}` while preserving `quality = nil` on table filters.
- **Owned by:** `module/import_phases/active_state_restoration.lua`, `module/export_scanners/entity-handlers.lua`, `module/export_scanners/connection-scanner.lua`, `module/export_scanners/inventory-scanner.lua`, `module/core/deserializer.lua`, `module/core/entity-flags.lua`, `module/validators/inserter-hand.lua`, `module/core/import-completion.lua`.
- **Pinned by:** `tests/lua/cargo-integrity.lua`, `tests/lua/inventory-scanner-kinds.lua`, `tests/lua/restore-behavior.lua`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Post-release arm extension energy (2,000 J electric / 14,000 J burner) is an accepted engine cost.

---

## 8. Items, Ghosts, Blueprints & Equipment

- **Engine quirk:** `import_stack` returns `0` even when changing item type/count, drops `allow_manual_label_change`, and pasting blueprints with disabled empty sections appends an extra empty section. Spoilage is tick-quantized (1-tick jitter). Packed vehicles have no grid until `create_grid()`. Ghosts expose full settings only via engine blueprints (minus inserter lanes). `item-request-proxy` module swaps vanish if created before inventories are filled. `assembling_machine_dump` rejects all script writes.
- **Our trick:**
  - **Per-item read-back & scratch preflight:** `Deserializer.restore_placed_stack` preflights `export_string` in a 1-slot scratch inventory (`export_string_keeps_identity`), restores scalar flags afterward, and verifies via `InventoryScanner.verify_item_state` (allowing `< 1.01` spoil ticks and canonical `pasted_text` equality).
  - **Packed vehicle grids:** `restore_item_properties` calls `stack.grid or stack.create_grid()` and restores equipment ghosts, removal orders, EEI power, energy, shield, burner state, and `inhibit_movement_bonus`.
  - **Placement order, dump slots & creatures:** `EntityCreation.placement_order` places built entities before ghosts and strips creatures (`EntityScanner.is_creature`, including legacy files). `GhostSettings` round-trips ghost settings via engine blueprints + inserter lanes + collector filters. `CREATED_LAST` (`item-request-proxy`, `deconstructible-tile-proxy`) run last in `run_phase2` after inventories and ghost settings. `restore_dump_items` places `assembling_machine_dump` items into output/input slots (using a temporary enabled recipe if needed) and logs/deducts unplaceable surplus in `overflow_losses.dump_items`.
- **Owned by:** `module/export_scanners/inventory-scanner.lua`, `module/export_scanners/entity-scanner.lua`, `module/export_scanners/entity-handlers.lua`, `module/utils/ghost-settings.lua`, `module/core/deserializer.lua`, `module/import_phases/entity_creation.lua`, `module/core/import-completion.lua`.
- **Pinned by:** `tests/lua/inventory-scanner-kinds.lua`, `tests/lua/cargo-integrity.lua`, `tests/lua/furnace-recipe-restore.lua`, `tests/lua/transfer-asteroids.lua`, `tests/lua/placed-elsewhere.lua`, `tests/lab-gallery/item-roundtrip.mjs`, `tests/lab-gallery/item-loss.mjs`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Creatures never travel (corpses/remains do); unplaceable dump-slot surplus is dropped and logged.

---

## 9. Tiles, Foundation & Hidden Layers

- **Engine quirk:** Tiles retain up to two hidden layers (`hidden_tile`, `double_hidden_tile`), but laying tiles sequentially drops concrete/landfill under foundation and keeps at most one hidden layer. `set_hidden_tile` does not add platform weight (only laying actual foundation adds 200). Starter packs add extra floor around the hub, and surface conditions block planet-only buildings during import.
- **Our trick:**
  - **Two-pass restore + hidden-layer writes:** `TileScanner.scan_surface` captures non-empty tiles plus `under` (`hidden_tile`) and `below` (`double_hidden_tile`). `ImportPipeline.queue` wipes starter floor to `empty-space` and temporarily sets `surface.ignore_surface_conditions = true`. `TileRestoration.process` generates chunks (`CHUNKS_PER_CALLBACK = 32`), lays foundation/underlying tiles first (establishing real weight), then overlays, then calls `set_hidden_tile`/`set_double_hidden_tile`.
  - **Weight, hidden-tile & condition gates:** `TransferValidation` checks generated chunks, tile counts, non-foundation `under`, and all `below` tiles; `EntityFlags` verifies `platform.weight` and `damaged_tiles`. `ImportCompletion.restore_surface_conditions` restores and validates the source `ignore_surface_conditions` boolean before approval.
- **Owned by:** `module/export_scanners/tile_scanner.lua`, `module/import_phases/tile_restoration.lua`, `module/core/import-pipeline.lua`, `module/core/import-completion.lua`, `module/validators/transfer-validation.lua`, `module/validators/entity-flags.lua`.
- **Pinned by:** `tests/lua/tile-scanner.lua`, `tests/lua/tile-batching.lua`, `tests/lua/tile-chunk-generation.lua`, `tests/lua/import-setup-cleanup.lua`, `tests/lua/lock-holds-ship.lua`, `tests/lab-gallery/state-cases.lua` + `ghost-fault.lua`.
- **Known limits:** Script-placed foundation in `double_hidden_tile` gets no weight from `set_double_hidden_tile` and is refused by the weight check.

---

## 10. Positions, Precision & Entities

- **Engine quirk:** Factorio stores coordinates in `1/256`-tile steps (2-decimal rounding shifts 156/256 steps). Native JSON/`%.17g` rounds ~15% of 53-bit doubles. Trains snap to rails (up to `14/256` tile off). Assigning an occupied `name_tag` silently steals it from another surface. New labs/radars/roboports/locomotives/train-stops spawn with random `backer_name`s. `entity.active` conflates `disabled_by_script` with `disabled_by_control_behavior`.
- **Our trick:**
  - **Exact `1/256` positions & `%a` floats:** Raw coordinates are exported and verified to `0` error on `1/256` grid (`0.25` tile tolerance for `ROLLING_STOCK` on rails). Colliding ground items spawn via `find_non_colliding_position` then `teleport` to the exact coordinate. Sensitive IEEE-754 doubles (craft progress, lab science progress, temperatures, EEI power) travel as `string.format("%a", ...)`.
  - **Name tags & random names:** `Deserializer.restore_entity_state` refuses to overwrite occupied `game.get_entity_by_tag(tag)`, and `EntityFlags.check_tag` blocks transfer on collision. `backer_name` is serialized, restored, and verified.
  - **`disabled_by_script` separation:** `GameUtils.script_enabled` checks `entity.is_updatable == true and entity.disabled_by_script == false`, keeping circuit-disabled machines distinct from script-disabled ones. `core/transfer-refusal.lua` refuses flying, unnamed, or non-`player`-force platforms before locking.
- **Owned by:** `module/export_scanners/entity-scanner.lua`, `module/import_phases/entity_creation.lua`, `module/core/deserializer.lua`, `module/utils/game-utils.lua`, `module/validators/entity-flags.lua`, `module/import_phases/active_state_restoration.lua`, `module/core/transfer-refusal.lua`.
- **Pinned by:** `tests/lua/exact-positions.lua`, `tests/lua/placed-elsewhere.lua`, `tests/lua/cargo-integrity.lua`, `tests/lua/script-state-capture.lua`, `tests/lua/selection-lab-script-state.lua`, `tests/lua/transfer-refusal.lua`, `tests/lab-gallery/name-tags.mjs`, `tests/lab-gallery/reference.mjs`.
- **Known limits:** Wagons on rails may shift up to 0.25 tiles; `last_user` is omitted if the builder never joined the destination server.

---

## 11. Locks, Holds, Pause, Schedule Wait & Passengers

- **Engine quirk:** Freezing entities does not stop the hub from upgrading/removing/shipping cargo or an unpaused ship from departing its stop. Pausing/unpausing resets schedule wait timers and fires `on_space_platform_changed_state`. Ascending cargo pods can land on a locked source. Deleting a platform with aboard characters strands passengers. Server restarts or restored old saves can resurrect a retired source copy.
- **Our trick:**
  - **Source lock & pod draining:** `SurfaceLock.lock_platform` drains local pods into reserved hub slots, turns back ascending pods, disables hub logistic points, closes `hub_main` with `set_bar(1)` (reopening only during hub scan), hides surface/platform, freezes entities (beacons last), and pauses the platform. If the hub builds a planned entity/tile mid-export, `ExportPipeline.read_again` rescans at `2x` speed until it fits in 1 tick.
  - **Destination hold & activation order:** `ImportCompletion.run_phase2` validates, runs `ActiveStateRestoration.restore`, stages `DestinationHold.stage`, and schedules `CircuitMemory` in one callback. `DestinationHold.go_live` activates in strict order: record lineage & passenger arrivals → rewrite `stored_energy` → `restore_active_states` → restart hub deliveries → rewrite `burner_heat` & `temperatures` → unhide → restore `paused` / route → restore `ShipWait` → write `destination_live` receipt.
  - **Schedule wait inactivity:** `ShipWait.read` records elapsed inactivity (`game.tick - schedule.tick_of_last_activity`); `SurfaceLock.restore_pause` suppresses false arrival events via `is_releasing`, and `ShipWait.restore` writes `tick_of_last_activity` *after* unpausing.
  - **Passenger transit & startup recovery:** `PassengerTransit` parks players on hidden `surfexp_passenger_hold`, sends `connect_to_server` only after `source_deleted`, and restores gear on rollback; every delete requires verified-empty `Gateway.evacuate_passengers`. On startup, `SourceRecovery.startup()` locks all platforms (`source_recovery_ready = false`) until controller lineage reconciliation completes (`normal` unlock, quarantine, or `save_game` adoption).
- **Owned by:** `module/utils/surface-lock.lua`, `module/core/destination-hold.lua`, `module/core/import-completion.lua`, `module/utils/ship-wait.lua`, `module/utils/platform-schedule.lua`, `module/core/passenger-transit.lua`, `module/core/passenger-arrival.lua`, `module/core/gateway.lua`, `module/core/source-recovery.lua`, `module/control.lua`.
- **Pinned by:** `tests/lua/lock-holds-ship.lua`, `tests/lua/lock-stops-halfway.lua`, `tests/lua/source-lock-state.lua`, `tests/lua/source-recovery.lua`, `tests/lua/destination-transfer-gate.lua`, `tests/lua/platform-lineage.lua`, `tests/lua/gateway-evacuation.lua`, `tests/lua/passenger-transit.lua`, `tests/lua/passenger-arrival.lua`, `tests/lua/source-delete-gate.lua`, `tests/lab-gallery/recovery.lua`, `tests/lab-gallery/transfer-ownership.mjs`.
- **Known limits:** Factorio's Lua API cannot write "time passed" wait conditions (only inactivity `tick_of_last_activity` is preserved); `SourceRecovery.begin` refuses rosters `> 500` platforms; passenger gear carry auto-disables if `player_sync`/`inventory_sync` interfaces exist.
