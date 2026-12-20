# Transfer investigations

These findings describe specific Factorio 2.1.25 experiments. Use the matching
run in `ci-artifacts/handoff.md` for current evidence. On a fresh checkout,
the CI artifact `gallery-evidence` contains the observations when available.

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
for other routing settings or travel between planets.

## Turret orientation and numbers

The [engine probe](engine-observations.mjs) at `804c8793` accepted an orientation
write on the artillery turret and read back zero. The relative turret orientation
read back 0.312345683574676513671875 for input 0.31234567. See `reference/engine.json`.
This establishes setter behavior under those conditions, not transfer support.

The owner-supplied transcript (SHA-256
`00DE5BC0962B7A9AFF438AEF79A571C152602F089FF76BC66B110AF30C1D6BB1`,
lines 605 and 798–821) reported the relative orientation surviving reload.
For 256 matching inputs it reported 44 differences with native encoding,
253 with the fallback, 46 with the proposed formatter and zero with reference
JSON. Near completion, a craft that rounded up delivered a gear on tick 1
instead of tick 60. The original input vector and raw logs were unavailable.
These are historical reports, not rates for the current build.

Gallery uses a different 64-value sample and a [30-tick unpowered interval](crafting-observation.lua).
Check `reference/crafting.json` for actual ingredients, progress and delivery.
Keep the two experiments separate. A small numeric change can cross an engine
boundary. No blanket tolerance follows from these observations.
