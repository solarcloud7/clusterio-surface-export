# Best practices

Engineering and architecture rules for `clusterio-surface-export`. Each rule says what to do, what to avoid, and why. Pair with [bad-practices.md](bad-practices.md) during code reviews and [MANIFESTO.md](../MANIFESTO.md) for product invariants.

## Decisions

### No shortcuts, no over-engineering

A shortcut leaves out something we know is needed. Over-engineering adds something nobody needs. Ask these questions in this order:

1. **Does it exist already?** Look in Clusterio, Factorio 2.1's Lua API, Node 24, and our own code first. Using it is neither a shortcut nor over-engineering.
2. **Who needs it today?** Name the player flow, admin action, or bug. Nobody? Leave it out.
3. **What happens without it?** Lost ships, duplicated ships, locked platforms, silent corruption, or leaked credentials: do it now, however small the change is.
4. **How hard is it to change later?** Wire message formats, persisted JSON/JSONL schemas, save-side `storage.*` layouts, and public npm exports: take the time now. Internal helpers: take the simplest thing that is right.

- **Simple is allowed, hidden is not.** When the simpler way has a weakness, state it directly and track it.

### Ask the owner when it is the owner's choice

- **Do:** look up facts in the code yourself. Ask about what the owner or players notice: UX wording, defaults, public behavior, and release policy.
- **Avoid:** asking what the code can answer, or quietly deciding product choices on the owner's behalf.

## Failures

### An error is ours unless we refused on purpose

- **Do:** separate deliberate refusals (unlinked route, flying platform, auto-pause on, quarantined copy) from unexpected faults (disk full, session lost, broken JSON).
- **Avoid:** blaming the player or treating an unknown error as a clean refusal that authorizes unlocking or deleting a platform.

### Different problems look different

- **Do:** return discriminated unions for distinct outcomes (e.g., `held` vs `released` vs `no_hold` vs `invalid` vs `unavailable`), each carrying its structured reason.
- **Avoid:** collapsing distinct failure modes into `{ success: false, error: string }` and matching English error text downstream.

### Keep the cause

- **Do:** attach `{ cause: error }` when rethrowing or log the original error + stack where caught.
- **Avoid:** `catch { return undefined; }` or silent fallbacks without a comment explaining why no action is needed.

### Users get the next step, the log gets the details

- **Do:** tell the player or admin what failed and what to do next. Log the full technical reason, file path, and stack on the controller/instance.
- **Avoid:** leaking raw filesystem paths or stack traces into UI banners, or printing "Something went wrong" with nothing in the log.

### In Lua, use the error that `pcall` returns

- **Do:** capture and log the second result of `pcall`. Inside per-entity loops, log each distinct error once and count repeats.
- **Avoid:** bare `pcall(f)` or `local ok = pcall(f)` that discards the error. Probes expected to fail must explain why in a comment.

## Logs

### Use the level that Clusterio defines

| Level | Use it for | Example here |
| --- | --- | --- |
| `error` | Unexpected failure somebody must fix (include stack) | Unhandled exception during transfer recovery |
| `warn` | Continues, but not as intended | Destination offline during background check |
| `audit` | Explicit user/admin action | Transfer started, gateway link changed, quarantine resolved |
| `info` | Rare lifecycle status, never per-tick spam | Transfer state transition, startup recovery complete |
| `verbose` | Diagnostic detail hidden by default | Per-chunk upload progress |

- **Repeats:** log a recurring failure once until the reason changes or it recovers (`FailureLog`).
- **Never hide real diagnostics:** log actual platform names, instance IDs, transfer IDs, and concrete reasons. Never log secrets, auth tokens, or credentials.

## Code Architecture

### One reason to change

- **Do:** split a function or file when describing its job requires "and". Keep protocol DTOs, persistence stores, domain orchestration, and Clusterio RPC adapters separate.
- **Order for refactors:** first verify or add characterization tests for today's behavior, then move/extract code with zero behavior change, then tighten contracts/behavior. Keep structural moves and behavior changes in separate pull requests.

### The name says what, the body says how

- **Do:** move non-trivial blocks into named functions that describe their purpose so callers read like sentences.
- **Avoid:** deeply nested 200-line handlers or cryptic one-liners.

### Tell, don't ask

- **Do:** let each store or domain object own its invariants and persistence. Tell it what transition happened; let it update its map, persist to disk, and notify dependents in one place.
- **Avoid:** exposing raw mutable `Map`s across five classes so every caller has to remember to mutate the map, persist the file, and notify holds/subscriptions separately.

### An action returns the new state

- **Do:** return the structured outcome of an action (never a live internal object the caller might mutate). When only part succeeded, return which part.
- **Avoid:** fire-and-forget `void` mutations on critical durability boundaries, or query functions that also mutate state.

### Derive, don't store

- **Do:** compute derived flags (settled, busy, protected, awaiting recovery) from the single authoritative state.
- **Avoid:** storing 4–5 overlapping boolean/status flags (`status`, `awaitingLateVerdict`, `timingPendingRecovery`, `rollbackPending`, `cancelledBy`) that can drift out of sync across crash boundaries.

### Send an event, don't poll

- **Do:** push state changes through Clusterio events/subscriptions when the producer knows something changed.
- **Limit:** timers are justified for retry backoff, bounded per-tick Lua work, or liveness checks across process restarts—document why no event suffices.

### One source for each rule

- **Do:** export each limit, constant, wire contract, or parser from the single module that owns it.
- **Avoid:** copying constants or status strings across controller, instance, web UI, and Lua.

### Name a fixed set of values once

- **Do:** define fixed string sets once with `as const`, derive the TypeScript union type from it, and end exhaustive `switch` statements with `satisfies never`.
- **Avoid:** plain `string` for state machines or repeating the same string literals in multiple files.

### Let the compiler refuse mistakes

- **Do:** keep strict TypeScript checking everywhere; use `unknown` and narrow it instead of `any`.
- **Avoid:** `as any`, `as unknown as`, or unchecked casts without an inline invariant comment.

### Strict when saving, forgiving when reading

- **Do:** refuse invalid mutations before writing; never overwrite a damaged file. When reading append-only logs (like the audit ledger), keep valid lines and warn on corrupt ones.

## Tests

| Kind | Question |
| --- | --- |
| **Characterization** | What does the real system do today, across real files and restarts? (Doubles as living behavior documentation.) |
| **Contract** | Do Node, Lua, and Clusterio wire/storage formats still agree? |
| **Workflow** | Do start, transfer, failure, restart, and cleanup work together end-to-end? |
| **Real game (Gallery)** | Does the physical Factorio 2.1 world match without stand-ins? |

### Real code first, a mock last

1. **Real `ControllerPlugin` + real temp disk** (`test/controller-harness.cjs`) for controller workflows and restarts.
2. **Real Lua 5.2 tests** (`tests/lua/*.lua`) and **real Factorio Gallery** (`npm run gallery`) for game behavior.
3. **Small typed stand-ins** only at the Clusterio/RCON network boundary—never mock out the persistence layer you are trying to verify.

### Test from the outside

- **Do:** assert on observable outcomes: RPC replies, persisted disk files, audit rows, transfer summaries, and world state across restarts.
- **Avoid:** shallow mocks that pin internal method call order and let broken persistence or crash-recovery bugs pass.
- **Name tests as specs:** state the situation and the outcome (e.g. `"claimed cut fails closed when destination job is still running"`).
- **See each test fail:** when fixing a bug, confirm the regression test reproduces the failure before the fix.
