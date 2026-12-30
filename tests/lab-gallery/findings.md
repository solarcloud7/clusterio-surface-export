# Transfer investigations

These findings describe specific Factorio 2.1.25 experiments. Use the matching
run in `ci-artifacts/verify-*/verification.json` for current evidence. On a fresh checkout,
the CI artifact `gallery-evidence-reference` contains the observations when available.

## What the same-save reader missed

Offline replay used `verify-lMlO6I` at `97da526d` and `verify-zOLWBD` at
`0811fe91`. The [retained excerpts](reference-witnesses.json) come from the
second run's decoded `reference/original.jsonl` (raw SHA-256
`e0df567c9f5cf164aa45d6b5d1030e205177d64512267be5b56bb9971da1bee6`).
The [controls](reference-coverage.test.mjs) exercise the same reconciliation
as the Gallery reference runner.

Both originals had all 371,880 expected direct attribute paths. The cryogenic
plant at (174.5, −1.5) read zero crafting progress on both original and arrival.
Removing that reading from both copies in memory left both fixture checks
passing and the path invisible to the pairwise comparison. Checking each
copy independently identified exactly that omitted attribute in each world.

The full 2.1.25 runtime API marks three SignalID members as required that
were absent in every one of the twelve unmodified samples.

| Parent | Absent member | Recorded children |
|---|---|---:|
| Decider at (62.5, 27), `parameters.outputs[1]` | `signal` | 2 |
| Speaker at (202.5, 82.5), `alert_parameters` | `icon_signal_id` | 3 |
| Same speaker, `parameters` | `volume_signal_id` | 4 |

Those counts agree with the keys enumerated. Neither historical run recorded
direct access. All three missing members remain unresolved in those runs.

### Direct signal measurements

In `verify-SX4o5I`, [Gallery](reference-capture.lua) read each field directly
and enumerated the same parent table. Both original worlds on both readings,
the resident and the arrival returned nil and omitted all three keys. On the
released disposable arrival the [controls](signal-controls.mjs) assigned
virtual signals A, B and C respectively. Direct access, enumeration and the
ordinary observer agreed with both speaker switches off and again with them
on. Clearing the selections restored nil and absent keys with the switches
on and again with them off. See `reference/signals.json` and the narrow
[original and configured excerpts](signal-witnesses.json). The configured
signals did not cross a transfer.

Coverage records a required signal as `confirmedUnset` only for the exact
probed field on the matching entity when direct access succeeded with nil
and the enumeration agrees. A missing or failed probe leaves the absent
member unresolved. The API pin and requirement count are unchanged.
The first attempt, `verify-L474fA`, stopped before configuration when
Gallery found copper ore in the slot that originally held copper bacteria.
The later run passed that check. The bacteria had run out of time. They had
711 ticks left in the last source reading, and the food beside them aged 733
before the arrival was read. [checkItems](reference-controls.mjs) now accepts ore
only with that proof. It limits the ageing to the game time between the two
resident readings, 1169 ticks in that run, so a smaller uniform error would pass.

### Configured signal transfer

In `verify-6DKok0` the speaker and decider selections were stable across
two samples per world. Both speaker switches were on. After release,
Gallery measured the arrival and resident together at destination tick
63291358, before any deliberate changes to the arrival.

| Setting | Original | Arrival | Resident before | Resident after |
|---|---|---|---|---|
| Decider output | A | A | D | D |
| Speaker alert icon | B | B | E | E |
| Speaker volume signal | C | **unset** | F | F |
| Volume controlled by signal | on | **off** | on | on |
| Show alert | on | on | on | on |

All six selections were virtual signals. The arriving speaker at
(202.5, 82.5) returned nil for `parameters.volume_signal_id`. Enumeration
and the raw capture agreed. The resident retained its original speaker and
decider units. Neither world's two pre-transfer readings showed a change to
these settings. See `reference/signal-transfer.json`, `original-vs-arrival.json`
and `twin-vs-reference.json`. The production validator reported success in
`import.json`. The [Gallery assertion](signal-controls.mjs) failed after
`ownership.json` confirmed source deletion and destination release.

The pinned API puts the volume settings on `LuaEntity.parameters`. The
[speaker handler](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/entity-handlers.lua) (`EntityHandlers["programmable-speaker"]`)
reads only the entity's alert settings. The
[speaker parameter scan](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/connection-scanner.lua) (`extract_control_behavior`)
and [restore](../../docker/seed-data/external_plugins/surface_export/module/core/deserializer.lua) (`restore_control_behavior`)
use the control behavior. The first experiment did not measure the intermediate
payload. The following trace isolates the omission.

### Speaker export and source deletion

Run `verify-N3150K` repeated the configured transfer with read-only observations
in the disposable module. Keep the worlds' tick counters separate. Both initial readings of each world agreed on the five speaker and
decider settings above. The arrival and resident reproduced the same outcomes.

* **Source** — `reference/speaker-source.jsonl`. At tick 63292006 speaker
  45937 returned C and true. After the entity handler, `specific_data` held
  alert settings and energy only. `get_control_behavior()` returned nil.
  The [control scanner](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/connection-scanner.lua) (`extract_control_behavior`)
  returned early. The complete scanner record omitted both volume fields.
  That record matched the pre-encoding, encoded and decoded records. The
  encoded document contained the alert key but neither volume key. Immediately
  before deletion the source still returned C and true at tick 63292233.
* **Destination** — `reference/speaker-destination.jsonl`. Speaker 125940
  began with nil and false. Restoring the entity restored icon B. The volume
  fields remained nil and false through validation at tick 63290959, hold
  verification and activation. The resident kept F and true.
* **Why the transfer proceeded** — Both [entity checks](../../docker/seed-data/external_plugins/surface_export/module/validators/entity-flags.lua) (`check`)
  skipped this untagged speaker. Its verification entry was absent. The
  [aggregate comparison](../../docker/seed-data/external_plugins/surface_export/module/validators/transfer-validation.lua) (`validate_import`)
  matched items, fluids and tiles. The [additional checks](../../docker/seed-data/external_plugins/surface_export/module/core/import-completion.lua) (`run_phase2`)
  also passed. The [controller](../../docker/seed-data/external_plugins/surface_export/lib/transfers/transfer-orchestrator.ts) (`handleTransferValidationMeasured`)
  took the success branch, verified the [hold](../../docker/seed-data/external_plugins/surface_export/module/core/destination-hold.lua) (`DestinationHold.verify`)
  and [requested deletion](../../docker/seed-data/external_plugins/surface_export/lib/transfers/transfer-orchestrator.ts) (`handleValidationSuccess`)
  after checking lineage. These checks did not compare speaker settings.
  `import.json` records success and `ownership.json` confirms deletion and release.
  Gallery failed afterward with `arrival volume_signal_id cleared`.

The probe is [removed](#removed-trials). Gallery compares both speakers' signals
on every reference run. The later wired experiment below tested a speaker with a control behavior.

### Circuit-driven speaker volume and reload

After the playback fixes in `e97044c9` and `9d8fccdb`, Gallery run
`verify-1G7JZW` connected each speaker to its own constant combinator on
the collision pair. The separate fresh pair kept its unwired speaker.
Both games ran Factorio 2.1.25. The [circuit readings](speaker-circuit.lua)
and [checks](speaker-circuit.mjs) use a separate trigger T and keep the
unselected signal at 97. The selected signal was C on the incoming platform
and F on the resident. The trigger responded at a constant input of 20 and
remained fulfilled with volume input zero. After saving, both inputs were
changed to 11 with the trigger off. Loading the named destination save restored
37 and 63 with both triggers on, before any further driver writes.

The [removed](#removed-trials) full client check loaded copies of four server
saves with the test observation mod. It measured the output of the game
with the listener at each speaker. Each cell below is the RMS level in
a 300 ms window during the triggered alarm. Lower means quieter.

| Platform | 90 | 20 | 0 | 20 | 90 |
|---|---:|---:|---:|---:|---:|
| Source | 0.162 | 0.044 | 0.008 | 0.049 | 0.230 |
| Arrival | 0.172 | 0.049 | 0.008 | 0.041 | 0.232 |
| Arrival after reload | 0.174 | 0.035 | 0.008 | 0.045 | 0.210 |
| Resident before | 0.219 | 0.043 | 0.008 | 0.052 | 0.235 |
| Resident after | 0.210 | 0.045 | 0.007 | 0.045 | 0.274 |
| Resident after reload | 0.247 | 0.033 | 0.007 | 0.031 | 0.243 |

The largest pre-trigger background reading was 0.0093. Every speaker
responded to its selected signal before transfer, after transfer and after
reload. The repeated readings vary. This establishes the level response for
one alarm, local playback, red wire and this save. It leaves exact gain,
other instruments and connected multiplayer audio untested. See
`reference/collision/delivery/{ownership,speaker-circuit,speaker-audio}.json`
under the run directory.

### Remaining limits

The original had 43,738 unknown readings. Of these, 13,128 failed item reads
had a negative capability flag. They remain unknown. The two missing statistics
class names account for four readings and the invalid logistic network for 46.
The method name and return-type screen identified 174 query candidates without
a result path on encountered classes. Their relevance and safety require review.
The 24 observed transport lines were empty, 24 ghost inventory queries returned
nil and the two real machines that reported progress were idle. These readings
cannot establish preservation of moving cargo, ghost contents or an active craft.
Coverage of these snapshots cannot establish safety before source deletion.

## Removed trials

Verification never ran the speaker, inserter hand, inserter filter, burner and
surface condition trials. They were removed on 2026-12-22. Their code is in commit
`f3eacde7` as `tests/lab-gallery/*-trace.{lua,mjs}`. The measurements in this file remain.

The Gallery platform took over the inserter filter settings and the rounds in a held
magazine. The reference run already checked the speaker signals. Nothing in the game now
measures the fuel a burner inserter spends extending its arm, placement under surface
conditions, or magazines exchanged between two hands. The owner accepted the first, ruled
that placement is a separate game rule, and agreed to leave out the exchange.

Removed later, and last in commit [`bc0b6b99`](https://github.com/solarcloud7/clusterio-surface-export/tree/bc0b6b99df1c14e65dc1aac96b6313c032273766/):

- the full client sound measurement, `tests/lab-gallery/speaker-audio.mjs`
- the number and crafting experiments, `engine-observations.*` and `crafting-observation.lua` beside it
- the [planet experiments](#locked-and-hidden-planets), `tools/tests/testkit/client/planet-stops.lua`

Nothing now measures how loud a speaker is. Its settings and signals are still compared.

## Removed self-tests

The plugin's built-in self-tests were removed on 2026-12-22 and 2026-12-23. Their code is in commit
`b4000bda` as `module/interfaces/remote/*-selftest.lua`. Checks that need no game moved to
`tests/lua`. These readings were measured on Factorio 2.1.11 and not repeated on 2.1.25:

- `disconnect_from` without an origin removes only a player-origin copper wire. A
  script-origin wire stays until `origin=script` is passed.
- A script cannot create a radars-origin copper wire. `connect_to` throws.
- The export records a wire but not its origin, so a script-origin wire arrives as
  player-origin.
- `import_stack` returns 0 even when the text changes the item's type, -1 when it drops
  unknown entities, and 1 when it writes nothing.
- Any member of a fluid segment reads the whole segment's total. Segment getters throw on a
  box without a segment. Plasma writes stop at the box's capacity.
- `game.delete_surface` only queues the deletion. A check in the same tick still sees the surface.

## Occupied inserter hands

Each inserter should arrive with its own stack and the same ammunition.
The resident should keep its original stacks. Unknown or unequal required
state should prevent source deletion.

### Transfer protection

The [stack capture](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/inventory-scanner.lua) (`extract_inserter_held_item`)
and [placement](../../docker/seed-data/external_plugins/surface_export/module/import_phases/active_state_restoration.lua) (`restore_inserter_held`)
paths now use the inventory item routines. A transfer carries
[a separate reading for each hand](../../docker/seed-data/external_plugins/surface_export/module/validators/inserter-hand.lua).
An empty hand requires a valid stack reporting false for occupancy.
Missing readings and mismatches prevent approval.

In the focused Gallery run `hands-ONOqxf` the arrival kept 7 and 3 rounds.
Changing the first magazine back to 10, exchanging the two full magazines
and failing a destination ammunition read each passed the 12/12 item count
and failed entity validation. Only the failed read reported unavailable
measurement. Each refusal left the original intact and unlocked, the
destination copy absent and the resident unchanged.

The trial is [removed](#removed-trials). The Gallery platform now carries a stopped
inserter holding a rare magazine with 7 rounds. It must arrive that way, and
refilling it on the copy must refuse the transfer. An additional case in the
trial kept different durability on two normal repair packs. These checks cover stationary scripted hands. Food in
a hand is covered under [Items with their own contents](#items-with-their-own-contents).

### Original failures

On Factorio 2.1.25 at `dddeec59` with local Gallery probes, the two
script-disabled electric inserters at (4.5, −1.5) and (4.5, 1.5) held
one rare firearm magazine and one normal piercing magazine respectively.
Each case used a fresh pair of starter platforms on the same-save hosts.
Both originals were stable before transfer. The source still held its
original stacks immediately before deletion. Each resident was unchanged
when read on the same tick as its arrival.

| Case | Original | Immediately restored | At validation and after release | Validation | Source |
|---|---|---|---|---|---|
| Full control | Firearm 10, piercing 10 | Firearm 10, piercing 10 | Firearm 10, piercing 10 | Passed | Deleted |
| Partially spent | Firearm 7, piercing 3 | Firearm 10, piercing 10 | Firearm 10, piercing 10 | Passed | Deleted |
| Deliberate swap | Firearm 10, piercing 10 | Firearm 10, piercing 10 | Piercing 10, firearm 10 | Passed | Deleted |

In `hands-wUq1F0`, transfer 154 gained ten rounds without any injected
fault. The live hands still read 7 and 3 beside the first
[serialized records](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/inventory-scanner.lua) (`extract_inserter_held_item`).
Those records, the encoded document and decoded held items contained only
name, count and quality. Both magazines were full immediately after
[restoration](../../docker/seed-data/external_plugins/surface_export/module/import_phases/active_state_restoration.lua) (`restore_inserter_held`).

In transfer 155 only, the disposable probe used `swap_stack` after correct
restoration and before validation. Both wrong hands persisted through the
hold and release. This demonstrates a missed fault. It does not show that
normal transfer spontaneously swaps hands.

All three [destination counts](../../docker/seed-data/external_plugins/surface_export/module/validators/transfer-validation.lua) (`validate_import`)
matched by item and quality, 12/12 including ten foundation items. Each
inserter's separate verification record covered only its two lane flags.
The [held capacity fixture](manifest.json) overstated what those
aggregate checks establish about individual hands. Moving arms, natural
pickup, stacks larger than one, other metadata and force differences
remain untested by these trials.

The original focused run retained all three
trials and failed the separate copper-bacteria witness. In `hands-hSCx5G`
the source chest already changed from bacteria to ore between ticks
63292132 and 63292951, spanning its measured spoil tick 63292589 before
transfer. This does not establish when the arrival changed in other runs.

## Configured inserter filters

### Transfer protection

The scanner and setter now preserve omitted quality, explicit quality and
the comparison operator. The [validator](../../docker/seed-data/external_plugins/surface_export/module/validators/ship-settings.lua)
reads them, like every other setting and wire, from the game's own blueprint
of the original and compares the copy's. Update both servers before
transferring inserters. Schema 2.9 includes this evidence alongside the
hand readings. Older transfers with inserters lack the required proof.

A blueprint leaves out machines marked for removal, so the validator reads their filters,
circuit settings and wires directly. A direct reading also holds live values. In Gallery run
`verify-6sbRu6` a marked belt wired to the hub refused a healthy ship, because the copy's hub
is empty until just before the check and `circuit_condition.fulfilled` was still false there.

In focused Gallery run `filters-htl0pd` the fresh feed produced the same
deliveries on the arrival and resident as on both originals. All three
filters stayed unchanged from restoration through release. The deletion
receipt matched the original and its surface was gone.

| Disposable fault | Gate that refused | Observation |
|---|---|---|
| Changed any-quality to normal-only after correct restoration | Destination | Slot 1 quality differed |
| Failed the read of occupied slot 1 after correct restoration | Destination | Measurement unavailable |
| Failed the scanner read of empty slot 5 | Source | Export stopped before encoding |

Both destination refusals still counted 28/28 items. All three refusals
left the original intact and unlocked, its resident counterpart unchanged,
no incoming copy and no deletion receipt. The probe leaves production
verdicts untouched.

The trial is [removed](#removed-trials). It used one whitelist entry on each of
three electric inserters and measured what they moved. The Gallery platform now
carries a blacklist with an empty slot, any quality and a quality inequality. All
must arrive unchanged, and one changed quality must refuse the transfer. What such
an inserter moves after arrival has not been measured. For circuit-driven filters see [below](#loader-splitter-and-asteroid-collector-filters).

### Original failures

At `e87f2140` the previous reference inserter had filtering disabled and five
empty slots. In local Gallery run `filters-mMSfnT` the probe
created a powered starter platform over Nauvis in each world. Each arm had
one iron-plate whitelist entry in slot 1. Each input had one plate of each
quality and one normal copper plate. Both originals gave the same results
before transfer. After release the probe added the same batch to both
platforms on one tick without resetting the filters or clearing the chests.

| Slot on source | Both originals and untouched resident moved | Arrival moved from fresh batch |
|---|---|---|
| Quality omitted | All five grades of iron | Normal iron only |
| Normal, = | Normal iron only | Normal iron only |
| Rare, = | Rare iron only | Normal iron only |

No arm moved copper. The rare arm also delivered its previously rejected
normal plate by the first arrival reading. This tripped the initial
unchanged-chest assertion. A later replay accounted for that plate separately
and checked every item in both batches. The original run remains failed. No transfer fault was injected.

In `reference/filters-source.jsonl`, beside the live reads of nil, string
`normal` and string `rare`, the [scanner](../../docker/seed-data/external_plugins/surface_export/module/export_scanners/connection-scanner.lua) (`extract_entity_filters`)
wrote normal for all three. It looks for a quality object's name and
defaults to normal. Encoding and decoding preserved the scanner output.
The [setter](../../docker/seed-data/external_plugins/surface_export/module/core/deserializer.lua) (`restore_slot_filters`)
also defaults absent quality to normal, but received explicit normal here.

In `reference/filters-destination.jsonl` all three read normal equality
before validation, during hold and at release. Verification recorded the
two pickup lanes and hand per arm, with no expected slots. Validation
passed with matching counts by quality (28/28 including ten foundation
items). `reference/filters.json` records the deletion receipt, absent source
surface and matching live arrival. The loss affects routing even when all
items survive. Other modes, multiple occupied slots, inequalities, circuit
control and failed reads remain open.

## Burner inserter fuel after release

The empty burner inserter at (118.5, 54.5) should arrive ready at pickup
with its remaining fuel. The resident should keep its own state. In Gallery
`verify-uPX9XR` on Factorio 2.1.25 both originals had 483,440 J of wood
remaining, 2,560 J of heat and a hand one tile north. The source stayed
there through the last read before deletion. The resident remained there.

The payload retained 483,440 J through encoding and decoding. At creation
the new hand was only 0.69921875 tiles north. The fuel and heat were restored
in that tick. The hand stayed short through validation, hold and release
(destination tick 63,291,072). Starting one tick later the arm extended and
used 1,750 J each tick for eight ticks. It reached pickup with 469,440 J and
stayed there through release +120 and the later arrival read. Heat stayed
at 2,560 J. No item was held and the spare fuel slot was empty.

On an empty surface a fresh inserter given the same charge reproduced the
motion and fuel use without a transfer. Disabling a second arm for 100 ticks
delayed both by 100 ticks. A third stayed disabled and spent nothing.
Recharging and reactivating the first arm at pickup cost nothing further.
This supports repeated extension as the cost. Comparing remaining fuel at
validation alone would miss it. Preservation of the arm state is unresolved.
This case does not establish the cost for a moving or loaded arm.

The trial is [removed](#removed-trials). See `reference/burner-comparison.json` in
that run. The clocks are local to each world. The owner accepted this cost on
2026-12-22.

## Surface conditions and blueprint placement

The trial is [removed](#removed-trials). It checked the same empty foundation at
(19.5, 4.5) on both originals, the resident and the released arrival. The blueprint
used normal mode. Each temporary ghost is read back and removed in the
same tick. The owner clarified on 2026-12-21 that permission to place a
new entity is a separate game rule. Preserve what was already installed,
including by a mod, and leave the resident intact. Record the placement
difference without requiring an exemption. The transfer itself uses only
read probes, including the first destination hold verification before
[source deletion](../../docker/seed-data/external_plugins/surface_export/lib/transfers/transfer-orchestrator.ts) (`handleValidationSuccess`).

On Factorio 2.1.25 the burner inserter requires pressure of at least 10.
Both original platforms read 0 and ignored surface conditions. Both
accepted the burner blueprint. The held copy enforced surface conditions
and rejected the blueprint placement check. Validation passed and the
source was deleted. The released copy produced no burner ghost. The
resident still produced one. Switching the flag on each platform after
release reversed the outcome and switching it back restored the baseline.
The electric inserter blueprint worked throughout. The script placement
check stayed true even on the restricted copy.

See `reference/surface-{source,destination}.jsonl` and
`reference/surface-comparison.json`. This measures placing a ghost in
one special save. Completion of construction and recipe execution are untested.

### The setting itself comes along

On 2026-12-26 the owner decided that an arriving ship gets back the setting it had on the
source. This replaces the ruling to leave the difference alone. The import switches surface
conditions off on the new platform, builds the ship and then writes the original value. A
transfer refuses the copy when the value does not read back. A restored ship reports it.

Two transfers of the reference ship on separate disposable servers, Factorio 2.1.25: in one
the source ignored surface conditions, in the other they applied. Each arrival read the same
as its source, so the Gallery no longer lists `LuaSurface.ignore_surface_conditions` as
different. Placing a new machine on the arrival was not tried again.

### Starter platforms and already installed hardware

At the commit that banked the fixture, `f9e994e7`, the generator in
`tests/instruments/one-of-each/build-staging.mjs` names the platform on
line 24 and explicitly sets `s.ignore_surface_conditions=true` on line 309.
The archived August 16 save has the exemption on this fixture and the
omnibus. The omnibus already had it on July 22. How that platform got
the exemption remains unknown. These readings were taken on 2.1.25.

A ship census and two extra disposable transfers followed. In `verify-l5D65J`, test-v3 and The COMMON man 2.5 enforced surface checks
on both sides. The omnibus arrived with checks enabled and both burners
present. Fresh player-force platforms over Nauvis started with a standard
starter pack. The first pair had no additional machinery. In the second
pair a script added a burner and two chests without changing the rules.
At pressure zero all four originals and both released copies rejected
the burner blueprint and accepted the electric inserter blueprint.

The installed burner delivered a plate on each original. The transferred
burner retained its settings and delivered another plate, as did the
resident. The arrival had about 12,900.05 J less fuel and 1,099.95 J less
stored heat. After the second delivery heat matched and the full 14,000 J
difference was in fuel. The same deficit occurs with ordinary surface
checks enabled. The earlier [arm trace](#burner-inserter-fuel-after-release)
measured the movement on a different fixture. These controls use the
runtime starter-pack API and scripted placement. They do not establish
every player launch path or the behavior of other mods.

## Name tags

At `4e1ea13e` the arrival kept both labels while the existing platform lost
them. Assigning one tag to two walls cleared it on the first wall. At `804c8793`
the unchanged pair refused the collision and kept both original owners. With
distinct labels on the resident, both platforms kept their labels after transfer.
The [same-save case](reference.mjs) reads each wall and loader, checks ownership
and compares platform and surface identities. It does not exercise a later reload.

## Ghost requests

A ghost can arrive with no requests. [Gallery](state-cases.mjs) clears one
ghost’s requests at a time before validation. At `804c8793` both transfers
refused, the sources unlocked with requests intact and the copies were discarded.
Compare `negative/gallery.log` with the [post-release controls](reference-controls.mjs).
Changing an already released copy tests detection only.

## Hub deliveries to Nauvis

**Treat zero-count construction requests as meaningful state.** At `81728348`
the hub kept all 100 normal refined concrete before transfer and sent all 100
to Nauvis after transfer. Recreating just the automatic zero for that item
on the transferred hub kept all 100 aboard again. The pad received 100 stone
bricks in every 3,600-tick window. [Genhis explains the planet delivery rule
on the Factorio forum](https://forums.factorio.com/viewtopic.php?t=122929#p645954).

The [Gallery delivery test](hub-delivery.mjs) uses [live inventory readings](hub-delivery.lua)
and checks that omitting either automatic zero refuses the transfer, unlocks
the original and discards the copy. See `reference/collision/delivery/` in the
Gallery evidence. This measures a stationary platform above Nauvis. The delivery
experiment covers refined concrete, while the assembling machine check covers refusal.

One raw difference remains. The saved zeros reported `request_from="all"`.
Factorio omitted this field on the recreated zeros. In a follow-up on 2.1.25,
renewing both construction orders on the resident and transferred platforms
produced a minimum of 1 and `request_from="all"` on both. Canceling the orders
left both hubs at zero with the field absent. This does not establish behavior
for other routing settings.

An offline 2.1.25 trial on 2026-12-22 moved the reference hub by script along
`nauvis-vulcanus` and back. Zeros with and without `request_from` were both gone at
the first reading after departure and did not return. Each left an empty slot,
which `get_slot` returns as a table with no members. The engine drops empty slots
at the end of the section and keeps those in front of a remaining request.

On 2026-12-23 a transferred ship had a zero that its original did not (`verify-MpRDDV`). A splitter was marked
for removal and another one planned, which the game does not request. The copy had the plan before the mark, so
its hub asked for one and then dropped to zero, after the check. Switching the hub's automatic requests off and
on clears that and leaves requests set by hand alone, measured offline. The import now does so once everything
is back. It would also drop the zeros the original had, so a ship that has some can still arrive with one more.

In the opposite order the original has the zero: the part is planned first and the other splitter marked later.
Its copy still asked for the part when it was compared, one update before the zero, so a healthy ship was
refused on every attempt (`verify-0YMpFU`, "Missing zero construction request: splitter/normal"). Such a request
now counts as the zero, and the same ship arrived complete (`verify-kCgZyT`). The suite keeps the first order. A unit
test covers this one.

## Hub requests set by hand

Owner decision, 2026-12-22: **"Record and fix both"**, accepting this proposal.
Requests set by hand keep everything, including order, `request_from` and minimum
delivery size. Automatic requests keep item, quality and amount. Their order, and
`request_from` on zero requests, need not match.

Real transfers of the [temporary Gallery platform](state-cases.lua) at `0d506571`
reproduced two faults. A platform that had visited Vulcanus was refused with
"incomplete construction request", because the reader treated an emptied slot as a
failed read (`verify-AfcbvE`). With that corrected, the transfer passed and deleted
the original while a hand-set request lost `request_from="all"` and a minimum
delivery of 50 (`verify-1DjPKd`). The scanner never recorded either field.

The [request check](../../docker/seed-data/external_plugins/surface_export/module/validators/logistic-requests.lua)
now reads every entity's hand-set sections on the source and compares them on
arrival. The platform is moved by script, not flown with thrusters.

## Named lists shared by a world

Owner decisions, 2026-12-22: **"Use destination's list"**, for a list name the destination
already has with other contents, and **"Match what factorio does!"**, for how this project
decides what a transfer should do.

A named group of requests or signals is one list. Everything of the same force that uses the
name shares it: the hub, constant combinators and their ghosts. Only the multiplier and the
on/off state belong to each user. An offline 2.1.25 trial on 2026-12-22 measured what the game
does with a name that is already in use:

| Action | Existing list with other contents | New name |
|---|---|---|
| Blueprint paste, as a ghost or over a built combinator | Joined, unchanged | Created with the blueprint's contents |
| `LuaEntity.clone` or `clone_area` into another force | Joined, unchanged | Created with the original's contents |
| Writing a slot after joining, as the import did | **Changed for every user** | |

A real Gallery transfer at `482f09ba` then passed, deleted the original and changed the
destination's list from 8,765 wood to the ship's 4,321. The hub joined that list but the import
wrote the combinator's slots into it, which also made the final check agree.

The import now does what the game does. It writes a list only if the name is new, and only once.
The check compares the name, multiplier and on/off state of every section, and the contents
unless the destination already had the list. The signals of built constant combinators are now
checked as well. A refused import removes the lists it brought, unless another ship or a player
uses them by then. Deleting a list in use leaves each user its contents but clears the name.
Platform schedules have no shared groups. The game accepts a schedule group only on trains.

## Accumulator charge

Owner decision, 2026-12-21: **"we want accumulators to stay at the same power level
before and after"**, and stored energy must keep.

The import copied the exact number when it placed the accumulator. It then left the
accumulator running until release. Factorio does not treat an accumulator as updatable,
so `disabled_by_script` cannot stop one. In an offline 2.1.25 trial on 2026-12-22 it
gained 2,792 J per tick in sunlight with the write in place, and lost 208 J per tick
in the dark to one idle assembling machine. A platform powers everything from one
shared network, so this needs no wiring.

Across 30 earlier reference runs the arrival held 7,300 to 9,250 J more than elapsed
time explains. A real transfer of the [temporary Gallery platform](state-cases.lua)
at `2c00dc72` passed and released its accumulator 49,049 J short, because the copy's
machines filled their own buffers from it (`verify-oCHBpi`). The original in that
test has no sunlight or shared network, so its charge cannot move. The arrival's
charge is worked back to the tick in its release receipt.

The import now writes the charge again in the call that validates the copy, compares
it exactly with a separate source reading, and writes it once more on release. The
[charge check](../../docker/seed-data/external_plugins/surface_export/module/validators/entity-flags.lua)
covers accumulators, turrets, roboports and lightning collectors. Machines only
buffer what they are about to use, so their buffers are restored on placement and
not compared. With the charge restored, a new electric bulk inserter still spent exactly
2,000 J extending its arm after release. An offline trial reproduced that without a
transfer and found no other one-time cost. `held_stack_position` cannot be written, so
the test ship keeps its inserter stopped by script. This is the same movement as in the
[burner inserter finding](#burner-inserter-fuel-after-release).

Four runs of the test ship read 2,108 J short after release. The likely cause is its other
machines, which were still filling their own buffers. In a traced run those buffers lacked
2,109 J one tick before they were full, and the accumulator was released with the exact
charge. Offline, the same machines caused a shortfall that depended on how soon the release
came, and none with more solar panels. The test ship now has enough panels to charge at the
full rate, and reads exact (`verify-XZK157`).

The original also keeps charging or draining between its reading and
its deletion. A refused transfer leaves it at whatever level it has reached.

## Names of labs, radars and roboports

Owner decision, 2026-12-22: keep them. The game gives a lab, locomotive, radar, roboport
or train stop a random name when it is placed, and a player can change it. The export
only carried the names of train stops. A real transfer at `64183fd5` passed and gave a
lab and a radar new random names (`verify-Itausv`).

All five now travel, and a different name on the copy refuses the transfer. Gallery
measures a lab and a radar. A roboport is not on that ship because it cannot be stopped
by script and would refill from the accumulator being measured. In an offline 2.1.25
trial it accepted and returned a new name, but that output was not kept. Locomotives
were not measured.

## Platform names, combinator settings and burner fuel

Owner decisions, 2026-12-22, in the ledger. All three are compared with a separate
source reading before the original is deleted, and any other difference refuses the
transfer.

- **Platform name.** The arrival is numbered only while another platform on the
  destination has its name. If that platform is renamed or deleted during the transfer,
  the transfer is refused and can be started again. Since 2026-12-24 a platform without a
  name is refused before it is locked, and the message asks for a name.
- **Arithmetic combinators.** In an offline 2.1.25 trial, writing the settings back added
  a `first_constant` of 0 when no first signal was set and changed nothing else. Only
  that zero is accepted. Every combinator is compared through the ship's blueprint.
- **Burners.** A real transfer at `4fa2ee8a` passed with two losses (`verify-3NlUaK`).
  A burner inserter that had used up its fuel arrived with wood at 0 J, because a new one
  starts with free wood. A burner generator lost its heat, because it reports electricity
  as its energy and only that was saved. Fusion reactors do the same. Both are fixed. The
  comparison covers the fuel item, what is left of it and the heat. In an offline trial a
  biochamber held 8,889 J without modules, 37,333 J with four productivity modules and
  27,556 J beside a speed beacon. A running efficiency beacon cut it to 1,778 J, and the
  heat did not come back when the beacon stopped. The next section says when it is written.

In the offline trial, ten stopped burner machines kept their fuel and heat for 183 ticks,
so an exact comparison is fair while the copy is held. The 14,000 J a burner inserter
spends extending its arm comes after release and is not part of the comparison.

## Beacons and what machines beside them hold

Owner request, 2026-12-22: "is there an order of the beacons that could fix this loss?"
then "Fix both first". Stopping a beacon lowers what the machines beside it can hold.

- **The loss.** Locking the original stopped its beacons before it was read. In two real
  transfers of a biochamber beside four speed beacons, 46,000 J became 8,889 J, on the
  original after a refusal and on the arrival (`verify-MXyicq`, `verify-XVer1d`). No
  check could see it, because both sides were read after the cut.
- **What a stopped beacon cuts.** Offline, only burner heat and a machine's electric buffer.
  Items, fluids and progress stayed. The buffer refills from the grid. The heat does not.
- **Leaving the beacons on is not enough.** The lock stops generators and reactors, and a
  beacon without power loses its effect. One that stopped while it had its effect has it
  again as soon as it runs, even without power.
- **The order now.** The lock records every machine's heat, stops the beacons last, then
  reads the heat again. Beacons stop one at a time, so a speed beacon that stops before an
  efficiency beacon can cut the heat below the machine's own limit. The first reading is
  what the arrival is compared with. The second only proves nothing changed while locked. The copy's beacons are stopped
  when they are built. They run only while machines are filled and while the heat is
  written and checked. On release, and when a refused original is unlocked, they start
  first and the heat is written again. The same ship then kept 46,000 J in both cases.
- **Ingredients.** Offline, a cryogenic plant beside beacons that had lost their effect took
  114 of its 169 sulfur. The real transfers never lost any, even with a slowed rebuild, so
  this was not seen outside the offline trial. The new order covers it.
- **Not kept.** A machine can hold more heat than an efficiency beacon allows while that
  beacon has no power. The arrival is checked with that heat, but releasing it restarts the
  beacon, which cuts it again. Offline on 2026-12-24 a biochamber with 8,000 J beside such a
  beacon passed the check and went live with 1,778 J. The answer to the release now names the
  machine and its position.

## Loader, splitter and asteroid collector filters

Owner request, 2026-12-22: "Fix both first". A real transfer passed with all three wrong
(`verify-MXyicq`). A loader filter for any quality, rare, or better than uncommon arrived
as normal quality. A splitter filter for better than rare arrived as rare only. A
collector arrived with no filters. The scanner read a quality's name from a value that
already was the name, and nothing saved collector filters. Infinity chests had the same
mistake.

All three are now compared with a separate source reading before the original is deleted.

**Filters set by a circuit.** In an offline 2.1.25 trial on 2026-12-22 the circuit replaced
the filters of an inserter, a loader, a splitter and a collector, and each reads back the
circuit's value. A clock kept switching a loader's filter every eight ticks while the
loader and every combinator were stopped by script, and connecting the wires cleared the
filter for two ticks. Two readings of a good ship can therefore differ. While a circuit
sets the filters of an inserter, loader, splitter or collector, the check leaves out the value.
It compares that the control is on and, since 0.13.0-beta.5, every wire with the machine and
the connector at each end. Before, it only asked for at least one wire. When the control is on
but no wire is connected, the value is compared as well.

Inserters joined this rule on 2026-12-23 (agent call, not an owner ruling). Their check used to
compare the value, so a ship whose circuit reads the hub could have been refused every time.

## Which ships may leave, and what a lock stops

Measured offline in 2.1.25 on 2026-12-24 with the plugin's real modules. The owner decided on
the same day that flying ships and ships of another force are refused before the lock.

**Where a ship is.** `space_location` is set in every parked state seen (`waiting_at_station`,
`paused`, `no_schedule`, `no_path`, `waiting_for_departure`, `waiting_for_starter_pack`) and nil
in every flight state, also when the ship is paused or has no schedule in flight. Flying past a
stop never sets it. Speed is no sign: a ship that had just arrived still read 2.849.

**The old lock let ships leave.** A parked ship with a wait of 60 ticks was locked. When the wait
was over, it left its stop and fell back every other tick, about 94 departures in 186 ticks, and
its schedule went from stop 1 to stop 2. The lock now pauses the ship. The same ships then showed
no state change in 246 ticks, and the unlock gave each its earlier pause state back. Schedules,
interrupts, the current stop and 250 iron plates were the same afterwards.

**What the pause costs.** The time already waited at a stop goes back to 0 (246 ticks before, 0
after the unlock). No way to keep it is known. A ship locked in flight coasts (2.93 to 0.90 in 243
ticks) and then goes on to the same stop. A pause leaves the hub's orders alone.

**Names.** A script can set an empty name or a name with a line break. Both read back unchanged.
Whether a player can enter one in the game's window was not measured.

## Circuit memory

A circuit can remember a value only in the output a combinator had one tick earlier. On
2026-12-22 a real Gallery transfer passed and emptied three of them: a latch of two
deciders, and an arithmetic combinator that adds to itself, holding 37 of a signal and 296
rare wood. Until then the import restored only a decider wired directly to itself.

Now the export reads the output of every combinator in one tick, before it empties any belt.
After release the import clears the settings of every combinator for one tick, while temporary
constant combinators supply the saved outputs. Then the settings return.
Offline, a counter, a two-decider latch, a memory cell, a clock across two combinators, a
selector loop and a loop over every signal all continued one tick behind the original.
Contents that did not belong to the original were gone.

Offline 2.1.25 trials on 2026-12-22 set these rules:

- **Belts.** A script cannot stop a combinator. Two ticks after a belt is emptied, a circuit
  that reads it sees nothing, so a latch can switch while its ship is being saved. A refused
  transfer therefore gives the original the saved outputs back, once its belts are full.
- **Power.** A platform is one power network. Short of power, combinators skip ticks: with half
  of what they needed, 60 counters counted 49 times in 99 ticks. With none they stop and keep
  their last output. A script can fill their buffers, and that lasts for the three ticks needed
  here, so circuits return at once on a ship without power too.
- **Recipes.** An idle machine whose circuit stops naming a recipe drops it within two ticks and
  moves its ingredients to the trash slots, even while a script stops it. In mid-craft it keeps
  both. Turning off its "set recipe" setting keeps both as well. The original's machines
  therefore stop listening before its belts are emptied, and the copy's machines start once
  their circuits are back.
- **Selectors.** One without settings passes its largest input on. Counting into no signal
  keeps it silent.
- **Stopped machines** still report to their circuits, so nothing else has to settle.

## Ghost settings

On 2026-12-22 a real Gallery transfer with the unfixed plugin passed and stripped nine of
ten configured ghosts. An assembling machine lost its recipe. The inserter, loader, splitter and
collector lost their filters, the constant combinator its signals, the decider its
description, the turret its priorities and the display panel its text and icon. Only the
lab's name arrived. With the fix all ten arrived unchanged. Review then found that a ghost of
a tunnel exit became an entrance, because the end of an underground belt is fixed when the
ghost is created. The import now creates it with the saved end, and the test ship has one.

The export now saves the game's own blueprint of each ghost, and the import pastes it onto
the copy in the tick of the final check. Before the original is deleted, the game's
blueprint of the copy is compared field by field with a separate reading of the original.

Offline 2.1.25 trials on 2026-12-22 set these limits:

- **Kinds.** 141 kinds of ghost were copied without a recipe, facing north. Only a storage
  chest differed, by its filter, and chests cannot be built on a platform. The plugin finds
  six kinds, such as elevated rails, only with its larger second box.
- **Recipes, directions and flips.** 32 kinds of machine were copied in all four directions,
  flipped and not, each with a fluid recipe if it has one. All 256 copies matched.
- **Left out of blueprints.** An inserter's two pickup lanes are saved separately.
- **Ghosts on a machine marked for removal.** The game ignores a paste until the machine is
  marked, and cancelling the mark deletes the ghost. Removal orders are restored before ghosts.
- **Placing a machine on a ghost deletes the ghost.** Ghosts are now created after machines.

**Lists left behind by a late refusal (open).** A refusal by the check deletes the named lists
its import created. If the controller refuses later, while the copy is held, the copy is
discarded and the new lists stay on the destination. This is read from the code. The owner was
told that this would be skipped unless someone asks.

## State that only a function reads or sets

Three things are set through functions, and all were lost without a finding until 2026-12-22:

- **Orders to upgrade or remove** a machine, a loose item or the floor. The hub carries one out within
  a tick or two once it has the part or the room, on a paused ship and on a stopped machine too, so
  only orders it cannot carry out stay open. An upgrade and an item order can share a machine. A
  removal order cancels both. An engine clone keeps a removal order and drops an upgrade order and floor
  damage. A transfer moves the ship, so it keeps all three. The copy gets them in the tick of the final check, after its hub is full.
- **Damaged floor.** One write restores the exact damage. The hub asks for 50 repair packs while any
  floor is damaged, so losing the damage also changed what was delivered.
- **Science packs a lab has started.** The lab keeps what is left of each apart from its slots. An
  engine clone keeps it. An upgrade within the lock also replaces a machine whose recipe a circuit
  chooses, and the new one keeps the setting only if it is looked up by its place.

A unit test now fails on a function of these classes that nothing names. It goes by the first word of the
function (get, set, order and so on) and only looks for the name, so it finds forgotten functions. It does
not prove that the ones named are read correctly.

**Settings the list left out until 2026-12-23.** The must-keep list covered five classes, so circuit
settings, burners, equipment, requests and schedules were missing from it without a word. It now counts every
writable setting of those too, and each must arrive unchanged unless the ledger says otherwise. The varied
ship sets the circuit settings from the game's own list, so a setting that a later version adds is tried
without an edit.

Not on the list, and nobody has decided about them: settings of the surface itself such as its solar power or
daylight, which only a script, a mod or the editor changes, and the circuit settings of a rocket silo, which
only a script can place on a platform. An item with its own inventory, which only mods add, arrives with its
contents but not their slots or filters.

## The hub works on a locked ship

Stopping a platform's machines does not stop its hub. Measured on 2.1.25, offline and in real transfers
on 2026-12-23:

- **Upgrades, removals and deliveries to machines.** The hub carries out an order in the tick a part arrives.
  A machine it upgraded after the ship was listed was deleted with the original and never reached the copy
  (`verify-GPn55F`). With its storage closed by the red bar, a hub upgrades and removes nothing, picks up
  nothing and fills no module or ammo request, whatever it holds. The lock now closes the bar and puts it back
  where it was.
- **Building.** A closed hub still places planned entities and tiles. A ship is read again if that happened
  after it was listed, twice as fast each time. Once it fits into one tick, it is listed and read in the same
  one, so the read always ends.
- **Planned parts over existing belts.** A splitter and an underground belt pasted over belts also mark those
  belts for removal. In the same offline trial an open hub swapped both in and a closed one neither. So the
  belts of a locked ship stay while they are read. A script could not make such a plan without the marks: it was
  refused, or the old belt was gone at once. A player placing one by hand was not measured.
- **Two attempts that failed.** Cancelling the orders on belts for the read deletes a ghost planned on the
  same spot, and a refused ship would not get it back. Counting removals as work never ended
  (`verify-8lMhTk`): a hub without room reports a marked floor tile as mined in every tick.
- **Cargo.** A landing pad's request left the locked hub within 14 ticks. In `verify-GPn55F` the planet got
  100 tungsten plates and the same 100 arrived with the ship. The hub's deliveries are now off from the lock
  until the release, on the copy until its cargo is aboard, and a pod still on its way up is turned back. A ship
  whose cargo could still come back is refused for the few seconds that takes.
- **Pods that land on a closed hub.** Nothing is lost. An offline pod with 50 iron plates left them on the floor,
  as it does at a full hub, and the hub took them in once its storage was open again.
- **Repairs.** The hub also keeps repairing machines. The owner accepts a repaired hub.

**Limits.** The red bar was saved only for chests. The hub and the asteroid collector have one too. A
script's insert obeys it, so it is set after the inventory is filled.

## Running crafts, heat and the flight schedule

These were written to the copy but not compared. Measured offline on 2.1.25 on 2026-12-24, with
the plugin's own code in a private copy of the reference save. They are compared since then.

**Heat moves on a locked and on a held ship.** Nothing stops it, and it does not depend on the
ship being paused or hidden. A reactor at 900 degrees with ten pipes between 18 and 45 behaved the
same under the lock and under the hold:

| Ticks | Reactor | First pipe | Last pipe |
|---|---|---|---|
| 0 | 900 | 18 | 45 |
| 126 | 632.8 | 606.8 | 157.8 |
| 247 | 513.7 | 505.0 | 352.9 |

A nearly balanced line of a reactor and 20 pipes still changed by up to 8.16 degrees within 301
ticks. That fell to 0.06 after 2,111 ticks. Only a pipe or reactor without a neighbour kept its
value exactly.

**The export read each machine in its own batch, so heat was saved twice.** A ship with three
reactors at 988 degrees and 396 pipes and exchangers was read over 519 ticks. Its heat, counted in
pipes at one degree, was 46,912.2 before and after. The export saved 47,730.2, and the copy
arrived with that. Now the export reads the whole ship's heat in one tick. The same ship arrived
with 46,912.2.

**The copy is written three times:** when a machine is built, in the tick of the final check, and
when it goes live. A copy that was held for 200 ticks had cooled from 547 to 256 degrees at the
reactor. The release put 547.08834376623429 back.

**Writing a temperature can change its last digit.** The game keeps the heat, not the degrees. In
290,880 writes the largest difference was 1.137e-13 degrees, above 512 degrees. It was never more
than one unit in the last digit, and a second write never changed anything. The check allows that
one digit and nothing else. A fixed limit of 5.7e-14, the largest difference of an earlier and
smaller trial, would refuse a healthy ship with a hot reactor.

**A ghost of a reactor or pipe reads 15 degrees**, also when 300 was written to it, and the built
machine starts at 15. So a ghost counts as a machine without heat. None of the 111 types of
machine that a script could place raised an error when its temperature was read.

**An electric energy interface keeps its output, use and storage exactly** (2,000 random writes
offline). A blueprint lists them, so a ship was refused until the copy got them. Two real transfers with all three
changed were accepted, and the copy gave the same three values.

**A craft keeps its progress and its bonus while a script stops the machine**, also when modules,
beacons and ingredients are added. Only a change of recipe resets both. A circuit may choose
recipes only again after the release. Assembling machines and rocket silos are compared exactly:

- Native JSON changes about 15% of such fractions, and `%.17g` text led back to another number in
  8,748 of 59,520 trials. `%a` text was right in all 59,520, so both values travel as `%a` text.
  What a lab has left of a science pack still travelled as `%.17g` text, and the check refused 2 of
  1,000 healthy labs. As `%a` text it refused none.
- The first write of a random fraction can change its last bit, on some furnaces: 3,000 and 3,070 of 20,000 for the
  progress and the bonus of one, none of 20,000 on another. Writing what the game returned never did. Neither
  did 11,992 readings of four running machines, written to a second machine with other modules, so
  values from a ship arrive exactly.
- Until 2026-12-27 furnaces and recyclers still sent both values as JSON numbers, so 59/60 arrived as
  0.98333333333333295. In 3,940 of 12,000 readings of running machines JSON changed the progress or the bonus.
  The numbers are still sent, for servers that do not know the text.
- With the text, two real transfers of 90 machines each kept 163 of 164 running crafts to the last bit, with 83
  different values of progress per ship. The other one had done less than one tick of work: a recycler with 0.005 went
  on with 0.022, its first tick. A copy gets its progress back only while it runs, and takes the larger of the two values.
- 7 to 11 of the 485 machines on the reference ships had a bonus just below zero, such as
  -2.5e-13. The game refuses to write a negative one. It counts as zero, or a healthy ship would
  be refused.
- Machines that wait with a full output, at exactly 1, stay there while they are stopped.
- An idle furnace ignores both writes, without an error, also when it is stopped with ingredients
  inside. It accepts them while it crafts, and when it has a recipe but no fuel. The order of the
  two writes does not matter, and both read back exactly. So the progress and the bonus return
  together after the release, in the tick in which the copy starts the same recipe.
- An idle furnace keeps its bonus and adds to it when it starts the same recipe again. Another
  recipe sets it to zero. So the bonus waits for the same recipe too, without a time limit. Another
  recipe ends it, as on the original.
- A furnace that was in the middle of a craft has 300 ticks to start it again. Ticks in which the ship
  is locked or held do not count. After that its progress and bonus are lost, and the log and a warning
  on the transfer name the furnace.
- Measured on a copy: a furnace went on with progress 0.18333333333334805 and bonus
  0.23666666666665783 as on the original, a recycler with 0.6133 and 0.33, and an idle furnace got
  its 0.4 back when ore arrived 100 ticks after the release. Before, all three started at zero.
- A furnace whose output is full keeps both as well. One with 100 iron plates in its output waited at
  progress 1 with bonus 0.4 on the original, and did the same from the first tick after the release.
  So did a recycler. Only furnaces without ingredients had to wait for their bonus.
- The ten furnaces on the reference ships had no bonus.
- **Full machines** (2.1.25, 688 pairs of machine and recipe, each run offline until it was full, and
  the same contents written to a new machine). Only furnaces and recyclers can hold more than a script
  can write. An insert fills their input to the same amount as on the original, so only two things
  were refused. Every other machine takes the whole amount once it has its recipe.
- A blocked recycler can hold more than one stack of a product, such as 249 steel plates. A new one
  has no recipe and takes one stack in each slot. It has 12 slots and no recipe fills them all, so the
  rest goes into the free ones. The original's slots hold more, the copy uses more of them, and both
  stay blocked. Once the new one had started its craft, one insert put 125 into a slot, so the original's
  slots could be had again. Owner decision, 2026-12-27: "the recycler slots do not matter". The items must match.
- **Nothing is counted while a machine runs** (2026-12-27, two real transfers of 90 machines each, read on
  both servers in every tick). All machines of a ship stopped in one tick, and none changed after that.
  On the copy none ran before the release. The 134 furnaces and recyclers in the middle of a craft went on with exactly the
  progress they had when they were stopped, and 30 assembling machines had it while they still stood. They ran in
  step, so these were only about 20 different values, and JSON happens to change none of them. One
  tick too early or too late would have shown there. All 180 held the same items. Other slots appeared on
  16 recyclers, all blocked with more than a stack.
- **The limit of a slot comes from the recipe** (2.1.25, 14 recyclers offline, one thing changed at a time). Without a
  recipe every slot takes one stack of anything. With one, each slot belongs to one product and takes a
  whole craft of it if that is more than a stack: 125 steel plates of a nuclear reactor, 250 of a rocket silo.
  Beacons, speed and quality modules, the recycler's quality, no or all research, higher inserter bonuses and
  a recipe's productivity bonus changed nothing. Both servers of the test had the same 277 technologies.
  A new recycler gets its recipe only by starting a craft. `create_entity`, `set_recipe` and `copy_settings`
  cannot give it one, so nothing can fill it that far before it runs. A clone has it at once.
- **The quality of a craft is rolled when it starts.** A `result_quality` written before that is ignored
  without an error. Written while the craft ran, all products came out rare. So it goes back together with the progress.
- A furnace whose input is full while it crafts has no room for the items that the craft has taken.
  The copy starts the craft from its full input, which makes the room, and gets those items one tick
  later. Until then `storage.owed_furnace_inputs` keeps them, also on a furnace without power or one
  that is switched off. An export takes them along. If the furnace is removed before it ever ran
  again, the items of that one craft are lost.

**The schedule** reads back as it was written, also with stops that an interrupt added, and a
paused ship does not move on. The game reads the current stop of an empty schedule as 1, so
anything lower means that the read failed. The copy is compared with what the import meant to
write. The import leaves out Gateway stops and stops this server does not have.

**Switching machines on again** worked on all 16,443 entities of the reference save.

The complete export, import and final check ran offline from one platform to another in the same
world. All four ships of the reference save and a ship with a hot reactor, running machines and
furnaces reached the hold. The largest has 15,250 entities. With one change on the copy each, 21
of the 23 loss cases of the Gallery were refused with the expected words. The other two need a
second server: the original's name and its named lists are already taken in the same world. The
Gallery has not run these cases yet.

## Waiting at a stop

A stop can let a ship go after a time without activity. The owner decided on 2026-12-26 that a
ship keeps the time it has already waited. Offline trials on Factorio 2.1.25:

- The tick of the last activity decides. With 3,400 of 3,600 ticks waited a ship moved on to its
  next stop about 200 ticks later. With the count at zero it still waited after 400 ticks.
- The count goes on while a ship is paused and starts again when the pause ends. So does the
  time at the stop, which a "time passed" wait uses. A script can write the first, but not the second.
- A value written while the ship is paused is lost. Written in the same tick after the pause has
  ended, it stays.

Every lock pauses a ship. The lock therefore notes how long the ship has waited and writes that
back when it lets the ship go. A transfer carries it to the same stop. At another stop the count
starts again, as in the game. The time in the lock or on the way between servers does not count.

The same trial ran twice on separate disposable servers. A new ship over Nauvis had waited about
40,000 of 200,000 ticks. It was locked for a few seconds, unlocked and then sent to another server.

| Ticks waited | Before | Now |
|---|---:|---:|
| Before the lock | 40,036 | 40,035 |
| Shortly after the unlock | 38 | 40,103 |
| Shortly after the arrival | 114 | 40,271 |

A ship that is paused on the source arrives paused, and its wait starts again when it goes on, as
it would have on the source.

## Differences the ledger cannot hold

Owner decision, 2026-12-22, on two differences between the original and the arrival of
the same-save pair. Neither has to match. The owner then set creatures aside: "I honestly
wouldn't focus on any creature. Let's have that be a phase 2 if anyone requests it". On
2026-12-27 the owner decided that creatures do not travel at all: "remove the demolisher
and enemies from being supported". The last test ship with creatures left all 51 behind,
the demolisher's parts and a pentapod's legs included, and nothing else was missing
(`verify-tmApOf`). The ship was then saved again without them. Remains still travel.
Files of 0.13.0-beta.8 and older can hold creatures. An import leaves them out and does not report them as lost.

- **Three demolisher effects**, until creatures stopped travelling. The arrival had a `big-demolisher-trail-lower`,
  `big-demolisher-trail-upper` and `big-demolisher-ash-cloud-trail` that the original
  lacked. In an offline trial, placing a demolisher created exactly these three. Extra
  entities have no API member to rule on. The trails are scorch marks. The 2.1.25 game
  data gives the ash cloud two minutes, slows its enemies inside it and damages robots.
- **The direction a fish faces.** In the same trial each new fish faced a random way. The
  member is `LuaEntity.orientation`, which also covers turrets and vehicles. The ledger
  keeps it, and the comparison excuses only fish.

## Positions

The game keeps positions in steps of 1/256 of a tile (2.1.25). Saved with two decimals, 156 of the 256 steps came back one
or two steps off. With all decimals none did. Most machines stand on halves of a tile, so this was
only seen on an item on the floor. Vehicles, robots and the pickup and drop positions of inserters were rounded too.

- **A new machine stands exactly where the original stood** (2.1.25, offline). 858 kinds of machines and items, placed
  41,184 times at odd positions, and 140 kinds of planned machines, placed 1,120 times, all did. So a transfer
  is refused when one does not.
- **Trains are the exception.** The game sets each wagon on the nearest place of the rail: of 600 only 115 were exact, 197
  were one step of 1/256 off and the others up to 14. The game's own clone moved a locomotive by one step as well.
  Neither a move afterwards nor other start positions helped. The check allows them a quarter of a tile. Rails only fit on
  a ship that ignores surface conditions. In 4 of the 600, all just left of straight north, the wagon faced the other way.
- **No new item can be placed exactly where another one lies**, but it can be moved there. An item cannot be
  placed on a belt either. It would be put on the belt, so nothing lies there on an original.

## Turret orientation and numbers

The [removed](#removed-trials) engine probe at `804c8793` accepted an orientation
write on the artillery turret and read back zero. The relative turret orientation
read back 0.312345683574676513671875 for input 0.31234567.
This establishes setter behavior under those conditions, not transfer support.

The owner-supplied transcript (SHA-256
`00DE5BC0962B7A9AFF438AEF79A571C152602F089FF76BC66B110AF30C1D6BB1`,
lines 605 and 798–821) reported the relative orientation surviving reload.
For 256 matching inputs it reported 44 differences with native encoding,
253 with the fallback, 46 with the proposed formatter and zero with reference
JSON. Near completion, a craft that rounded up delivered a gear on tick 1
instead of tick 60. The original input vector and raw logs were unavailable.
These are historical reports, not rates for the current build.

Gallery repeated both experiments with its own inputs until they were [removed](#removed-trials).
All 40 local runs that finished them, on 2.1.25, gave the same results:

- **Numbers.** Native JSON kept 64 neighbouring values near 0.31234567 and changed 32 of the
  64 whole numbers just below 2^53. `tostring` changed 63 and 64. The number 1−2^-53 read
  back as 1−2^-52 from native JSON and as 1 from `tostring`.
- **Which values JSON changes.** Only numbers that need nearly all 53 bits. An offline 2.1.25 trial on
  2026-12-23 sent values through native JSON and wrote them back. It changed 3,440 of 20,000 plain Lua
  fractions, and none of 25,527 item healths, 1,000 request multipliers, 99 speaker volumes and 254 lamp
  colours. The game keeps those four as 32-bit numbers. The same settings in the blueprint of an unbuilt
  machine, and a valve's threshold, did not change either. So comparing them exactly refuses no healthy ship.
- **Crafting.** An unpowered machine set to exactly full progress delivered on the next tick.
  One set to 1−2^-52 or 1−2^-53 waited, and delivered one tick after it first had power.
  Full progress delivered a gear even with no plates put in.

A small numeric change can cross an engine boundary. Inferred: a value rounded up to 1 would
finish a craft and could create an item. No blanket tolerance follows from these observations.

## Locked and hidden planets

Eight client experiments, added from 2026-12-03 to 2026-12-05, asked how the game treats a planet
that a force cannot use. The code is [removed](#removed-trials). Except where noted, the results were
measured on 2.1.25 in one single-player client, one to three times each. They are copied from pull requests
#435, #437 to #440 and #443. The run files were not kept.

- **Routes.** A platform reads `no_path` when its target, or every stop on the way, is locked.
  An unlocked planet that a script hides is still reached. Unlocking the target released a
  waiting platform in the same tick. A platform already on its way arrived although its target
  was locked. The script moved it most of the distance, so a whole flight was not seen.
- **Schedules.** A stop at a locked planet can be added. A temporary stop added at the current
  position becomes current only after `go_to_station`, and was gone within 30 ticks of arrival
  (the exact tick was not measured). Two servers without players showed the same detour and
  `no_path` in #440. The game's own list of stops offers a hidden planet and leaves
  out a locked one. Circuit conditions on a stop kept their numbers through `set_records` and a
  JSON copy.
- **Landing and cargo.** `land_on_planet` and landing pad requests worked on unlocked, hidden
  and locked planets. The player was still in the pod at the last reading.
- **Star map.** Script visibility decides whether a planet is bright or dim. If it was never
  set, the lock decides. The Planets list shows only unlocked planets whose surface exists and is
  not hidden.
- **Hub screen.** A frame anchored to its right side is drawn beside it. A free frame placed
  over it is drawn behind it, and a click there did not reach the frame. The frame came forward
  after the hub screen was dragged aside and the uncovered part was clicked. Opening
  another window in `on_gui_opened` replaces the hub screen.
- **Unknown.** No result was recorded for a panel on the left or bottom of the hub screen, a
  locked planet that a script makes visible as a target, the button that drops a player to a
  planet, a player's own edits in the schedule editor, or several players.

## Destination forces

Owner decisions. 2026-12-20: **"a transfer should never change the destination
world's forces."** 2026-12-22: **"servers should have same research. They could be
different but I don't want to support that."**

Until 2026-12-22 the import raised the destination's `bulk_inserter_capacity_bonus`
and `inserter_stack_size_bonus` to the ship's values and never lowered them. That
code is gone.

Measured offline in Factorio 2.1.25 with both bonuses at 0, using five magazines:

| How the hand was filled | Inserter | Bulk inserter |
|---|---:|---:|
| With the destination's own bonuses | 1 | 1 |
| With raised bonuses, put back in the same tick | 4 | 5 |

A hand keeps what it already holds when the bonus drops. It survived a save and a
reload and then delivered every magazine. Six inserters already working in that world
never held more than one item afterwards.

A machine's ingredient slots depend on the bulk inserter bonus too, four items for each
point. In a real Gallery transfer the 15,250-entity ship was refused because two chemical
plants took only 70 of 89 calcite and 70 of 71 sulfur. Offline, one slot took:

| Ingredient | Bonus 0 | Bonus 4 | Bonus 11 |
|---|---:|---:|---:|
| Calcite for acid neutralisation | 70 | 86 | 114 |
| Iron plates for gears | 120 | 136 | 164 |
| Copper cable for circuits | 220 | 236 | 264 |

The machines kept the surplus when the bonus dropped and then used it. So the import
raises both bonuses to 254, the most the game accepts, fills machines and hands, and puts
the destination's own values back before each tick ends. Matching the ship's own server
is not enough, because a hand can hold more than that server allows after an earlier move.
A belt took stacks of four with a belt stacking bonus of 0.

An inserter's own stack limit clips a new fill too, whether a player or a circuit set it.
A hand that was already full kept all three plates when its limit dropped to one. The
import lifts the limit while it fills the hand and then puts it back.

- **Assumed.** An inserter owned by another force than the platform's is filled with
  that force's own bonuses. If its hand comes up short, the transfer is refused.
- **Unknown.** The hold hides the arriving surface until release. That has not been
  classified against these decisions.

Until 2026-12-24 the import also unlocked its arrival place when that was not a planet,
and it stayed unlocked for everybody. That code is gone. Owner decision, 2026-12-24:
refuse the transfer when the place is locked there, the player can choose another one.
Measured offline in Factorio 2.1.25:

- **The game does not need it.** A script put new ships at a locked planet (Vulcanus,
  Aquilo), at the locked `solar-system-edge`, `shattered-planet` and Gateway. No error,
  the place stayed locked, and the four ships read again 126 ticks later were still
  there. A ship can also be created at a locked planet. At the locked edge of the solar
  system the game refuses that: "Given space location is not a planet." The import creates
  the ship elsewhere and moves it, so the refusal follows the decision, not a limit of the game.
- **The Gateway can be locked again.** `reset_technology_effects` and `LuaForce.reset` lock
  every place that only a script had unlocked, and a new force starts with nothing unlocked.
  `reset_technologies` changes nothing. Before, the next arrival unlocked the Gateway again.
  Since 2026-12-27 the plugin unlocks it in the event of each of the three. The game has
  already locked it when it calls the event, and it stayed unlocked afterwards. An arrival at
  the Gateway is still not refused for this.

## Restored ships

A ship that comes back from a stored copy or a file is compared with it by the
[restore report](../../docker/seed-data/external_plugins/surface_export/module/validators/restore-report.lua)
in the tick in which everything is in place. Owner decision: a ship that differs is kept, because
the stored copy can be the last one. For this, an export without a transfer now reads the same
settings and flags as a transfer. They are stored as `restore_readings`, so a transfer never
accepts such a copy as proof that the original may go.

Measured offline on 2026-12-24 in Factorio 2.1.25 with The COMMON man 2.5 (15,250 entities), three
exports with and three without the extra readings, in turn, in one game:

| | Without | With |
|---|---:|---:|
| Ticks from start to end | 1,892 | 1,892 |
| Longest single tick | 0.9 to 1.3 s | 1.4 to 1.8 s |
| Script time of all ticks | 5.0 to 5.8 s | 6.4 to 6.9 s |
| Stored copy | 0.71 MB | 0.81 MB |

The readings are only in the compressed payload. A transfer of the same ship stores 1.77 MB,
because it keeps them beside the payload as well. The settings are read in the tick that also
reads the ship a last time, so that they belong to the same moment.

## What the final check does not see

Measured offline on 2.1.25 on 2026-12-27. Two test ships were restored, then one property at a time was
changed on the copy and the check asked again. It noticed changed settings, damage, heat, fuel and
charge. The changelog of 0.13.0-beta.8 lists what it does not notice. What the two ships do not carry,
such as finished rocket parts and train routes, was read from the code.

Damage, rounds, freshness and labels of items were not noticed either, because the change came after
the item was put in place. That is where they are checked, see the next section.

## Items with their own contents

Every item is now read back after it is placed, wherever it lies: a chest, a machine, the
hub, a hand, a passenger's inventory or the floor. It must have the same health, wear,
rounds, freshness, label, color, equipment, packed vehicle settings and contents. Any
difference refuses the transfer, except for two things the game changes itself:

- Freshness may be off by one tick, because the game stores a tick and the export a
  fraction. Offline that happened in 48 of 350 tries.
- A blueprint whose text reads differently must match what the game makes of that text. A
  real transfer refused a good ship over this. Its blueprint has a request section that is
  switched off and empty, below another empty one, and each paste adds one more empty
  section. Sections with requests arrived unchanged, switched on or off.

Food in an inserter's hand ages even while a script keeps the inserter stopped: 66 ticks in
66 ticks. The hand check added on 2026-12-21 compared freshness exactly, one tick after the
hand was filled, so it would have refused every ship with food in a hand. Hands are now
filled in the tick of the check. That check was never published.

What this and the changed settings of the same-save comparison exposed on 2026-12-22:

| Lost before | Evidence |
|---|---|
| Damage, rounds, wear and freshness of items on the floor | Read from the code |
| All equipment in a packed spidertron or tank. A new one has no grid until it is asked to create one | Comparison and offline trial |
| The name, automatic targeting and gunner settings of a packed spidertron or tank | Name in the comparison, the rest from the code |
| The lock on a blueprint's label | Comparison |
| A requester chest's switch to take from buffer chests | Comparison |
| A switched-off movement bonus of armor or a vehicle | Read from the code |
| A module swap that a machine was still waiting for | Comparison and offline trial |
| Equipment still planned in a grid, which refused the ship, and removal marks | Offline trial |
| Freshness or damage of dump slot leftovers that joined another stack | Read from the code |
| A speed or other bonus, or protection, that a mod gave a machine | Offline trial |

Leftovers from a machine's dump slots go in with their own freshness and damage. The game
then averages them with a stack that is already there, as it does for a player.

The module swap was lost in two steps. The export did not save which module had to come out.
With that saved, the comparison still showed no order on the arrival, although the transfer
had passed. An order names a slot. In an offline trial the game dropped the "take out" half
within 126 ticks while the slot was empty, and an order to fill a slot that already held a
module disappeared. The import made the orders before it put the modules back. It now makes
them last, in the tick of the final check, which compares both halves and the machine.

In a bag added by a mod, two items of the same name used to share the first one's contents.
Each now has its own slot. No such mod was tested. Tags of a modded item travel in its export
string, which the reading after placement compares too.

## Floor under other floor

A tile remembers up to two floors under it. The transfer kept the first one for concrete and
other floors, but skipped foundation, and never saved the second. The reference ship has
tutorial-grid under 4,224 of its foundations, and every copy had empty space there. None of
the three other ships on the development server had such a floor. In normal play foundation
goes on empty space, so a mod, a script or the map editor has to put floor under it.

The owner decided on 2026-12-26 that it has to arrive. Offline trials on Factorio 2.1.25:

- Foundation that is destroyed by damage uncovers the floor under it. Without one there is a hole.
- Foundation laid on tutorial-grid keeps it, and concrete on top moves it to the second layer.
  Concrete and landfill are dropped when foundation is laid on them, and foundation keeps only
  one of two layers. Writing the hidden floor after laying the tile restores all of these.
- Writing a hidden floor does not change the ship's weight. Laying foundation adds 200, also when
  concrete covers it. So the weight, which is compared, tells whether foundation is missing under
  another floor. Any other hidden floor is read on the copy before the original is deleted.
- Reading the layer under 40,000 foundations took about 8 ms, once, when the ship is listed.

The scanner and the restorer ran on a ship of 40,109 tiles in that private game, 4,007 of them over
another floor. Every tile had the same three layers on the copy. A script can also put foundation
under two other floors. The copy then weighs less, and the transfer is refused.

## One payload version

The payload had a new version for every kind of reading added since December 8, up to
`2.15.0`, with a rule for each. None of them was ever published: every npm release up to
`0.13.0-beta.3` writes and accepts only `2.0.0`. There is now one version, written
when an export starts, so an export that began before an update keeps its old version. A
`2.0.0` export can still be imported as a file. It cannot authorize deleting an original.
`0.13.0-beta.4` writes `3.0.0`. `0.13.0-beta.5` writes `3.1.0`, because it compares wires and
settings that beta.4 would skip without saying so. `0.13.0-beta.6` writes `3.2.0`: it compares running
crafts, and an export of beta.5 has no reading of them. `0.13.0-beta.7` writes `3.3.0`: beta.6 would drop
the floor under foundation without saying so.
