# Install and update the Clusterio plugin

Surface Export installs into Clusterio as the npm package
[@solarcloud7/plugin-surface-export](https://www.npmjs.com/package/@solarcloud7/plugin-surface-export).
The separate [Surface Export Gateways mod](https://mods.factorio.com/mod/surfexp_gateways)
provides the Factorio prototypes and artwork. Administrators do not need to clone
this repository or run its development containers.

## Start with a working Clusterio installation

Follow [Clusterio's installation instructions](https://github.com/clusterio/clusterio#installation).
For a deployment managed by [clusterio-docker](https://github.com/clusterio/clusterio-docker),
use that project's container setup and plugin-installation process. Surface Export
does not supply a replacement controller, host, container distribution or network
topology. Hosting, authentication, TLS and process supervision remain responsibilities
of the Clusterio deployment.

## Release availability

The newest entry on the [releases page](https://github.com/solarcloud7/clusterio-surface-export/releases) is the current release, published
under npm's `beta` tag. Its compatibility table lists the Clusterio version it was tested on, the supported
Clusterio range, the Factorio Space Age version, the `surfexp_gateways` mod version and
the clusterio-docker image. The `0.11.0` betas require the `2.0.0-alpha.27`
prerelease and do not load on Clusterio 2.0; the `0.12.0` betas run on Clusterio 2.0 and are
not supported on the alphas; the `0.13.0` betas require Clusterio 2.1 (2.1.2 after `0.13.0-beta.5`) and do not install on
2.0. Every release is published by the
[release workflow](https://github.com/solarcloud7/clusterio-surface-export/actions/workflows/ci.yml)
using the three-channel model: green pushes to `main` automatically publish an isolated
`0.0.1-canary.<run>` build to npm's `canary` tag (no git tag or GitHub Release). To promote
a release, dispatch `ci.yml` on `main` with `promote_bump` (`patch`, `minor`, or `major`,
or an explicit `promote_version`). The workflow packs the built files once and pauses at
two human-approval gates: **Approve beta publish** (publishes `@beta` + GitHub Pre-release)
and **Approve production promotion** (re-stamps `package.json`, `module/module.json`, and
`module/version.lua` from the same built source tarball for `@latest` + final GitHub Release). No test installs that archive. What changed
in each version is in the plugin's
[changelog](../../docker/seed-data/external_plugins/surface_export/CHANGELOG.md).

npm's `latest` tag still points to `0.9.82`, written for the Clusterio alpha API.
Its Clusterio peer requirement, `^2.0.0`, no longer blocks installation now that
Clusterio 2.0 is released, and it does not provide the newer upload, portal and
save-recovery behavior. Select the `beta` tag explicitly. Do not bypass npm
peer checks with `--force` or `--legacy-peer-deps` to install the older release.

## Install the npm package

### Published version

Run these commands in the Clusterio installation directory:

```text
npm view @solarcloud7/plugin-surface-export dist-tags
npm view @solarcloud7/plugin-surface-export@beta version peerDependencies
npm install --save-exact @solarcloud7/plugin-surface-export@beta
```

### Candidate archive

For an unpublished candidate, get the archive that the maintainer packed from a commit
whose CI run passed. Use that same archive for every participating installation; do not
rebuild or repack it.

In the normal npm-based Clusterio installation directory, replace the path below
with the archive's absolute path:

```text
npm install --save-exact /absolute/path/to/package.tgz
```

### Register the installed plugin

After either installation route, check Clusterio's plugin list:

```text
npx clusteriocontroller plugin list
```

If `surface_export` is absent from the plugin list, register it:

```text
npx clusteriocontroller plugin add @solarcloud7/plugin-surface-export
```

The shared-directory Clusterio setup uses the same plugin list for its controller,
host and control client. For separate installations, install the same package version
and register it in each controller, participating host and control-client directory.
Use `clusteriohost` or `clusterioctl` in place of `clusteriocontroller` where appropriate.
Preserve other installed plugins and existing configuration. This follows the
[pinned Clusterio plugin-install procedure](https://github.com/clusterio/clusterio/blob/v2.1.2/README.md#installing-plugins).

For Docker-managed installations, make the package change through the hosting
project's persistent installation/update mechanism; an edit in a disposable container
layer is not a durable installation.

## Enable the gateway mod and verify startup

Add the `surfexp_gateways` version named in the release's compatibility table from
the [Mod Portal](https://mods.factorio.com/mod/surfexp_gateways) to the instances' Clusterio mod pack. Use a licensed Factorio Space Age installation with its required
bundled mods enabled. Players need the matching mod pack when joining; the gateway
mod alone does not provide the server-side transfer implementation.

Restart the controller, affected hosts and instances through the deployment's normal
save-preserving procedure so the Node plugin and save-patched Lua are both loaded.
Use Clusterio's export-data process for the selected mod pack to generate locale and
icon assets. Confirm that the plugin loads, Surface Export opens in the controller
web interface, and each participating instance exposes its gateway.

Review [configuration](configuration.md) and [permissions](commands.md) before
enabling transfers. An instance created before 0.13.0-beta.4 still has `debug_mode` on.
Set it to `false` and restart that instance, unless diagnostics are needed. Normal
transfer history and validation do not require debug mode.

Set Factorio's `auto_pause` server setting to `false` on every instance. Surface Export
refuses transfers to and from a server that pauses when nobody is on it.

## Prepare a server that starts on another planet

A new save always starts on Nauvis. A server whose default planet is another one
starts its players there. At startup the plugin creates that planet's surface if it
is missing and generates the area around 0,0 (see
[planets on each instance](configuration.md#planets-on-each-instance)). It does not
clear hazards there. Start the server, then clear the arrival area from a checkout
of this repository, with the cluster named in
`tools/clusterio/remote-clusters.local.json` as described under
[the reconcile tool](#apply-a-desired-state-with-the-reconcile-tool):

```text
node tools/surface-export/prepare-world.mjs --cluster <name> --instance <instance> --dry-run
node tools/surface-export/prepare-world.mjs --cluster <name> --instance <instance> --yes
```

The tool reads the server's applied default planet, generates the chunks within
6 chunks (192 tiles) of 0,0 (`--radius-chunks` changes that), counts the hostile
entities there, checks that a character fits within 64 tiles of 0,0, and prints a
JSON report with found, destroyed and remaining counts per entity kind. The dry
run also generates those chunks (its counts are real) but refuses to create a
missing surface, destroys nothing and exits 3 while hazards exist; `--yes`
destroys them, charts the area for the player force and exits 0 once nothing
hostile remains inside the radius and the arrival position exists.

Chunk generation is one blocking call, so the game stalls while it runs. The
report's `prepareMs` is that call's round trip from the tool. Run it before opening
the server, not while players are on it. The clearing is a snapshot: enemy expansion
on Nauvis and spawning on Gleba repopulate the area over time, so run it again before
opening a server that has been up for long. Save afterwards with
`node tools/clusterio/ctl.mjs --cluster <name> --write instance save-game <instance>`
if you stop the server before its next autosave. The tool does not prepare technology
or starter inventories, and a demolisher whose body lies outside the radius keeps its
territory. A misspelt planet name, or no free character position within 64 tiles
of 0,0, blocks startup recovery and shows in the web interface; hazards near the
arrival area do not, so run the tool before opening the server.

## Update an existing installation

1. Check the target version's compatibility and release notes. Keep controller, host
   and control-client plugin versions aligned.
2. Finish transfers where possible. Preserve evidence for unresolved operations and
   take a coordinated [backup](recovery.md#back-up-a-deployment) before updating.
   From a checkout of this repository, `node tools/clusterio/online-players.mjs --cluster <name> --require-idle`
   exits 0 only when no server has a player online, a locked platform or unfinished work; its last line names what is in the way.
3. Install the chosen package version through the same Clusterio deployment mechanism
   used for the original installation. Update the mod pack when that release requires it.
4. Restart the affected processes and instances while retaining saves, configuration,
   history and recovery journals. Verify loaded versions and a supervised transfer.

Update every server that takes part in transfers together. A server refuses a transfer
in another export format than its own, and the original platform stays where it is. Each
version from `0.13.0-beta.4` to `0.13.0-beta.7` changed that format. `0.13.0-beta.8` did
not, so it also works with `0.13.0-beta.7`. Files in an older format can still be imported,
and files in a newer one are refused. An export in an older format that was stored before
the update can still be restored as a snapshot, but not transferred. Export the platform
again to transfer it.

Do not create fresh worlds, delete volumes or rerun a development seed/reset script
to update the plugin. The release tests do not cover every historical save or a code
rollback.

When upgrading Factorio, scenario migrations can replace Clusterio's patched scripts.
The first start may fail with `clusterio_private.update_instance` reporting that
`clusterio_private` is nil. Clusterio documents a second instance start as the remedy
in its [known issues](https://github.com/clusterio/clusterio#known-issues).
After confirming the instance stopped, retry the same save once. Other failures,
a repeated failure, or missing recovery state require investigation; do not delete
`script.dat` or reset the world. Verify the plugin loaded and recovery completed.
Rehearse the upgrade on a copy of your deployment and retain a coordinated
pre-upgrade backup.

## Apply a desired state with the reconcile tool

A cluster's mods, mod pack and controller, host and instance configuration can be
kept in one desired-state file and applied from a checkout of this repository. The
file for the public cluster is `tools/clusterio/desired/vm.json`. The tool needs
Docker with the development controller container (it uploads mod ZIPs from
`docker/seed-data/mods`) and, for a remote cluster, an entry in the ignored file
`tools/clusterio/remote-clusters.local.json` of the form
`{"vm": {"url": "https://controller.example/", "controlConfig": "C:/path/to/config-control.json"}}`.

```text
node tools/clusterio/reconcile.mjs plan  --cluster vm --desired tools/clusterio/desired/vm.json
node tools/clusterio/reconcile.mjs apply --cluster vm --desired tools/clusterio/desired/vm.json --yes [--restart]
```

`plan` prints the exact `clusterioctl` commands it would run and the items it
refuses. `apply --yes` runs them in order and stops at the first failure; after
they all succeed it plans again to confirm nothing still differs.
Exit code 0 means the configuration converged and nothing needs a restart; 4 means
it converged but a restart is pending for an instance whose configuration changed,
or an instance is not running after `--restart` (pass `--restart` or restart it
yourself; stopped instances are never started); 1 means
something is blocked or still differs. The tool never deletes mods, mod packs or
instances, never replaces a stored mod version and never creates instances or
hosts.
An instance entry may carry `instanceId`, the id of an existing server. When no
server has the entry's name, the tool plans a rename of that server as its first
instance action, running or stopped; when the name belongs to a server with a
different id, it refuses.

## Roll back a deployment

There is no automatic rollback. Before updating, take a coordinated
[backup](recovery.md#back-up-a-deployment) and note the installed plugin version,
mod pack contents and the desired-state file revision. To roll back:

1. While the newer version still runs, finish every transfer, resolve every
   [quarantined platform](recovery.md#resolve-a-quarantined-copy) and unlock what is
   left. On each server `/lock-status` must answer `No platforms are currently locked`.
   Since 0.13.0-beta.4 a protected platform's hub is switched off and its storage is
   closed. Older versions do not know this: they release the platform, but its hub
   keeps requesting and sending nothing.
   The version you return to refuses export files and stored snapshots made by the newer
   one, including the snapshot saved when you delete a quarantined copy.
   Restore what you still need before you roll back, or download it and keep it until you
   update again.
2. Stop the affected instances through the normal save-preserving procedure.
3. Reinstall the previous plugin version with the same `npm install --save-exact`
   route on the controller, hosts and control clients, and restart the controller
   and hosts.
4. Restore the previous mod pack (a desired-state file from the previous revision
   applied with the reconcile tool, or edit the pack by hand) and restart the
   instances on their existing saves.
5. Verify loaded versions in the web interface and run one supervised transfer.

Saves written by a newer plugin keep their travel histories and recovery journals.
An older plugin that predates those fields does not use or remove them, which is why
step 1 comes first.
Never reset saves or volumes to roll back. The release tests do not cover every
historical save or a code rollback, so rehearse the rollback on a copy first.
