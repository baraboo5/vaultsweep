#!/bin/sh
set -eu

DATA_DIR="${DATA_DIR:-/config}"
export DATA_DIR
umask 077

if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"

  case "$PUID" in
    ''|*[!0-9]*) echo "VaultSweep: PUID must be a numeric user id." >&2; exit 1 ;;
  esac
  case "$PGID" in
    ''|*[!0-9]*) echo "VaultSweep: PGID must be a numeric group id." >&2; exit 1 ;;
  esac

  if ! mkdir -p "$DATA_DIR"; then
    echo "VaultSweep: could not create data directory $DATA_DIR." >&2
    exit 1
  fi
  if ! chown -R "$PUID:$PGID" "$DATA_DIR"; then
    echo "VaultSweep: could not set ownership of $DATA_DIR to $PUID:$PGID." >&2
    exit 1
  fi

  exec gosu "$PUID:$PGID" node src/server.js
fi

if ! mkdir -p "$DATA_DIR" 2>/dev/null || [ ! -w "$DATA_DIR" ]; then
  echo "VaultSweep: data directory $DATA_DIR is not writable by uid $(id -u)." >&2
  echo "VaultSweep: fix its ownership or let the container start as root with PUID/PGID set." >&2
  exit 1
fi

exec node src/server.js
