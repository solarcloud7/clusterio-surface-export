# Tests

Surface Export verifies changes at four levels: repository/tooling tests, plugin Node tests,
standalone Lua 5.2 tests, and disposable-server Factorio 2.1 Gallery transfers.

## Commands

| Command | Scope |
|---|---|
| `npm run test` | Repository and tooling unit tests (`tests/**/*.test.mjs`) |
| `npm run check` | Branch-scoped fast checks without starting game servers (`verify --quick`) |
| `npm run verify` | Branch-scoped verification (`--plan` to preview, `--all` for every suite, `--base <ref>`) |
| `npm run gallery` | Disposable two-server Gallery transfer suite (round-trip, state cases, snapshot restore) |
| `npm run gallery -- --negative` | Injected fault suite verifying bad transfers refuse and keep the source intact |
| `npm run gallery -- --reference` | Same-save collision, speaker/circuit, hub-delivery, and full-ship diff checks |
| `npm run doctor` | Read-only check of Node, Git, PowerShell, Docker Compose, pins, fixtures, and builds (`-- --offline` skips Docker/servers) |

Inside [docker/seed-data/external_plugins/surface_export/](../docker/seed-data/external_plugins/surface_export/):

| Command | Scope |
|---|---|
| `npm run build` | Node TS, browser TS, and Vite web bundle |
| `npm run lint` | ESLint (`--max-warnings 0`) + Lua invariants, syntax, Factorio 2.1 API names, `pcall` logging, and tick portability |
| `npm run test` | Plugin Node unit and controller-harness tests (`test/*.test.cjs`) |

Standalone Lua 5.2 tests run in Docker via `./tools/tests/run-lua-tests.ps1` (`-List` to list files,
`-Test tests/lua/<name>.lua` for a single file).

## Dev inspection helpers

```text
node tools/tests/testkit/cli.mjs api LuaEntity.name_tag
node tools/tests/testkit/cli.mjs probe --offline "return game.tick"
```

- `api` queries the pinned Factorio 2.1 API index offline.
- `probe --offline` runs Lua snippets against a disposable copy of the reference save and discards it
  (supports `--wait <seconds>` and `--save <file.zip>`).

## How Gallery works

`npm run gallery` builds the plugin into a fresh `ci-artifacts/verify-*` directory (never modifying
your mounted dev output), starts a disposable controller + two headless Factorio 2.1 servers from
the pinned saves in [docker/seed-data/lab-saves/](../docker/seed-data/lab-saves/README.md), runs the
transfer scenarios, and tears down its containers and volumes afterward. On failure, server logs
are saved to `servers.log` inside the run directory.

- **Gallery control (`npm run gallery`):** Transfers the banked fixtures and the live `state-cases`
  platform round-trip between servers, verifying inventories, item metadata (ammo, durability, armor
  grids, spoilage, blueprints), inserter lanes/filters, ghost requests, beacons/heat, combinators,
  accumulator charge, and snapshot restore (including legacy `2.0.0` format).
- **Negative (`--negative`):** Injects faults (swapped ammo, changed inserter lanes/filters,
  missing ghost requests, unreadable slots, missing tags) and verifies every fault refuses the
  transfer, discards the copy, and leaves the original platform unlocked and intact.
- **Reference (`--reference`):** Boots both servers from the same save to verify name-tag collision
  refusal, speaker volume signal refusal and transfer, wired speaker circuit save/reload, hub
  zero-request delivery to Nauvis, and arrival/resident parity.

## Layout

| Path | Contents |
|---|---|
| `tests/lua/` | Standalone Lua 5.2 unit tests |
| `tests/mods/` | Companion gateway mod Lua tests |
| `tests/integration/gallery-suite/` | Gallery test runner |
| `tests/lab-gallery/` | Gallery scenarios, fixtures, manifests, and assertions |
| `tests/tools/` | Verification, release, and tooling tests |
| `docker/seed-data/external_plugins/surface_export/test/` | Plugin Node/controller/web unit tests |
