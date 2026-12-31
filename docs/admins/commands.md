# Operational commands and permissions

Use the web interface for ordinary transfers and recovery. Commands below are
useful when inspecting an instance or working without the browser. Run them only
against the intended cluster and identify the current platform before mutation.

## In-game commands

| Command | Purpose |
|---|---|
| `/list-platforms` | List current platforms and their local indexes. |
| `/list-surfaces` | List surfaces for inspection. |
| `/transfer-platform <platform_index> <destination_instance_id>` | Request a platform transfer. |
| `/gateway-gui <platform_index>` | Open the parked platform's gateway chooser. |
| `/gateway-transfer <platform_index> <destination_instance_id>` | Request gateway travel to another instance. |
| `/export-platform <platform_index>` | Queue a standalone export; the source remains. |
| `/export-platform-file <platform_index>` | Export through the file-output path. |
| `/transaction-dashboard [limit]` | Open the local in-game history view. |

Every command requires an administrator, except `/teleport`. Administrators and
members of the `Teleport` permission group can use that one. Development commands
additionally check instance debug mode. Command handlers, rather than an old
copied command list, define exact arguments and permissions:
[registered commands](../../docker/seed-data/external_plugins/surface_export/module/interfaces/commands/).

Locks disable selected entity types and restrict platform access. They do not
freeze all entities or stop belts. `/unlock-platform` is not a way to resolve an
unknown transfer: committed or transfer-owned state can refuse a generic unlock.
Use [recovery](recovery.md) to establish the correct ownership first.

## Clusterio control client

Install/register the plugin in the control client as well as controller and hosts.
Use your installation's authenticated `clusterioctl` configuration:

```text
clusterioctl surface-export --help
clusterioctl surface-export list
clusterioctl surface-export list-transfers
clusterioctl surface-export start-transfer <sourceInstanceId> <sourcePlatformIndex> <targetInstanceId> [forceName]
clusterioctl surface-export transfer <exportId> <instanceId>
clusterioctl surface-export restore-snapshot <exportId> <targetInstanceId> <requestId> [platformName]
clusterioctl surface-export conflicts [instanceId]
clusterioctl surface-export resolve-platform <instanceId> <platformIndex> <platformUid> <action> <requestId>
clusterioctl surface-export abandon-resolution <requestId>
clusterioctl surface-export close-import <operationId>
clusterioctl surface-export import <file> <targetInstanceId> [forceName] [platformName]
clusterioctl surface-export gateways
clusterioctl surface-export set-gateway-links link|unlink <instanceA> <instanceB>
```

`list` ends with an error that names the file when the controller cannot read the stored
exports. `start-transfer` accepts only `player` as `[forceName]`: a platform of another
force is refused. A platform that is flying or has no name is refused at once with the
reason, before anything is locked.

`transfer` sends a stored export. The original platform must still be locked for exactly
this export, for example because its transfer stopped before anything was sent. Otherwise
the stored copy could become a second platform, or bring back an old state of it. The
command then sends nothing and tells you to use `start-transfer`. To bring a platform back
from a stored export, use `restore-snapshot`.

`gateways` prints the gateway links as pairs of instance ids.

`set-gateway-links link <instanceA> <instanceB>` lets the Gateways of two servers,
given by instance id, reach each other; `unlink` removes that link in both directions.
A server's Gateway offers only the servers it is linked to, and the controller refuses
a transfer between servers that are not linked. A cluster without links offers no Gateway
destination. A server whose `surface_export.load_plugin` is off cannot be linked, and
deleting a server removes its links. The command needs `surface_export.exports.transfer`, saves the links at
once and pushes them to both servers, without a restart.

`conflicts` lists quarantined and protected platform copies with their live result
and offered actions. `resolve-platform` applies one offered action; retry a lost reply
with the same request ID. `abandon-resolution` ends a resolution that has not deleted
a copy or changed the registry. All three are described in [recovery](recovery.md#resolve-a-quarantined-copy).

`close-import` closes an import that stays on "Finishing" because its result no longer
exists. See [recovery](recovery.md#close-an-import-without-a-result). `list-transfers` shows
its operation ID. The old names `close-upload` and `upload-import` still work.

The plugin resolves live identity when starting a transfer; copying an index from
another instance or an old save is not sufficient. Stored export transfer and
snapshot restore are distinct operations. A previously used canonical export ID
cannot authorize another transfer after completion.

[Control commands](../../docker/seed-data/external_plugins/surface_export/control.ts)
define optional file and output arguments. Read their `--help` before
using a file path; an in-game command cannot read arbitrary files on your computer.

## Who did what

The controller log has one line with the level `audit` for each of these requests of a
Clusterio user, from the page or from `clusterioctl`:

- a transfer, an import, a restore or a blueprint build
- a download of a platform or of a stored export
- a change of the links between servers
- a decision about a quarantined copy, or abandoning one
- closing an import without its result

The line names the user, the platform, the servers, the number of the operation, and
whether the request was accepted, did not succeed, is not finished or has an unknown
result. Blueprint builds and link changes have no number. Downloads and stored exports
use the number of the export. If the request was not accepted, the line ends with the
reason, cut at 300 characters. It never holds the contents of a whole platform or
blueprint. Search the log or **Transaction Logs** for the number to see the rest. A
transfer that waited in the queue gets a new number when its export is done. The log
then says
`Queued transfer <number> continues as transfer <number>`.

Transfers that a player starts in the game have no Clusterio user and no such line.
Clusterio itself logs a request without permission.

## Web and API permissions

| Permission | Access |
|---|---|
| `surface_export.ui.view` | Plugin page, platform tree, gateway links, optional location icons (`GetLocationIconRequest`), and the list of quarantined copies. Reading live server settings also requires `core.instance.get_config`. Reading applied passenger rules requires `core.controller.get_config` in addition to page access. |
| `surface_export.exports.list` | List stored exports and download them. |
| `surface_export.exports.transfer` | Transfer and import actions, including blueprints, snapshot recovery and gateway links. Also export a platform from a running server and download it. |
| `surface_export.logs.view` | Transaction summaries and details. Live log details need this and `surface_export.ui.view`. |
| `surface_export.recovery.resolve` | Resolve quarantined platform copies (keep, adopt, release or delete a copy). Close an import without its result. |
| `core.controller.get_config` | Read controller settings. |
| `core.controller.update_config` | Change controller settings. |

Clusterio roles assign these permissions. A visible page does not imply permission
to submit a mutation. Local-only controller/host hardening fields are configured
by the deployment, not the plugin Settings form.

Definitions: [plugin registration](../../docker/seed-data/external_plugins/surface_export/index.ts)
and [request permissions](../../docker/seed-data/external_plugins/surface_export/messages.ts)
(re-exporting domain modules under `shared/messages/`).
