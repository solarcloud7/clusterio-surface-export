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
- **Establish the reference first.** Measure the original game and what changes
  without a transfer. Compare the live arrival against both. Account for unreadable
  state. Test counts and a successful transfer cannot establish fidelity.
- **Keep fixes small.** Reproduce one example and fix the first place behavior changes.
  Existing fixtures and tooling describe previous experiments. Recheck their assumptions.

Use the [shared verification checklist](tests/verification-checklist.md) for the affected behavior.
Lead reviews with the most consequential findings and their evidence. Give plans a clear test of success.
