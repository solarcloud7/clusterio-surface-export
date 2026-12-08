# Tests

Use [test selection](../docs/developers/testing.md) for commands, prerequisites and
independent comparisons, [fixtures](../docs/developers/fixtures.md) for gallery
maintenance, and [CI](../docs/developers/ci.md) for the automated workflow.

| Directory or runner | Scope |
|---|---|
| `tests/integration/gallery-suite/` | Live Gallery regressions on the configured cluster; discover with `node tools/tests/run-integration-tests.mjs --list`. |
| `tests/lua/` | Standalone Lua regressions with simulated engine objects. |
| [Gallery](lab-gallery/) | Baked save manifests, pads and physical observations. |

Plugin Node regressions live under
`docker/seed-data/external_plugins/surface_export/test/`.

For local Lua checks, `./tools/tests/run-lua-tests.ps1 -List` lists the existing
CI selection; `-Test tests/lua/chunk-operation-isolation.lua` runs one check in
Lua 5.2 inside an isolated Docker container. Its elapsed time includes startup and
is not Factorio profiling. Host-only test loaders are not evidence of availability
inside Factorio's sandbox.

Paths under `ci-artifacts/` refer to ignored local evidence and may be absent in a
fresh checkout. A missing artifact is unavailable evidence, not a passed test.

The Gallery suite reloads worlds. Read its setup and cleanup; do not run it blindly
against valuable saves. The older standing labs are available in Git history at
`labs-archive-2026-07-19`; their historical assertions must be checked before reuse
on a new engine.
