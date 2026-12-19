# Working on Surface Export

Keep small fixes small. For a review, lead with the most consequential findings, evidence and suggested fixes. For a plan, describe the work and how to tell when it is done.

## Start with the player

- Check the branch, revision and pending changes. Preserve unrelated work. For a PR, identify its actual base and head.
- State what the player must keep, which world should own it and how to observe the outcome. Reproduce the problem and trace one example to the first place the behavior changes. Fix it there.
- Preserve the owner's acceptance criteria. If code, tests, the dashboard or documentation disagree, show the discrepancy. Only the owner can narrow a goal. A failing test gives no authority to change its expectation.
- Start with [the project overview](README.md) and [the test guide](tests/README.md). Follow the affected path through the Clusterio plugin, save-patched Lua module or gateway mod. Check the pinned Factorio API when a property is involved.

## Prove what survives

- A failed read or missing evidence means **unknown**. Preserve the distinction between unknown, false, zero and empty. When required state or ownership is uncertain, protect the source and report the gap.
- Use the shared Gallery harness for real transfers. Read the original and resulting worlds through Factorio independently of the serializer, payload and restore helpers. Choose an example where a plausible loss would be visible. Share the world setup and measurements across cases.
- Check ownership as well as values. On success verify release at the destination and deletion at the source. After a confirmed refusal verify the unchanged, unlocked original and absence of the rejected copy. [Copy and recovery operations](docs/admins/recovery.md) have different ownership rules.
- Keep the player's expectation readable in the test. Demonstrate how it catches a realistic regression. Record intent in the dashboard and generate support claims from measured results. Distinguish wanted, mapped and verified.

## Verify the affected behavior

- Use Node 24 from the root. Inspect `npm run verify -- --plan`, run focused checks while iterating and use `npm run verify` for the change. For transfer changes confirm that Gallery ran. Use `npm run gallery` for an isolated run or `npm run verify -- --all` for the full suite.
- The raw integration runner can replace both worlds. Use disposable infrastructure. Keep test builds out of mounted development output. Keep credentials, private saves and unrelated changes out of commits and reports.
- For operational work, check the target and current state first. Preserve matching saves and journals before recovery. Verify the outcome in both games before retrying an uncertain operation. Keep testing, deployment, merging and publication separately authorized.

## Hand off

Review the full diff and rerun affected checks after fixes. Use `npm run handoff -- --offline` for a local summary. Report the revision, checks, skipped or unknown behavior, any changed expectations and the next useful step. Distinguish local verification from what is running on a cluster.
