# Transaction logs and performance

Open **Surface Export → Transaction Logs** to inspect transfers, exports, and imports.
Select a platform on the left (most recently active first) or filter by name, instance, or
operation ID. The selected report stays open as new events arrive.

## Outcomes and recovery

- **Completed:** Destination validated, source deleted, and destination released.
- **Completed with a warning:** Platform and cargo arrived, but a post-release step (such as
  furnace crafting progress, burner heat beside an unpowered efficiency beacon, or circuit
  memory) could not be restored. Each warning names the entity and position; warnings may
  appear a few seconds after completion.
- **Transfer failed:** The destination copy was discarded (if created). The **Recovery** line
  shows whether the source platform was unlocked cleanly (**Rollback succeeded**) or still
  needs attention.
- **Cleanup needs attention:** Source deletion or destination cleanup did not complete cleanly.
  An admin should inspect before manually unlocking or deleting anything.
- **Queued / Waiting / Status unavailable:** Non-terminal states. Queued transfers show which
  server they are waiting on and why. **Status unavailable** means the controller cannot
  currently reach the instance to confirm job state — wait for connectivity before retrying.
- **Result unknown:** Set only when an admin uses **Close without a result** on an import
  whose server no longer has the job record, freeing the server's queue. If a late result
  arrives afterward, it is still recorded.

The overview separates **Entities**, **Items**, and **Fluids** checks. An entity or belt
mismatch rejects a transfer even when aggregate item and fluid totals match.

## Timing and Performance

- **Timing tab (per operation):** Shows measured millisecond stages per process clock
  (controller, instance, source Lua, destination Lua). Because each process uses its own
  monotonic clock, compare stages within the same clock — do not add overlapping controller
  wait spans to Lua execution spans. Use **Compare with** to diff against another finished
  operation of the same kind on the same instance.
- **Performance tab:** Compares two finished operations (**Baseline A** vs **Comparison B**)
  by elapsed time, Lua execution time, or inter-batch gaps. To capture per-batch timing
  samples on future transfers, enable **Individual batch timings** (`profile_batches`) under
  **Settings → Work & profiling** and restart the instance.

## Downloads and retention

Under **Files & recovery**:

- **Download platform:** Downloads the stored platform snapshot JSON (can be re-imported).
- **Download diagnostic report:** Downloads audit, validation, and timing data for
  troubleshooting (cannot be re-imported as a platform).
- **Restore from snapshot:** Recreates a platform on a destination from the retained snapshot
  without touching the original transfer record.

Payload storage (`max_storage_size`) and detailed log retention
(`transaction_log_detail_entries`) are configured independently. If a storage or log file on
the controller is unreadable, the UI reports it as unreadable rather than expired; see
[recovery](../admins/recovery.md#when-the-controller-cannot-read-or-save-a-file).
