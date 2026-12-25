# Read transaction logs

Open **Surface Export → Transaction Logs** to inspect transfers, exports and
imports. Choose a platform from the platform list, which puts the most recently
active platforms first, or search by platform, instance or operation ID, then select
an operation in **Recent activity**. The filters and count cover the loaded
history. New arrivals leave the selected report open. It also stays open when its
operation finishes and no longer matches the filters. **Clear filters** returns to
the newest operation.

## Outcome and recovery

The outcome describes the attempted operation. Recovery describes what happened
after a failure. A **Transfer failed** outcome whose Recovery reads **Rollback
succeeded** remains a failed transfer: recovery does not turn the rejected
destination into a successful one.

The overview separates entity, item and fluid evidence. Matching cargo totals do
not prove that every entity was placed or configured correctly. An entity or belt
restoration failure can reject a transfer while item and fluid audits pass.
Select **Entities**, **Items** or **Fluids** to inspect the recorded rows and any
structural evidence. **All checks** returns to the overview. A statement about
source deletion and destination activation reflects the controller's retained
completion event.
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

Open **Timing** and choose a measured Lua stage. **Compare with** lets you
select another loaded, finished operation of the same kind. A comparison requires
a single matching completed measurement on the same instance, in the same role
and stage. Each bar shows elapsed time and measured execution. The remainder can
include gaps between batches. The measurements alone cannot tell you what caused
a delay or whether the workloads were identical.

**Recorded steps** separates Clusterio orchestration, instance handling and Lua work.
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

## Compare operations in Performance

Open **Surface Export → Performance** with permission to view transaction logs.
**Comparison B** is the operation to inspect. **Baseline A** is optional.
The initial comparison uses the newest completed operation and an earlier one
of the same kind and route when available. Search by name, date or operation ID.
**Swap records** reverses the comparison. **Reset** returns to the current defaults.

The tab initially highlights the largest absolute change in elapsed time among
comparable Lua stages with equal tick counts. If there are none, it shows B's
longest measured Lua stage. Select a row under **Where time went** to inspect
another stage. Rank by elapsed time, execution, other elapsed time, or change
at equal tick counts. A dash means no unique matching measurement was available.

The changes are B minus A, calculated before rounding. Other elapsed time is
elapsed minus measured execution. It can include pauses between batches. When
complete individual samples exist, the tab reports the measured gaps and the
longest one. The records alone cannot identify why a gap occurred. For future
samples, open **Profiling settings**. Choose each server, enable **Individual batch timings** under **Work & profiling**, then review and save. Restart the affected servers and confirm **Running On**.
Changing the setting cannot add samples to existing records.

Expand **All recorded steps by clock** for the controller, instance and game
timelines. A controller waiting for a reply can be observing the same interval
in which the game is working. Adding those durations would count time twice.

## Downloads and retention

Open **Files & recovery** to check the stored snapshot separately from the report.
**Download platform** retrieves an available stored payload. **Download diagnostic
report** includes retained audit, timing and recovery information for investigation.
Open **Diagnostics** for the operation ID, validation evidence and event history.
Review reports before sharing because platform names, player information and game content
can be sensitive.

With transfer permission, **Import file or blueprint** opens the same import
dialog available from Gateways. A diagnostic report cannot restore a platform.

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
