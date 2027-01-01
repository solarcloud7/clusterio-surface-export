# Gallery save inputs

`tests/lab-gallery/manifest.json` identifies the source and destination archives
and their SHA-256 hashes. The manifest's engine/mod versions describe the banked
files, not the runtime currently loading them.

The gallery archives have matching seed copies under `docker/seed-data/hosts/`.
When replacing one, update both copies, remeasure the fixture, and run the hash
and live checks. Never wipe an existing cluster merely to rename a seed.

The ready pair was saved in standalone Factorio with the pinned mods and no
Surface Export module. Both contain the roster projected by
[galleryRoster](../../../tests/lab-gallery/roster.mjs). The
[starting chest and pickup setting](../../../tests/lab-gallery/requirements.json)
are part of the source world; preserve the destination as an empty receiving
world. The suite updates the saved roster automatically when it starts, so only
rebuild the pair when the ships themselves change.

When preparing a new pair, start from clean archives without Clusterio recovery
identities. Verify the archives and host copies with `npm run doctor -- --offline`,
then run `npm run gallery -- --negative`.

### Reproduce the ready pair

1. Start separate standalone copies of the source and destination base saves with
   the manifest's mods, no players, and auto-pause enabled. Leave the originals
   untouched.
2. Run `node tests/lab-gallery/prepare-save.mjs source` and then `destination`.
   Send each printed RCON command to its standalone game to set the roster,
   prepare the source items and inserter, and write `lab-gallery-source.zip` and
   `lab-gallery-destination.zip`. Wait for both saves to finish.
3. Reload the new archives independently and verify the census and physical
   readings. Update `manifest.json` with the new paths and SHA-256 values along
   with the matching copies under `docker/seed-data/hosts/`, then run the checks
   above.
