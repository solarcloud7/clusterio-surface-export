# Deployment

Surface Export installs into Clusterio (`>=2.1.2`) as
[@solarcloud7/plugin-surface-export](https://www.npmjs.com/package/@solarcloud7/plugin-surface-export)
paired with the [surfexp_gateways](https://mods.factorio.com/mod/surfexp_gateways) Factorio
mod. You do not need to clone this repository for production hosting; use
[Clusterio](https://github.com/clusterio/clusterio#installation) or
[clusterio-docker](https://github.com/clusterio/clusterio-docker).

## Release channels

Check the [releases page](https://github.com/solarcloud7/clusterio-surface-export/releases)
for the tested Factorio, Clusterio, and `surfexp_gateways` versions of each release, and
[CHANGELOG.md](../../docker/seed-data/external_plugins/surface_export/CHANGELOG.md) for
user-facing changes.

- **`@canary`:** Automatic prerelease published on every green merge to `main` (`0.0.1-canary.<run>`).
- **`@beta`:** Manually promoted preview release + GitHub Pre-release.
- **`@latest`:** Manually promoted production release from the same verified tarball + GitHub Release.

Promotions cannot target a version below the highest published or tagged non-canary release line
(so while a higher `@beta` line is active, pass an explicit `promote_version` instead of a lower
`patch`/`minor` bump, and older stable lines cannot be hotfixed through the promotion workflow).

## Install the plugin

In your Clusterio installation directory (or via your `clusterio-docker` persistent plugin
config), install the exact version on the controller, every participating host, and any
`clusterioctl` client:

```text
npm view @solarcloud7/plugin-surface-export dist-tags
npm install --save-exact @solarcloud7/plugin-surface-export@beta
```

Register the plugin if it is not already listed by `npx clusteriocontroller plugin list`:

```text
npx clusteriocontroller plugin add @solarcloud7/plugin-surface-export
```

Repeat with `clusteriohost` / `clusterioctl` when installed in separate directories.

## Enable the gateway mod and configure instances

1. Add the matching `surfexp_gateways` version from the
   [Factorio Mod Portal](https://mods.factorio.com/mod/surfexp_gateways) to your Clusterio
   Space Age mod pack (clients need the matching mod pack to join).
2. Set Factorio's `auto_pause` server setting to `false` on every participating instance
   (Surface Export refuses transfers to or from auto-paused servers).
3. Restart the controller, hosts, and instances cleanly so both the Node plugin and
   save-patched Lua module load. Run Clusterio's export-data step if needed for icons/locales.
4. Review [configuration](configuration.md) and [commands & permissions](commands.md), then
   link servers in **Surface Export → Gateways** (or `clusterioctl surface-export set-gateway-links`).

## Prepare a non-Nauvis starting planet

If an instance sets `surface_export.planets` with a default planet other than Nauvis, startup
creates the surface and generates chunks around `(0, 0)` without clearing enemies. From a
checkout of this repo (with your cluster configured in the gitignored
`tools/clusterio/remote-clusters.local.json`), clear hazards and check spawn safety before
opening the server to players:

```text
node tools/surface-export/prepare-world.mjs --cluster <name> --instance <instance> --dry-run
node tools/surface-export/prepare-world.mjs --cluster <name> --instance <instance> --yes
```

`--dry-run` generates the area (`--radius-chunks`, default 6) and exits `3` if hazards exist;
`--yes` clears hostile entities, charts the area, and verifies a walkable arrival position
within 64 tiles of `(0, 0)`. Run it while no players are connected (chunk generation blocks
simulation) and save the game afterward.

## Update an existing cluster

1. Check release notes and take a coordinated [backup](recovery.md#backups) of saves and
   controller data.
2. Let active transfers finish. From a repo checkout,
   `node tools/clusterio/online-players.mjs --cluster <name> --require-idle` exits `0` only
   when no players, locks, or active transfers are present.
3. Update the npm package to the **same version** on the controller, all hosts, and
   `clusterioctl`, plus `surfexp_gateways` if required by the release. Servers running
   incompatible export schemas refuse each other's transfers without losing platforms.
4. Restart the controller, hosts, and instances cleanly (never wipe saves or volumes to
   upgrade). Verify loaded versions and run a supervised test transfer.

**Factorio version upgrades:** If the first start after a Factorio update fails with
`clusterio_private` is nil (due to scenario migration replacing Clusterio's patched scripts),
confirm the instance stopped and start it once more — see
[Clusterio known issues](https://github.com/clusterio/clusterio#known-issues). Do not delete
`script.dat` or reset the world.

## Roll back an update

There is no automatic rollback. Rehearse on a backup first:

1. While the newer version is still running, finish all transfers, resolve any
   [quarantined copies](recovery.md#resolve-a-quarantined-copy), and confirm `/lock-status`
   reports `No platforms are currently locked` on every server. Download or restore any newer
   snapshots you still need (older versions cannot read newer export schemas).
2. Stop instances cleanly, reinstall the previous plugin version with `npm install --save-exact`,
   restore the previous mod pack if changed, and restart controller, hosts, and instances.
3. Verify loaded versions and run a supervised transfer.
