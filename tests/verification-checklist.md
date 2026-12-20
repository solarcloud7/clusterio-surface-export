# Verification checklist

Use the checks relevant to the change. Write the player's expectation into the test.
Let reviewers challenge the evidence and let the test decide the outcome.

## Establish the expectation

- [ ] Check the branch, revision and pending changes. Preserve unrelated work.
  For a PR, identify the actual base and head.
- [ ] Read the [owner decisions](../tools/tests/testkit/coverage-triage.json) and
  [Gallery requirements](lab-gallery/requirements.json). Name the behavior to keep,
  which world should own the platform and the observation that would expose a regression.
  Record owner-approved property decisions in the [dashboard](README.md#transfer-support).
  Leave undecided scope open.
- [ ] Check the [pinned API](../docker/seed-data/external_plugins/surface_export/scripts/factorio-api-index.json)
  for the entity type. For compatibility claims, also check the
  [minimum supported API](../docker/seed-data/external_plugins/surface_export/scripts/factorio-api-floor-index.json).
  Reproduce the existing behavior before changing it.

## Measure the behavior

- [ ] Record engine and mod versions, fixture and relevant ticks. Compare identical
  inputs under the same starting conditions, varying only the factor under test.
  To locate precision loss, compare the stored value, encoded text, decoded value
  and restored reading.
- [ ] Read required state before locks or setup can change it. Read it back through
  Factorio after restoration and again after relevant ticks, activation or reload.
  A successful setter can leave the old value in place.
- [ ] Measure the promised state directly. If each ghost must retain its requested
  items, read them on each ghost. Counting ghosts cannot establish that.
- [ ] Check values on both sides of meaningful boundaries. For crafting progress,
  compare zero, an in-flight craft and completion. Track ingredients, output count
  and the tick of delivery with power withheld and restored. Justify any tolerance
  for that property and test that it cannot hide a state transition.
- [ ] Demonstrate that a plausible fault fails for the expected reason and a missing
  reading stays unknown. For example, swapping seven and three rounds preserves
  the total while changing both magazine slots.
- [ ] Before removing a regression test, reproduce its failure with the replacement.
  Keep the original until the replacement catches the same loss for the same reason.

## Verify transfers and ownership

- [ ] Share [Gallery](lab-gallery/) saves and batch compatible observations. Read both
  worlds through the game API independently of the payload and restore helpers.
  Check whether a mismatch actually blocks source deletion or is detected only after arrival.
- [ ] On success, confirm destination release, the matching receipt and source deletion.
  After a confirmed refusal, verify the unchanged, unlocked original and absence of
  the rejected copy. If uncertain, keep protections in place until both worlds and
  the matching transfer records establish ownership. Do not retry while uncertain.
- [ ] Use disposable infrastructure. The raw integration runner can replace both worlds.
  Keep test builds outside mounted development output.
- [ ] Confirm the target and current state before any operational change.
  Preserve both saves and matching journals before [recovery](../docs/admins/recovery.md).
  Copies and recovery have different ownership rules.

## Report the evidence

- [ ] From the root on Node 24, inspect `npm run verify -- --plan`, run focused checks,
  then `npm run verify`. For transfer changes confirm Gallery and the fault run
  executed. See the [test guide](README.md) for isolated runs and full verification.
- [ ] Review the diff and rerun affected checks after fixes. Link the revision and
  run record. Distinguish **measured** results, **documented** API behavior,
  **inferred** explanations and **owner decisions**. Generate [support claims](README.md#transfer-support)
  from matching evidence. Keep wanted, mapped and verified distinct.
- [ ] Report skipped checks, unknowns, changed expectations and the next useful step.
  Separate local results from deployed behavior. Keep credentials and private saves
  out of commits and reports. Verify authorization separately for testing, deployment,
  merging and publication.
