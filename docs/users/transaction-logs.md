# Read transaction logs

Open **Surface Export → Transaction Logs** to inspect transfers, exports and
imports. Choose a platform from the platform list, which puts the most recently
active platforms first, or search by platform, instance or operation ID, then select
an operation from the list. Filters apply to the loaded history; the count shows
that scope.

## Outcome and recovery

The outcome describes the attempted operation. Recovery describes what happened
after a failure. A **Transfer failed** outcome whose Recovery reads **Rollback
succeeded** remains a failed transfer: recovery does not turn the rejected
destination into a successful one.

The overview separates entity, item and fluid evidence. Matching cargo totals do
not prove that every entity was placed or configured correctly. An entity or belt
restoration failure can reject a transfer while item and fluid audits pass.
Open the matching tab for the recorded rows and any structural evidence.
Older or incomplete records may have no detailed evidence; absence is not a pass.

**Completed with a warning** means that the platform and its cargo arrived, but something
could not be put back after the original was deleted, for example stored charge, heat or
the progress of a craft. The transfer lists each case. A warning can appear some seconds
after the transfer was completed. See
[completed with a warning](../admins/recovery.md#when-a-transfer-completed-with-a-warning).

**Queued**, **Waiting** and **No progress observed** are not terminal failures.
If a **Queued** transfer waits for a server, it says which one and why: the server is busy
with another platform, or it has started and still checks its platforms. If it cannot
start because the controller cannot save its queue, the page says so and names the file.
The transfer starts by itself after an administrator has solved the problem.
**Status unavailable** means the controller cannot confirm current work. It does
not establish that the work stopped or that resubmission is safe. Unresolved
cleanup may continue to reserve the participating instances.

An upload can stay on **Status unavailable** because its server no longer has the result.
An administrator can then press **Close without a result**. Look on the destination first
whether the platform arrived. The upload then shows **Result unknown**, which is neither
completed nor failed, and waiting transfers of that server can start. If the result
arrives after all, the history shows it. See
[close an upload without a result](../admins/recovery.md#close-an-upload-without-a-result).

## Timing

The Timing tab separates Clusterio orchestration, instance handling and Lua work.
Each waterfall uses measured milliseconds on its own local clock. Start, end and
elapsed interval belong to that clock; bars from different processes are not
aligned to a shared timeline.

- An inclusive handler interval can include waiting for another process.
- A Lua phase's elapsed interval can include waits between batches. Its accumulated
  execution time excludes those waits.
- Exact tick boundaries and batch counts describe scheduling. Zero elapsed ticks
  can still contain expensive work. Ticks are not milliseconds.
- Missing boundaries produce no duration bar. Overlapping parent and child spans
  must not be added as exclusive processing time.

The headline duration covers the controller's observed operation through its
terminal result, including required cleanup acknowledgements. A source-initiated
or stored-export transfer can begin observation after export work already occurred.
Restarted observations do not form one continuous measured clock. Historical
records may have only older timestamps; they cannot reconstruct precise Lua time.

## Downloads and retention

**Download platform** retrieves an available stored payload. **Download diagnostic
report** includes retained audit, timing and recovery information for investigation.
Review reports before sharing: platform names, player information and game content
can be sensitive.

Payload downloads and detailed logs have separate retention settings. A summary
can remain after its payload or detailed rows are removed. An unavailable payload
disables snapshot restoration with an explanation.

A snapshot or a detail that the controller could not read is shown as unreadable, not
as expired. It may still be in the file: tell an administrator before you give up on
the platform. See [files the controller cannot read](../admins/recovery.md#when-the-controller-cannot-read-or-save-a-file).

Restoring creates a new import
record; it does not overwrite the original failure or replay source deletion. The new
record says whether the restored platform is the same as its stored copy and lists what
differs or could not be compared.
