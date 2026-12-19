# Tests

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

The Gallery suite replaces both worlds with the saves in the
[manifest](lab-gallery/manifest.json). Run it on disposable instances only.
