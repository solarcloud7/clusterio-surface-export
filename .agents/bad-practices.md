# Bad practices to look for

Review checklist for `clusterio-surface-export`. Use this alongside [best-practices.md](best-practices.md) and [MANIFESTO.md](../MANIFESTO.md) when writing or reviewing any PR.

For each finding, cite the exact file and line, explain what breaks and for whom, and give the concrete fix.

## Failures & Recovery

- [ ] **The reason is thrown away.** `catch { throw new Error("Failed") }` hides whether the disk was full, the file was corrupt, or the instance was offline. Keep `{ cause }` or log the cause first.
- [ ] **Nothing is logged.** A `catch {}`, early `return`, or silent fallback hides a failure somebody needs to act on. Intentional silent fallbacks must say why in a comment.
- [ ] **Fire-and-forget on a durability boundary.** Calling `void persist...()` before sending a network/RCON action lets a crash drop the recovery record.
- [ ] **A timeout or missing reply authorizes unlock or delete.** Neither an elapsed timer nor an unavailable peer proves absence. Fail closed until live evidence agrees.
- [ ] **The same line repeats.** A recurring error in a poll loop or per-entity Lua loop must log once per reason (`FailureLog` / repeat counter).
- [ ] **The log leaks secrets or hides real diagnostics.** Never log tokens or credentials; never redact platform names, instance IDs, or transfer IDs that operators need.
- [ ] **Our own failure is reported as the caller's mistake.** Separate deliberate refusals from internal/disk/network failures.
- [ ] **Lua `pcall` hides the error.** Bare `pcall(f)` or `local ok = pcall(f)` drops the error message. Capture and log it (or document an expected probe).

## Types & Contracts

- [ ] **`any` or an unsafe cast hides a mistake.** `as unknown as` and unguarded `(err as Error)` defeat type checking. Narrow `unknown` instead.
- [ ] **String-matching error text for control flow.** Return a discriminated union instead of parsing English error strings across modules.
- [ ] **A fixed set of states is typed as `string` or duplicated across files.** Define `as const`, derive the union, and exhaustively check with `satisfies never`.
- [ ] **A file is excluded from type checking.** Check `tsconfig.node.json` and `tsconfig.browser.json`.

## Structure & Architecture

- [ ] **God file or god function doing several jobs.** If describing it requires "and", split it. Keep structural moves and behavior changes in separate PRs.
- [ ] **Shared mutable map soup ("Ask, decide, mutate").** Callers reaching into raw `Map`s on `plugin` and manually calling `persist*` / `notify*`. Encapsulate transitions in an owned store (*Tell, don't ask*).
- [ ] **Overlapping stored flags that drift apart.** Derive state from one source of truth instead of maintaining parallel booleans (*Derive, don't store*).
- [ ] **A rule, limit, schema, or string exists twice.** Export it from the single file that owns it.
- [ ] **Polling when an event exists.** Prefer events; every timer needs a comment explaining why no event exists.
- [ ] **Code relies on another module's internals** (private fields, deep paths, or prototype hacks).
- [ ] **Rebuilding what exists already** in Clusterio, Factorio 2.1, Node 24, or our own modules.
- [ ] **Speculative code nobody needs today.** Name the bug, player flow, or admin requirement it serves.

## Tests

- [ ] **Shallow mocks that pin internal call order instead of observable outcomes.** Prefer real `ControllerPlugin` + real temp disk (`controller-harness.cjs`), Lua 5.2 tests, and Gallery.
- [ ] **A fake is kinder than the real system** (e.g., always succeeding disk writes or returning different shapes than real Lua).
- [ ] **A test passes even when the bug is reintroduced.** Verify the test actually catches the failure.
- [ ] **Code is split without characterization tests** passing unchanged before and after.
- [ ] **Vague test name** ("works", "handles errors") instead of naming the situation and expected outcome.

## Reviews & Hygiene

- [ ] **Public repo depends on or mentions private sibling paths.** `clusterio-surface-export` must stay 100% self-contained for external contributors and GitHub Actions CI.
- [ ] **"It works" reported as "reviewed".** Review structure, types, crash windows, duplication, and unnecessary complexity—not just green tests.
- [ ] **Test results older than the last edit.** Rerun affected checks after every change.
- [ ] **Pull request mixes unrelated subjects** or bundles structural moves with risky behavior changes.
