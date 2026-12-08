#!/bin/bash
# requires: SURFACE_EXPORT_ROLE set to controller or host, inside the image built from this folder
# produces: the role's Clusterio entrypoint running, with its data directories owned by clusterio
# does not: configure the cluster or start anything for an unknown role
set -euo pipefail
mkdir -p /clusterio/static /clusterio/logs /clusterio/mods
chown clusterio:clusterio /clusterio/static /clusterio/logs /clusterio/mods
case "$SURFACE_EXPORT_ROLE" in
  controller) exec /controller-entrypoint.sh ;;
  host) exec /host-entrypoint.sh ;;
  *) echo "Unknown runtime role" >&2; exit 1 ;;
esac
