# Transfer platforms

Surface Export moves Space Age platforms between Factorio instances managed by
Clusterio. Your administrator supplies the servers, compatible mod packs and access
permissions. Start with a disposable platform before transferring a valuable one.

Both servers need the same plugin version, the same mods and the same research. A
transfer never changes a server's research, and it never unlocks a place there.

## Which platforms can be sent

A platform can be sent while it has stopped at a planet or at the Gateway. It may be
paused, wait for fuel or have no route.

A flying platform is refused before anything on it changes. It flies on to its next stop
with its cargo. Wait until it has stopped, then send it again. A platform that was paused
between two stops has to be unpaused first.

Only platforms of the normal force `player` can be sent. Other forces are not supported,
because the other server gives every arrival to `player`. Such a platform is refused and
stays as it is. Without mods or commands that create forces, every platform belongs to
`player`.

A platform without a name is refused until it has one.

This applies to the dashboard, `clusterioctl`, the window in the game and all commands.
Each of them shows the reason at once, and nothing on the platform is changed. A platform
that starts to fly while its transfer waits in the queue is refused later. The reason is
then in **Transaction Logs**. A refused platform can still be exported as a copy, because
the original stays where it is.

While a platform is sent or exported it is paused, so it cannot leave its stop. If the
transfer is refused, or once the export is done, it goes on with the same route. A wait
at its stop starts again from the beginning.

## Where a platform can arrive

Without an arrival location the platform arrives at the default planet of the
destination. You can choose another location.

A location that is not a planet, such as the edge of the solar system, must be unlocked on
the destination. Otherwise the transfer is refused before the platform is locked, and the
message names the location and the server. Choose another one, or unlock it there first.
If the destination cannot answer at that moment, it checks the location when the platform
arrives. If the location is locked, the platform is refused there and the original goes on.

A planet does not have to be unlocked on the destination, but that server must offer it. The
Gateway is always available, because the plugin unlocks it on every server when it starts.

## Use the web map

1. Open **Surface Export → Gateways** in the Clusterio web interface.
2. Click the arrow at the right of a platform's row, or drag the arrow onto another
   instance's Gateway.
3. Choose the destination instance and, if needed, its arrival location. Press
   **Start Transfer** once.
4. Follow the platform on the route. A queued platform waits near the source;
   movement and status labels show the operation's progress.
5. Open **Transaction Logs** and select the operation to inspect its result.

The dialog closes when the transfer is accepted. If it is refused, the dialog says why, and
you can choose another destination or location. You can also close the dialog before the
answer comes. A refusal then appears as a notification.

If the answer is lost, the page says that it is unknown whether the transfer started. Look
on the map and in **Transaction Logs** before you try again.

The map and history provide ongoing progress. Animation illustrates state, not measured
travel distance or a promise about completion time. Do not submit another import simply
because a reply is delayed.

**Completed** means the controller received successful destination validation,
confirmed its temporary protection, and received source-deletion and
destination-release acknowledgements. **Completed with a warning** means that the platform
arrived, but something could not be put back afterwards. See
[outcome and recovery](transaction-logs.md#outcome-and-recovery). **Cleanup needs
attention** means an ownership question remains unresolved. Ask an administrator to inspect
it before manually unlocking or deleting anything.

## Travel through an in-game gateway

Each instance has one Gateway at the centre of the star map, with a route from every planet.
It is a space location, not another planet. It reaches the servers an administrator
has linked to this one; a link works in both directions, and a server without links
offers no destination. The public cluster has four servers, each starting on a
different planet: Delta (Nauvis), Sigma (Vulcanus), Theta (Fulgora) and Omega
(Gleba). Join any of them from the Factorio server browser; their names start
with "Clusterio: PlatformExport". Once you are in, the server's own name, for
example "Delta", appears at the top right, just left of the research and minimap
column.
A platform whose next stop is a planet unavailable on this server flies to the Gateway by
itself, transfers to the server that has that planet and continues to it there. This needs
exactly one linked server to have the planet, that server to be online, and the planet to
be researched on this server. If more than one linked server has the planet, add the stop
in the **Cluster route** panel beside the hub's window, under the server you want, or stop
at the Gateway and choose the server there. If the other server has not researched the
planet, the platform transfers and then waits at that server's Gateway with an alert
saying so. Otherwise the platform waits with a map alert giving the reason. It is checked
again when a Gateway update arrives or a research finishes on this server, and leaves then
if the reason has cleared, for example when that server comes back online or is linked, or
the research finishes. If the transfer starts and then fails, the platform waits at the
Gateway with a map alert; unpause it to try again.

Send a platform to the gateway and wait until it is parked. Choose the destination
in the arrival dialog. An administrator can also open the chooser with
`/gateway-gui <platform_index>` or transfer directly with
`/transfer-platform <platform_index> <destination_instance_id>`.
Use `/list-platforms` for current indexes. An instance ID is not a host number;
platform names are labels, and indexes are local locators, not persistent identity.

Players aboard travel with the platform. When Transfer is pressed, your character
is held and you watch the platform from the map. The transfer window offers
**Abort**, which keeps you on this instance's default planet. On success you get the
connect prompt for the destination. Join it to board the platform there with your
carried gear. Armor is carried by default. If you stay, you land on the default
planet, and your carried gear waits for you on the destination. If the transfer
fails, you are put back aboard. See [passenger transfer](../admins/passenger-transfer.md)
for every outcome and the gear settings.

Creatures do not travel: biters, spawners, worms, pentapods and demolishers. They stay on the
original and are deleted with it after a successful transfer.

Abandoned character bodies left aboard are evacuated to the instance's configured
default planet (Nauvis by default) before the source is deleted. Failed evacuation
prevents deletion and requires recovery. Switching servers alone, without a
platform, uses the teleport button, which admins and members of the `Teleport`
permission group see.

## Board another platform on this server

In Remote View, while you are physically aboard a platform, a **Boarding** panel
appears beneath the platform sidebar listing the other platforms stopped at the
same space location. Press **Board** on a row. Both platforms must be enabled,
at the same space location, and free of transfer or recovery protections. Loading,
unloading and waiting states do not otherwise prevent boarding. Paused thrust counts
as disabled. The Boarding panel appears only when at least one platform is eligible.

The destination is checked again when you press Board. Boarding uses Factorio's
player movement operation; it does not export or reconstruct your inventory. This
control requires the companion mod's **Allow platform boarding** map setting.

A second panel beneath the Surfaces sidebar shows this instance's default planet
and the planets unavailable on it. Unavailable planets are hidden from the surface
list and locked against new journeys. Players reaching an unavailable planet are
returned to the configured default planet.

## Export or import a copy

**Export JSON** in an instance's platform list downloads a snapshot and retains
the source platform. **Import** sends a supported snapshot to a destination and
creates a new platform. It also accepts a file with the blueprint of a platform, which the
game builds new, without cargo, fuel or fluids. These are copying operations, unlike a
transfer.

**Restore from snapshot** in transaction details creates a separate recovery
import when a usable stored payload remains. When it is finished, it lists what differs
from the stored copy. Another copy may already exist; confirm the destination with your
administrator. A diagnostic report alone is not necessarily an importable snapshot.

## Map controls and warnings

Host, instance and platform selectors help locate platforms. Reset reframes the
map and clears saved positions. Positions and line style are local to your browser.

When a server loads an older save and brings back an older copy of a platform, the
Gateways tab shows a warning and lists it under **Quarantined Platforms**, and the map
highlights it in red. An administrator chooses which copy to keep. An offline or
unanswered server makes a copy **unverified**, which is not proof that the platform is
missing. See [when a server loads an older save](restored-saves.md) for what this means
and what administrators can do.

Continue with [reading transaction logs](transaction-logs.md). Administrators can
use [configuration](../admins/configuration.md) and [recovery](../admins/recovery.md).
