# Surface Export Manifesto

This document is the single source of truth for **what Surface Export is**, **what is non-negotiable**, **what is out of scope**, and **which historical rules are repealed**. When code, tests, docs, or checklists disagree with this manifesto, this manifesto wins.

---

## 1. Why Surface Export exists

Move Factorio Space Age platforms between Clusterio instances so a platform arrives **functionally intact**—items, fluids, tiles, settings, wires, and passengers—with **no loss, no duplication, and no server lag or player disconnects**, and ship it cleanly to production.

---

## 2. Non-negotiable product rules

- **Match what Factorio does.** When behavior is ambiguous, follow the game's own rules (for example: shared named logistic groups join the destination's existing list without overwriting it; recycler output slot distribution does not matter as long as the items match).
- **Keep per-tick work bounded.** Never replace a multi-tick / budgeted step with a 1-tick whole-platform or whole-belt sweep that stalls simulation or disconnects players. Before changing how a transfer phase is split across ticks, read the subsystem's design and measure tick cost on a large ship. Performance beats chasing microscopic noise.
- **Protect the source on real uncertainty.** Unknown or failed required reads must never be treated as empty, zero, or passing. Keep the original protected until destination validation and ownership handoff succeed cleanly.
- **Never mutate the destination world's forces or research.** Servers in a cluster are expected to run matching mods and research. Multi-force transfers and cross-research compensation are out of scope for v1. (Temporary same-tick bonus lifts used strictly to fill an arriving inserter hand or machine slot must be restored before the tick ends.)
- **Roll forward pre-1.0.** Do not accumulate permanent backward-compatibility shims or legacy schemas unless a real user save requires it.
- **Out of scope:**
  - Creatures and enemies (biters, spawners, worms, pentapods, demolishers).
  - Historical counters (finished craft counts, turret kills/damage).
  - Speculative failure modes that have never occurred in real play and cannot be reproduced or tested cleanly.

---

## 3. Repealed historical rules

The following rules accumulated over earlier iterations and are **explicitly repealed**:

- **"Privacy" in logs, errors, and notices.** Privacy is not a goal here. Keep credentials, API tokens, and passwords redacted; **always include** platform names, player names, server names, positions, and exact failure reasons in logs, Discord notices, and user-facing errors. Never add tests that demand hiding names or reasons.
- **Speculative defensive churn.** Do not build recovery layers, settings, or guards for hypothetical problems without a concrete failure scenario and a real test.
- **Drifting developer prose and self-policing bureaucracy.** Prefer concise contractual tests and code-anchored references over sprawling prose diaries, duplicated checklists, or per-comment approval registries.
- **Infinite fidelity perfectionism without a finish line.** Chasing tens of thousands of unread API probes or harmless engine tick drift is not a release blocker. Ship against a finite, gameplay-meaningful contract.

---

## 4. Verification and testing philosophy

- **One clean verification path, not competing suites.** Keep contractual and characterization tests lean and non-overlapping. Avoid running 15 separate server boots for checks that belong in one fixture pass.
- **No runtime-built bloat fixtures when banked saves work.** Test fixtures belong in banked saves or deterministic code-generated saves, not ad-hoc runtime RCON scaffolding.
- **Fast iteration, full proof once.** Use fast unit/Lua checks while iterating; run the full multi-container Gallery verification once when the change is complete.
- **Keep this public repository self-contained.** GitHub Actions CI and external contributors must be able to build, lint, and test this repository without any private external tools.

---

## 5. Engineering discipline

- **Simple first.** Pick the smallest, clearest design that satisfies the requirement. Evaluate tradeoffs by maintenance cost, lines of code, and tick/startup impact.
- **One source of truth.** Do not duplicate rules, limits, schemas, or helper logic across scripts, docs, and tests.
- **Preserve the hard-won Factorio tricks.** Every Factorio subsystem (belts, fluids, beacons/heat, furnaces/recyclers, hub requests, circuit memory, inserters, hidden tiles, locks/holds) has specific engine quirks documented in [docs/factorio-subsystems.md](docs/factorio-subsystems.md). Read the relevant entry before refactoring that subsystem.
