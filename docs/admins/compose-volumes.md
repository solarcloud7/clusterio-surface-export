# Keep logs, controller mods and headless installations across recreation

Fresh deployments need no preparation. Compose creates separate log volumes for
all three services, one controller mod volume and a headless download volume for
each host. The graphical client still uses the external `factorio-client-2125`
volume. Hosts can repopulate their local mod caches from seed data and the controller.

## Before the first recreation of an existing deployment

An empty volume hides the old container's files. Complete this step **before**
`compose up`, `down` or running a deployment script that replaces containers.
Keep your project name, Compose overrides, image pins and game settings unchanged.

1. Check the active mounts with `docker inspect`. If a path below already has
   persistent storage, reuse the same source in your override and skip that copy.
   Check for players, stop the two hosts gracefully, then stop the controller.
   Confirm clean exits and the latest saves. Keep the stopped containers and a
   private backup of the deployment, including the existing data and token volumes.
2. From the project directory, use Linux Bash and the new Compose configuration.
   Set `COMPOSE_FILE` and `COMPOSE_PROJECT_NAME` if needed to match the running
   project's files and name. The example assumes the default container names.
   Use a new private directory outside the repository for `backup`.

```bash
set -euo pipefail
umask 077
backup=$(mktemp -d)
echo "Keep the archives in $backup"

preserve() {
  local service=$1 path=$2 archive
  archive="$backup/$service-${path##*/}.tar"
  docker cp "$service:$path" - > "$archive"
  tar -tf "$archive" > /dev/null
  docker compose run --rm --no-deps -T --user clusterio --entrypoint sh "$service" -ec '
    mountpoint -q "$1" || { echo "Missing mount at $1" >&2; exit 1; }
    cd "$1"
    entries=$(ls -A)
    [ -z "$entries" ] || { echo "Destination $1 is not empty" >&2; exit 1; }
    tar --no-same-owner --strip-components=1 -xf -
    test -w .
  ' sh "$path" < "$archive"
}

preserve surface-export-controller /clusterio/logs
preserve surface-export-controller /clusterio/mods
for host in surface-export-host-1 surface-export-host-2; do
  preserve "$host" /clusterio/logs
  preserve "$host" /opt/factorio
done
```

3. On any failure, stop and inspect the archive and volume before retrying.
   Do not overwrite a partially filled volume. To postpone the change, start the
   original stopped containers with `docker start`, controller first, then hosts.
4. Compare the archives with the new volumes: mod archives, logs and installed
   version directories. Keep `--no-deps`. Without it, Compose replaces and starts
   the stopped controller before it lists the files of a host.

```bash
docker compose run --rm --no-deps --entrypoint ls surface-export-controller -A /clusterio/logs /clusterio/mods
docker compose run --rm --no-deps --entrypoint ls surface-export-host-1 -A /clusterio/logs /opt/factorio
docker compose run --rm --no-deps --entrypoint ls surface-export-host-2 -A /clusterio/logs /opt/factorio
```

5. Recreate the three services with the same project and overrides. Check health,
   assigned host IDs, game versions and loaded saves before removing any backups.

For later upgrades, reuse these volumes. `docker compose down -v` deletes managed
volumes, including the existing game data. Reserve that command for explicit resets.

## An instance does not start after its host was killed during a Factorio download

Clusterio 2.1.2 and earlier can keep a Factorio version that was only partly
unpacked and never download it again
([fix in progress](https://github.com/clusterio/clusterio/pull/1339)). The volume
keeps that version when the container is recreated. The host log then shows
`Factorio server unexpectedly shut down` for every instance on it. Stop those
instances, delete the folder of the version and start them again. Clusterio
downloads it anew. Saves are not in that folder.

```bash
docker exec surface-export-host-2 rm -rf /opt/factorio/<version>
```
