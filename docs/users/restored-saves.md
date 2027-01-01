# When a server loads an older save

Each Factorio server saves independently. If one server is rolled back to an older save after
a platform transferred away, that platform can reappear on the old server while already live
on the destination — creating a duplicate with duplicated cargo.

## How Surface Export prevents duplicates

Every platform carries a persistent **lineage ID** and a **generation counter** that increments
on each completed transfer. The controller tracks which server holds each lineage's latest
generation in `surface_export_lineage_registry.json`.

On startup, every server reconciles its platforms against the controller:

- **Current or brand-new platforms** start normally.
- **Uncertain or duplicate copies** are **quarantined** individually — hidden, paused, and
  blocked from transferring — while the rest of the server runs normally.
- **Offline controller or peer:** Nothing is guessed. Platforms wait locked/quarantined until
  the controller and peers can answer (**Waiting for the controller**).

## What players see

- A quarantined platform is hidden and inactive; players aboard remain parked until an admin
  resolves it.
- If an admin deletes a copy, players aboard are evacuated to that server's default planet.
- Attempting to transfer a platform to a server that already holds a quarantined copy of the
  same platform is refused until the quarantine is resolved.

## How administrators resolve quarantines

The sidebar and **Gateways** tab show a red badge count whenever any copy is quarantined.
**Quarantined Platforms** lists each copy (left) alongside the copy the controller considers
current (right), showing platform name, trip count, host server, and server uptime.

| Situation | Available choices |
|---|---|
| Two servers hold a copy | **Delete** left copy, **Delete** right copy, or **Keep both** (gives the quarantined copy a new lineage — items exist twice). |
| Only the quarantined copy remains | **Delete** it, or **Keep** it as the current copy. |
| Pre-lineage legacy copy | **Delete** it, or **Keep** it as a new platform (delete-only if history shows it already left). |

Every deletion first saves a snapshot (subject to normal export retention), re-verifies live
cluster state before acting, and uses an idempotent request ID so lost replies are safe to
retry. An action that has not yet deleted a copy or updated the registry can be **Abandoned**.

## Recovery modes

Administrators choose one cluster-wide policy under **Settings → Cluster → Queue & recovery**:

- **Plugin history (default):** Controller records win; any uncertain restored copy waits in
  quarantine for manual review.
- **Save game:** A restored copy is adopted automatically if the server recorded as holding
  the latest copy confirms it no longer has it. Duplicates and unverified copies are still
  quarantined.

## Restoring from a snapshot

Admins can recreate a platform from a stored snapshot or downloaded export JSON (see
[recovery](../admins/recovery.md#restore-an-available-snapshot)). Restored platforms arrive
paused as new platforms without modifying any existing copy, strip stops for planets
unavailable on the destination, and log any differences from the stored snapshot.

Always back up controller data together with server saves; see
[backups and recovery](../admins/recovery.md).
