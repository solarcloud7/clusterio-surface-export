# Transfer platforms

Surface Export moves Space Age platforms between Clusterio instances. Both servers must run
the same plugin version, mods, and research. A transfer never modifies a destination server's
research or unlocks space locations there.

## Which platforms can be sent

A platform can transfer when parked at a planet or at the Gateway (including paused, waiting
for fuel, or without a schedule). Transfers are refused without modifying the platform if:

- The platform is in flight (including paused mid-flight — unpause and let it reach a stop first).
- The platform belongs to a force other than `player`.
- The platform has no name.

While a transfer or export runs, the platform is paused so it cannot depart. If refused, or
after a standalone export finishes, its pause state and schedule are restored (schedule wait
inactivity is preserved; Factorio resets elapsed time-passed timers).

## Arrival location

Without a chosen arrival location, the platform lands at the destination instance's default
planet. Non-planet locations (such as solar system edge) must already be unlocked on the
destination. Planets must be enabled on the destination instance, and the Gateway is always
available.

## Transfer from the web UI

1. Open **Surface Export → Gateways**.
2. Click the transfer arrow on a platform's row, or drag it onto another instance's Gateway.
3. Choose the destination instance and optional arrival location, then click **Start Transfer**.
4. Track progress on the map and in **Transaction Logs**.

If the browser loses the reply to a start request, check the map and **Transaction Logs**
before retrying so you do not queue a duplicate action.

- **Completed:** Destination validated, source deleted, destination released.
- **Completed with a warning:** Platform and cargo arrived, but a post-release restore item
  (such as furnace progress or circuit memory) could not be re-applied; see
  [Transaction Logs](transaction-logs.md#outcomes-and-recovery).
- **Cleanup needs attention:** Ownership is not fully confirmed yet — ask an admin to check
  before manually unlocking or deleting anything.

## Travel through an in-game Gateway

Each server has one **Gateway** space location connected to every planet and linked to other
servers configured by an administrator. Links are bidirectional.

- **Automatic routing:** When a platform's next stop is a planet hosted on exactly one linked
  online server (and the planet is researched on the current server), it flies to the Gateway,
  transfers automatically, and continues to that planet. If multiple linked servers host that
  planet, pick the target server in the **Cluster route** panel beside the hub window, or stop
  at the Gateway to choose manually. If a transfer cannot start (offline target, missing link,
  unresearched planet), the platform waits at the Gateway with a map alert and retries once
  the condition clears.
- **Manual Gateway transfer:** Park at the Gateway and pick a destination in the arrival
  dialog, or (for admins) use `/gateway-gui <platform_index>` or
  `/transfer-platform <platform_index> <destination_instance_id>` (`/list-platforms` lists
  current indexes).
- **Passengers:** Players aboard travel with the platform. Your character is held while the
  transfer runs (with an **Abort** button to return to the default planet), and on success you
  get a prompt to join the destination server and board the platform with your carried gear.
  If the transfer fails, you are returned aboard. See
  [passenger transfer](../admins/passenger-transfer.md) for all outcomes and gear settings.
- **Creatures and bodies:** Biters, spawners, worms, pentapods, and demolishers do not travel
  and are deleted with the original platform. Abandoned character bodies aboard are evacuated
  to the source instance's default planet before deletion.

## Board another platform on the same server

While physically aboard a platform in Remote View, a **Boarding** panel appears beneath the
platform sidebar listing other unlocked, unpaused platforms stopped at the same location.
Click **Board** to move between them (controlled by the `surfexp-platform-boarding` mod
setting).

## Export, import, and snapshot restore

- **Export JSON** downloads a snapshot without removing the source platform.
- **Import** creates a new platform on a destination from a snapshot file or a Factorio
  space-platform blueprint string (blueprints build empty without cargo, fuel, or fluids).
- **Restore from snapshot** (in **Transaction Logs**) creates a new platform from a retained
  snapshot and lists any differences from the stored copy.

## Quarantine warnings

If a server loads an older save containing a platform that already moved elsewhere, the
**Gateways** tab flags it under **Quarantined Platforms** and highlights it in red until an
administrator chooses which copy to keep. See [when a server loads an older save](restored-saves.md).
