# Clusterio Surface Export

Transfer Factorio Space Age platforms between Clusterio instances. The project
contains a TypeScript plugin, a save-patched Lua module and the gateway mod.

Install the plugin package into Clusterio and add the
[gateway mod](https://mods.factorio.com/mod/surfexp_gateways) to its mod pack.
Use the [installation guide](docs/admins/deployment.md#release-availability)
to install the newest [release](https://github.com/solarcloud7/clusterio-surface-export/releases) explicitly. This repository's Docker
setup is for development and tests. Use [Clusterio](https://github.com/clusterio/clusterio#installation) or
[clusterio-docker](https://github.com/clusterio/clusterio-docker) to host the cluster.

**Status: development / pre-production.** A release needs a passing
[Gallery](tests/README.md), which transfers test ships between real servers. Upgrade
compatibility, disaster recovery and supported operating limits remain open.

## Start here

- [Use gateways and transfer platforms](docs/users/transfers.md)
- [Read outcomes and audit evidence](docs/users/transaction-logs.md)
- [Understand what happens when a server loads an older save](docs/users/restored-saves.md)
- [Install and update the Clusterio plugin](docs/admins/deployment.md)
- [Configure the plugin](docs/admins/configuration.md)
- [Back up and recover worlds](docs/admins/recovery.md)

The [documentation index](docs/README.md) also links to commands, permissions,
passenger transfers and cluster pause.

## What it does

The plugin captures supported entity state, tiles, inventories, belt items, fluids
and connections. It restores them in stages, validates destination cargo and
coordinates source deletion and destination release. Standalone export/import and
explicit snapshot recovery create copies and have different ownership behavior.

Gateways shows queued and active operations. Transaction Logs retains summaries,
audit evidence and measured timings according to configured limits. Controller
settings and per-instance batching/diagnostic settings have separate owners.

Lua runs synchronously inside each callback. Jobs share deterministic work limits
and yield at selected boundaries; native codec calls and large individual work
units can still stall simulation. Ticks and measured milliseconds are separate.

## Verification and limits

Use the [coverage checklist and targeted checks](tests/README.md#reading-coverage-and-targeted-checks)
to review the intended behavior and the evidence for individual properties.

Each page on the [releases list](https://github.com/solarcloud7/clusterio-surface-export/releases), newest first,
names the versions that release was built and tested with. Green pushes to `main`
automatically publish an isolated `@canary` build (`0.0.1-canary.<run>`). Releases use
two-button manual promotion from the same built source tarball (`@beta` pre-release, then
`@latest` production, re-stamping `package.json`, `module/module.json`, and `module/version.lua`). The current seed runtime and dependency pins are in their
configuration; the Docker image revision is in [.env.example](.env.example).

| Root command | Purpose |
|---|---|
| `npm run check` | Fast local checks without starting game servers |
| `npm run test` | Repository and tool unit tests (`tests/**/*.test.mjs`) |
| `npm run verify` | Branch-scoped verification (adds plugin, Lua and Gallery as needed) |
| `npm run gallery` | Live disposable-server Gallery transfer verification |
| `npm run doctor` | Read-only check of prerequisites, pins, build freshness and cluster health |

| Area | Limits |
|---|---|
| Performance | There is no general no-lag, platform-size or transfer-duration guarantee. |

Do not treat an unavailable status as permission to replay an import or unlock a
protected source. Follow [recovery](docs/admins/recovery.md) and preserve both worlds
and their matching journals before intervention.

## Repository map

| Path | Purpose |
|---|---|
| [Plugin](docker/seed-data/external_plugins/surface_export/) | Controller, instance bridge, CLI, web UI and Lua module |
| [Gateway mod](docker/seed-data/mods-src/surfexp_gateways/) | Factorio prototypes and graphics |
| [Tools](tools/) | Build, deployment, diagnostics and test helpers |
| [Tests](tests/) | Regression tests and Gallery fixtures |
| [Documentation](docs/README.md) | Human guides by task and audience |

Use [Issues](https://github.com/solarcloud7/clusterio-surface-export/issues/new/choose)
for actionable bugs and [Discussions](https://github.com/solarcloud7/clusterio-surface-export/discussions)
for questions.

## License

[MIT](LICENSE.md).
