# Tests

Run the root commands on Node 24 with Git and PowerShell 7 (`pwsh`). The isolated plugin,
Lua and Gallery checks also use Docker. CI supplies Lua 5.2, a POSIX shell and Python for
contracts that may skip locally. CI rejects skipped tests and empty Node suites.

## Commands

| Command | Scope |
|---|---|
| `npm run test` | Repository and tooling tests (`tests/**/*.test.mjs`). Run the plugin suites separately. |
| `npm run check` | Branch-scoped checks without game servers. Preview with `npm run check -- --plan`. |
| `npm run verify` | Adds the selected Gallery checks. Use `-- --plan`, `-- --all` or `-- --base <ref>`. |
| `npm run gallery` | Disposable two-server Gallery transfer suite (round-trip, state cases, snapshot restore) |
| `npm run gallery -- --negative` | Runs both the Gallery control and injected faults on separate servers |
| `npm run gallery -- --reference` | Same-save collision, speaker/circuit, hub-delivery, and full-ship diff checks |
| `npm run doctor` | Checks tools, pins, fixtures and builds. `-- --offline` still checks the Compose CLI but skips live probes. |

Inside [docker/seed-data/external_plugins/surface_export/](../docker/seed-data/external_plugins/surface_export/):

| Command | Scope |
|---|---|
| `npm run build` | Node TS, browser TS, and Vite web bundle |
| `npm run lint` | ESLint (`--max-warnings 0`) + Lua invariants, syntax, Factorio 2.1 API names, `pcall` logging, and tick portability |
| `npm run test` | Builds Node and runs `test/*.test.cjs`, including controller workflows and simulated UI tests |

For a focused gateway check, run `npm run build:node` followed by
`node --test test/gateway-config-chunking.test.cjs test/gateway-config.test.cjs`.
The [Cluster Pause plugin](../plugins/cluster_pause/) has its own `npm run lint` and `npm test`.

## Package acceptance

In the Surface Export plugin directory, run `npm run build`, `npm pack --ignore-scripts`,
then `node test/packed-plugin.mjs <path-to-tarball>` with the filename printed by npm.
The check imports the packed Node entrypoints and verifies the files listed by the web
and Lua manifests. It runs independently of the unit suites. CI runs it on pull requests,
pushes to main and manual runs. Each Gallery job extracts the checked build from that archive.

## Standalone Lua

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
