# Clusterio Surface Export

Transfer Factorio Space Age space platforms between Clusterio instances — preserving
tiles, entities, inventories, belt cargo, fluids, circuits, settings, and passengers
with bounded per-tick work and fail-closed source protection.

This repository contains the Clusterio TypeScript plugin (`@solarcloud7/plugin-surface-export`),
its save-patched Lua module, and the companion [gateway mod](https://mods.factorio.com/mod/surfexp_gateways)
(`surfexp_gateways`).

**Status: pre-1.0 beta.** Production use requires testing upgrades and backups for your cluster;
see [deployment](docs/admins/deployment.md) and [recovery](docs/admins/recovery.md).

## Documentation

- **Players:** [Transfer platforms](docs/users/transfers.md) · [Transaction logs](docs/users/transaction-logs.md) · [Restored saves](docs/users/restored-saves.md)
- **Admins:** [Deployment](docs/admins/deployment.md) · [Configuration](docs/admins/configuration.md) · [Commands & permissions](docs/admins/commands.md) · [Passenger transfer](docs/admins/passenger-transfer.md) · [Cluster pause](docs/admins/cluster-pause.md) · [Backups & recovery](docs/admins/recovery.md)
- **Contributors:** [Manifesto](MANIFESTO.md) · [Factorio 2.1 subsystem tricks](docs/factorio-subsystems.md) · [Tests](tests/README.md)

## Releases

Green pushes to `main` automatically publish an isolated `@canary` build (`0.0.1-canary.<run>`).
Beta (`@beta`) and stable (`@latest`) releases are promoted manually from the same built tarball
via GitHub Actions (`ci.yml`). Check the [releases page](https://github.com/solarcloud7/clusterio-surface-export/releases)
for the tested Factorio, Clusterio, and `surfexp_gateways` versions of each release.

## Development commands

Run from the repository root with Node 24:

| Command | Purpose |
|---|---|
| `npm run check` | Fast local verification without starting game servers (`verify --quick`) |
| `npm run test` | Repository and tooling unit tests (`tests/**/*.test.mjs`) |
| `npm run verify` | Branch-scoped verification (adds plugin, Lua, and Gallery suites as needed) |
| `npm run gallery` | Live disposable-server Gallery transfer tests |
| `npm run doctor` | Read-only check of prerequisites, engine pins, fixtures, and build freshness |

## Repository layout

| Path | Purpose |
|---|---|
| [docker/seed-data/external_plugins/surface_export/](docker/seed-data/external_plugins/surface_export/) | Controller, instance bridge, CLI, web UI, and Lua module |
| [docker/seed-data/mods-src/surfexp_gateways/](docker/seed-data/mods-src/surfexp_gateways/) | Factorio gateway mod prototypes and graphics |
| [plugins/cluster_pause/](plugins/cluster_pause/) | Optional cluster-wide empty-server pause plugin |
| [tools/](tools/) | Build, release, cluster management, and test runners |
| [tests/](tests/) | Unit tests, Lua 5.2 tests, and Gallery integration fixtures |
| [docs/](docs/) | User, admin, and contributor documentation |

Use [Issues](https://github.com/solarcloud7/clusterio-surface-export/issues/new/choose) for bug reports
and [Discussions](https://github.com/solarcloud7/clusterio-surface-export/discussions) for questions.

## License

[MIT](LICENSE.md).
