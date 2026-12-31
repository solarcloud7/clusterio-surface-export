# Working on Surface Export

- **Preserve the player's outcome.** State what must survive and which world should own it.
  Flag conflicts between the owner's decisions, code, tests, dashboard and documentation.
  Only the owner can narrow the goal. Never weaken an expectation to make a test pass.
- **Protect the source.** Failed reads and missing evidence mean **unknown**.
  Keep unknown distinct from false, zero, empty and unsupported. If required state or
  ownership is uncertain, keep the source protected and report the gap.
- **Separate evidence from explanations.** Distinguish what was measured in Factorio,
  documented for the pinned API, inferred, and decided by the owner. Treat explanations
  as hypotheses until tested.
- **Establish the reference first.** Measure both worlds before transfer and
  compare the arrival and resident against their originals. Keep natural drift
  visible. A successful transfer alone cannot establish fidelity.
- **Reuse evidence.** On start or resume, check the conversation, `git log`
  and [prior findings](tests/lab-gallery/findings.md). Before repeating an experiment,
  state the open question and which decision the result could change.

One agent owns investigation through verification by default. Use independent review
when requested. Follow the [shared checklist](tests/verification-checklist.md), fix the first
place behavior changes and keep each production fix in its own commit.

## Lessons we paid for more than once

Working with the game:

- **The game changes values too.** Before adding a check that can refuse a ship, list what
  circuits, the hub, pending orders and other machines write to that value. A circuit rewrites
  filters, recipes and limits even on stopped machines.
- **A stopped or paused ship is not still.** Accumulators, combinators, the hub, cargo pods and
  building go on. Write and compare such values in the same tick.
- **Order of restoring:** foundation, other floor, machines, ghosts. Modules and running beacons
  before heat and ingredients. Hub cargo before open orders. Orders for items last.
- **A new machine is not empty.** It can start with a random name, free fuel or a circuit
  section. Write "none" back as well.
- **A filter without a quality means any quality.** Never fill in normal.
- **Read a value back after writing it.** The game may cut it to a limit without an error.
- **Shared things belong to the destination.** Named lists and research stay as they are there.
- **Use ids.** Names repeat, and platform numbers are used again.

Working with the tools:

- Lua goes to the game as one line, so a comment removes everything after it.
- Editing a tracked file during verification makes its result worthless.
- Report a command's exit code. Its last line can look fine after a failure.
- Use the 5 root commands: `npm run check`, `npm run test`, `npm run verify`, `npm run gallery`, and `npm run doctor`.
- Before trusting a live result, run `npm run doctor`: a server may still run an older build.
- Test what code does, not which words it contains. Empty output must fail.
