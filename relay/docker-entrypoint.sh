#!/bin/sh
# Runs obre1-relay as the unprivileged user `relay` (uid 10001). Platform volumes (Fly, Railway)
# mount /data owned by root, so when started as root it hands /data to `relay` first, then drops root.
set -eu
DATA="${OBRE1_DATA:-/data}"
set -- obre1-relay --listen "0.0.0.0:${PORT:-8787}" --data "$DATA"
if [ -n "${OBRE1_PUBLIC_ORIGIN:-}" ]; then
  set -- "$@" --public-origin "$OBRE1_PUBLIC_ORIGIN"
fi
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA"
  chown -R 10001:10001 "$DATA"
  chmod 700 "$DATA"
  exec setpriv --reuid=10001 --regid=10001 --clear-groups "$@"
fi
exec "$@"
