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

When preparing another pair, start from the public archives before Clusterio
assigns recovery identities. A running development save belongs to its own
journal. Keep it private and keep its journal intact. Check the two archives
and host copies with `npm run doctor -- --offline`, then use
`npm run gallery -- --negative` to verify both fresh starts and transfers.
