# Gallery save inputs

`tests/lab-gallery/manifest.json` identifies the source and destination archives
and their SHA-256 hashes. Other dated snapshots retain earlier checkpoints.
The manifest's engine/mod versions describe the banked files, not the runtime
currently loading them. Do not rewrite those values as a compatibility claim.

The gallery archives have matching seed copies under `docker/seed-data/hosts/`.
When replacing one, preserve old evidence, update both copies, remeasure the fixture and run
the hash and live checks. Never wipe an existing cluster merely to rename a seed.

The ready pair was saved from the previous public archives in standalone
Factorio with the pinned mods and no Surface Export module. Both contain
the roster projected by [galleryRoster](../../../tests/lab-gallery/roster.mjs).
The [starting chest and pickup setting](../../../tests/lab-gallery/requirements.json)
are part of the source world. Preserve the destination as an empty receiving world.
The 2026-12-21 pair repeats the 2026-12-19 steps with one updated scenario in its
roster. Keep the earlier pair. The reference save was made from its source archive.
The suite replaces the saved roster with the current one when it starts. Make another pair
only when the ships themselves have to change.

When preparing another pair, start from the public archives before Clusterio
assigns recovery identities. A running development save belongs to its own
journal. Keep it private and keep its journal intact. Check the two archives
and host copies with `npm run doctor -- --offline`, then use
`npm run gallery -- --negative` to verify both fresh starts and transfers.

### Reproduce the ready pair

1. Start separate standalone copies of `lab-gallery-snapshot-2026-12-07-test-v3-large-ship.zip`
   and `lab-gallery-destination-surface-export-2.1.25.zip` with the manifest's
   mods, no players and auto-pause enabled. Leave the originals untouched.
2. Run `node tests/lab-gallery/prepare-save.mjs source` and then the same
   command with `destination`. Each prints one command to send by RCON to
   its corresponding standalone game. These commands set the roster, prepare
   the source items and inserter, and request `lab-gallery-source.zip` and
   `lab-gallery-destination.zip`. Wait for both saves to finish.
3. Reload the new archives independently and compare the census and physical
   readings. Save ticks may differ. Use the new files' SHA-256 values when
   updating the archive paths and identical host copies. Run the checks above.
