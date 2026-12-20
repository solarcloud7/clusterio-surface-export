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
- **Reuse evidence.** On start or resume, check the conversation, `npm run handoff -- --offline`
  and [prior findings](tests/lab-gallery/findings.md). Before repeating an experiment,
  state the open question and which decision the result could change.

One agent owns investigation through verification by default. Use independent review
when requested. Follow the [shared checklist](tests/verification-checklist.md), fix the first
place behavior changes and keep each production fix in its own commit.
