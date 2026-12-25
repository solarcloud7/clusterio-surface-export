# Backups and recovery

Save games contain the playable world. Controller and instance journals contain
transfer decisions that may be newer than a restored save. Recovering only one
of these can create a conflict; a matching platform name is not enough to resolve it.
For a plain-language overview, see
[when a server loads an older save](../users/restored-saves.md).

## Choose how restored saves are treated

In **Surface Export → Settings → Cluster → Queue & recovery**, set **Platform recovery**. The configured value is applied on each instance's next restart. The
page shows the applied value and any outstanding restart requirement.

| Mode | Effect | Example |
|---|---|---|
| Plugin history (default) | Keeps a restored copy protected when history records it as transferred away, and quarantines any copy whose platform history another server holds. | Reload an older source save while retaining the platform that already arrived elsewhere. |
| Save game | Accepts a restored copy automatically only when the server recorded as holding the platform's current copy answers that it no longer has it. A copy that another server still holds, or that cannot be checked, is quarantined as in Plugin history. | Reload yesterday's save on both servers to recover a destroyed platform. |

Both modes retain active-transfer protections. Neither reconstructs a missing
platform automatically or rewrites a completed operation's history. Controller
unavailability, a lost reply or an unreadable journal or registry does not
authorize release. Switching modes does not undo an already accepted restoration.
If the registry file is missing although completed transfers or stored exports show
it was written, the controller treats it as unreadable: restore the file from a
backup. Replacing it with `{"version":1,"entries":[]}` is a deliberate override
that forgets every recorded holder. After it, each server claims its generation-0
platforms at startup without asking other servers, and copies at a later generation
are quarantined as `unregistered`. Use the override only when no server can hold a
second live copy of any platform, for example when every server was reset or
restored from the same backup as the lost file.

Stored exports made before platform history existed carry no lineage, and those made
before `0.13.0-beta.5` lack readings that a transfer now needs. They can still be
downloaded or restored as a snapshot, but not transferred; create a fresh export of
the platform to transfer it.

## Platform history and quarantine

Every platform carries a platform history (lineage) that moves with it on each
transfer, plus a generation that increases on each transfer. The controller file
`surface_export_lineage_registry.json` records which server holds each history's
current generation. At startup each server compares its platforms with that record.
A copy that cannot be proved current is quarantined: it stays hidden and inactive,
and players aboard stay where they are. The rest of the server starts normally.

| Reason | Meaning |
|---|---|
| `duplicate` | Another server holds the current copy of this platform. |
| `rollback_other` | The server recorded as holding the current copy answered that it no longer has it. |
| `unverified` | The server recorded as holding the current copy did not answer (offline, restarting or lost reply). |
| `in_transit` | A transfer, or a resolution that can release a copy, is still unresolved (or this copy is itself being resolved). |
| `unresolved_handoff` | An unresolved transfer owns this source platform. |
| `stale_self` | This server later received a newer copy of this platform. |
| `ahead_of_registry` | This copy is newer than the controller's record. |
| `unregistered` | This copy has been transferred before, but the controller has no record of it. |
| `legacy_unclassified` | The platform predates platform history and matches a platform this server transferred away. |
| `duplicate_local` | Two platforms on this server, or a platform and a destination hold on this server, carry the same platform history. |
| `no_identity` | The platform has no hub, so it has no stable identity. |
| `reconcile_error` | Startup could not verify the platform. |

A quarantine is not released by a restart, `/unlock-platform`, a lock timeout or
an export. An `unresolved_handoff` quarantine, and an `in_transit` quarantine of a
transfer's own source, is settled by that transfer: a rollback releases the copy and
a completed transfer deletes it. An `in_transit` quarantine of any other copy, for
example one made while a resolution that can release a copy was in progress, is not
settled automatically: check again once the transfer or resolution finishes, and
resolve it with the actions then offered. Resolutions that only delete a copy do
not put other copies in transit. Other quarantines stay until an administrator
resolves them.

## Resolve a quarantined copy

A quarantine is announced once: anyone with the Surface Export page open gets one
browser notification per newly quarantined copy, and in game the first administrator
to join after the server started gets one chat line per quarantined platform, which is
never repeated. The **Surface Export** entry in the sidebar and the Gateways tab show
a red count while any copy is quarantined, on every page of the web interface. The
**Quarantined Platforms** list above the map has one row per quarantined copy. The
left side is the quarantined copy; the right side is the copy the controller records
as current, on another server or on the same one. Each side shows the platform name,
its trip count in italics, and which server currently holds it with how long that
server has been online (the two largest units, for example "1 day 2 hours"). The side
with more trips is green. The trip count opens the transfer that brought that copy to
that trip; when that transfer is not recorded, it opens the platform's transfer
history. Hovering the quarantined copy shows why it was quarantined. On the map,
quarantined platforms stay listed under their server with a red highlight.

Each side has a red **Delete** button that deletes that side's copy, and the centre
has **Keep both** when both copies exist or **Keep** when only the quarantined copy
does. The confirmation names the server whose copy is deleted and the platform
with its trip count; nothing else. Actions follow a live re-evaluation, so a copy quarantined while its
holder was offline becomes decidable once that server answers. The list refreshes
every 30 seconds and when a server changes state; the refresh button repeats the
evaluation. Platform names are never used to decide. Resolving needs the
`surface_export.recovery.resolve` permission.

| Live result | Left **Delete** | Right **Delete** | Centre |
|---|---|---|---|
| `duplicate` | The quarantined copy is saved as a snapshot and deleted. | The other server's copy is saved as a snapshot and deleted; the quarantined copy becomes current and is released. | **Keep both**: the quarantined copy gets a new platform history and identity and is released; the other server's copy and its record are untouched. Everything aboard then exists twice. Refused when the copy's history was minted in this server session; restart the server first. |
| `rollback_other`, `unregistered`, `ahead_of_registry` | Snapshot, then delete. The right side shows whether the recorded copy was found. | None. | **Keep**: the controller record moves to this copy and it is released. The button reads **Keep both** while the recorded holder still has its copy, and is then refused until that copy is resolved. |
| `stale_self` | Snapshot, then delete the older copy. | None. | **Keep both**: the controller record moves to this copy; both stay. |
| `legacy_unclassified` | Snapshot, then delete. | None. | **Keep**: the copy gets a new platform history. Not offered when the copy is a retired transfer source or transfer history names it. |
| `duplicate_local` | Snapshot, then delete. | None. | None. |
| Startup could not verify it (`reconcile_error`) but the live result matches the record | Snapshot, then delete. | None. | **Keep**: released unchanged. |
| `no_identity`, `unverified`, `in_transit`, `unresolved_handoff` | None. The row shows **Waiting**; its tooltip states what must happen first. | None. | None. |

Every action re-checks the registry, the other server's answer and in-flight
transfers when it is submitted, and is refused if anything changed or is uncertain.
Moving the controller record with a **Keep** action is also refused unless every other server of the cluster answers
that it has no copy, whatever the registry records. The right **Delete** on a
`duplicate` row asks only the server holding the other copy. A server that is offline,
reconciling or has the plugin disabled cannot answer, so adoption is refused until
it is online with the plugin enabled or is deleted from the cluster.

Each resolution's server-side steps are bound to a random value the controller
issues when the resolution is admitted, so another request cannot continue or
release a resolution it did not start. This is not authentication: anyone with RCON
or script access to the server can already change any platform.
The list shows how many players are aboard each copy. They are moved to the
default planet by the normal source-deletion path when their copy is deleted; the
count does not block the action.

Deletion first stores a snapshot of the copy with the other exports. The copy is
deleted only after `surface_export_storage.json` has been written with that snapshot.
**Snapshots are not pinned**: the normal export limit can remove one later, like any
stored export. Download or restore it promptly if you may need it. A snapshot cannot
be sent as a transfer.

If the snapshot fails or its file cannot be written, nothing is deleted, the copy
returns to its previous protection and the page says why. Correct the cause, then
delete the copy again. If the controller could not read the file when it started, new
deletions are refused. A deletion that had begun waits: repair the file and restart
the controller, then submit the same request ID again, or abandon it. A deletion that
continues later checks again that its snapshot is stored.

If the disk is so full that the controller cannot save the progress of the deletion
either, the copy stays protected. Free some space, then submit the same request ID
again.

The deletion itself uses the transfer source-deletion path, which records the source
retirement and a deletion receipt. A copy that was already retired by a transfer is
deleted under that transfer's retirement.

Each resolution has a request ID. Progress is saved in the registry file after each
confirmed step. If a reply is lost or a server is offline, submit the same request
ID again: the resolution continues from its last confirmed step and never starts a
second action. A different action needs a new request ID.

**Refused** means that nothing was done. When the controller had a problem of its own,
the page says so instead and the controller's log has the details. **Retry**, or the same
request ID, then continues the same step.

**Abandon** ends a resolution that has not yet deleted a copy or changed the
registry, for example a deletion that keeps being refused. The copy returns to its
previous protection, and the other copy of a right **Delete** on a duplicate is
unlocked. A resolution that has already deleted a copy or changed the registry
cannot be abandoned; retry it with the same request ID to finish it.

A transfer to a server that already holds any copy of the platform, including a
quarantined one, is refused before it starts. Resolve that copy first.

For an authenticated Clusterio CLI installation:

```text
clusterioctl surface-export conflicts [instanceId]
clusterioctl surface-export resolve-platform <instanceId> <platformIndex> <platformUid> <action> <requestId>
clusterioctl surface-export abandon-resolution <requestId>
```

`conflicts` prints the entries as JSON, including the offered `actions`. `action` is
one of `keep_this`, `keep_other`, `adopt`, `stale_copy`, `new_platform` or `release`,
and must be offered for that copy.

A seed reset archives the instance's recovery journal but leaves the controller
registry, which other servers also use. Platforms in a freshly reset save start new
platform histories and start normally. Old registry entries for the replaced save
remain and are not used by that save's platforms.

Gateways lists protected restored copies with the other quarantined platforms. A
copy that save game mode accepted is not listed. An offline instance is unverified,
not empty, and a server whose startup recovery is blocked shows its error above the
list.

## When a server starts without the controller

A server asks the controller at each start which of its platforms already moved to
another server. Until it has the answer, every platform it has not confirmed stays
locked. No platform can be exported, transferred or unlocked.

If the controller stops or restarts during this check, the server waits. It repeats
the whole check as soon as the controller is back, and otherwise after growing pauses
of 10 seconds up to 5 minutes. No restart is needed. A platform that the controller
confirmed before it went away can already be in use. In Save game mode, a restored
platform that the controller accepted just before the connection broke is accepted again,
as long as it is the same start of the server.

The log of the server names the wait once:

```text
The startup check waits for the controller and starts again by itself.
```

A server that is **blocked** is different. The controller or the game refused the
check, for example because a file is damaged. Repair the cause, then restart the
server. The log says `Source recovery startup refused` and names the cause.

## When the controller cannot read or save a file

The page names each file that the controller could not read or save, what does not
work because of it, and what to do. A refused transfer, a server whose startup is
blocked and `clusterioctl surface-export list` name the file too. The controller's
log has the full path and the original error. The files are in the controller's
database directory. A file that could not be read is never written, so it stays as it
was found.

| File | Holds | While it cannot be read |
|---|---|---|
| `surface_export_storage.json` | Stored exports and snapshots | Older downloads and snapshots are not available. No quarantined copy can be deleted. |
| `surface_export_transaction_logs.json` | Details of transfers, exports and imports | Earlier details are shown as unreadable. Servers that start stay blocked. |
| `surface_export_transaction_audit.jsonl` | List of all transfers | Earlier transfers can be missing from the list. Servers that start stay blocked. |
| `surface_export_pending_transfers.json` | Transfers that are not finished | See the next section. |
| `surface_export_transfer_queue.json` | Waiting transfers and exports that were already sent | No transfer can start. Servers that start stay blocked. A platform that was sent from the game stays locked. |
| `surface_export_lineage_registry.json` | Which server has the current copy of each platform | No transfer can start and no quarantined copy can be resolved. Servers that start stay blocked. |
| `surface_export_player_locations.json` | The server on which each player was last | After each start of the controller, the first change of server of a player is not announced. Servers can start. |

Stop the controller, repair the file or restore it from a backup, then start the
controller. Restart any server that stays blocked. If a file could not be saved, check
the free space and the permissions of the directory. Waiting transfers are tried again
within half a minute after the disk has space, without a restart.

Single damaged lines in `surface_export_transaction_audit.jsonl` are skipped. The page
says so, the log names the lines, and servers can start.

## When the list of open transfers cannot be read

`surface_export_pending_transfers.json` lists the transfers that are not finished. It
says which server owns their platforms. If the controller cannot read it at startup:

- A missing file is not damage. It means that no transfer has run yet.
- New transfers are refused, and the message names the file. A platform that was sent
  from the game is released again on its server, and the reason is printed there.
- Unfinished transfers wait. Neither copy is deleted or released.
- Quarantined copies cannot be resolved, and a server that starts stays blocked.
- Downloads, uploads and snapshot restores still work.

Stop the controller, repair the file or restore it from a backup, then start the
controller. The unfinished transfers continue. Restart any server whose startup was
blocked. Do not delete the file: the controller would then forget the open transfers.

## When a transfer completed with a warning

Some things can only be put back after the original is gone, for example heat, stored
charge or the memory of circuits. When that fails, the transfer is still completed: the
ship and its cargo have arrived. **Transaction Logs** keeps a warning with the transfer
that names what is missing and the first machine it concerns.

Circuits and furnaces finish some ticks after the arrival, so a warning can appear on a
transfer that was already completed. If the controller is away at that moment, the server
sends the warning when the connection returns. A server that stops before that has the
warning only in its own log. A transfer keeps at most 20 warnings, and the server's log
names all of them.

## Restore an available snapshot

1. Preserve the failed operation and inspect the source and destination worlds.
2. Open its transaction details and choose **Restore from snapshot** if available.
3. Review the snapshot date, platform name, destination and warning about an
   existing copy. Confirm once.
4. Follow the new import operation. When it is finished, it lists what differs between
   the restored platform and its stored copy. The server's log has the same list.

The platform stays in any case, because the stored copy can be the last one. If it could
not be prepared, the operation says so, and the platform is kept, hidden and paused. The
server's log has the reason. A file of an older version holds fewer readings. What it
lacks is named once and is not a loss.

An expired, missing or unreadable payload disables the action with an explanation.
Diagnostic files without a supported replay payload cannot be imported. The
controller reads the stored snapshot and replaces old transfer-routing metadata. The
new import does not delete a source or change the original operation's outcome.

For an authenticated Clusterio CLI installation with the plugin registered:

```text
clusterioctl surface-export restore-snapshot <exportId> <targetInstanceId> <requestId> [platformName]
```

Choose a new request ID for a new recovery action. Retain it when checking an
uncertain submission; do not invent another ID merely because the reply was lost.
Restore requires transfer permission. The surrounding web history and snapshot
listing require their respective read permissions.

## Close an upload without a result

An uploaded or restored ship can stay on "Finishing" although its server no longer has
the result, for example because the upload never reached it, or because many later jobs
pushed the result out. Until then the server counts as busy: its waiting transfers do not
start, and the cluster pause waits for it.

Look on the destination server first whether the ship arrived. Then close the upload on
its operation page, or with the operation ID that `list-transfers` shows:

```text
clusterioctl surface-export close-upload <operationId>
```

This needs the `surface_export.recovery.resolve` permission. The controller asks the
server once more. It closes the upload only when the server answers that it neither works
on the upload nor has a result, or when the server was deleted. If the server cannot
answer, start it and try again. A result that is still there is recorded instead.

The history then shows the upload as unknown, not as completed or failed. Nothing on the
server is changed. If the result arrives later after all, it is recorded. A transfer
cannot be closed this way, because its ships stay protected until the result is known.

## Investigate unresolved cleanup

Preserve both worlds, the transaction diagnostic, controller data and the instance
source-retirement journals before changing anything. Check the operation ID,
persistent platform identities and actual state on both instances. Determine which
action was acknowledged and which remains uncertain.

Repair connectivity or restore a verified matching journal, then restart the
affected instance through the save-preserving procedure. Retained handoffs retry
through the normal cleanup path when participants are available. A missing reply
can mean an action already happened. Do not clear journals, remove holds, delete
surfaces or use a generic unlock to bypass that uncertainty.

Transfer-owned locks and destination holds have no ordinary age-based release.
Only eligible orphan standalone-export locks use the expiry scan. A delayed job
status check does not cancel Lua work.

## Back up a deployment

Use the backup procedure for your Clusterio or clusterio-docker deployment. Retain
its configuration, installed package versions and lockfile, mod packs, gateway mod,
controller data, authentication material, instance saves and plugin recovery journals.
For Docker deployments, also retain the resolved mounts and image identities.
Stop the affected deployment before copying its persistent stores as one checkpoint.
Keep licensed client files and credentials private. Copy backups to independent
storage and check archive integrity.

Resolve the stores used by your actual installation; do not assume the directory
layout or volume count of a test fixture. `docker compose down -v` is not a backup
command: it deletes managed volumes.

Restore into fresh, separately named resources first. Keep the original resources
stopped until the restored worlds, journals, settings, authentication and assets
have been checked. Verify the saved generation, physical cargo and another transfer;
seeing an instance already running is not proof that it loaded the checkpoint.

An earlier save of one destination after release, loss of journals, and arbitrary
mixed-generation backups require separate investigation. Passing a complete
checkpoint restore does not prove those scenarios safe.
