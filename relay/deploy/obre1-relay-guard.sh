#!/bin/sh
# obre1-relay-guard: disk cap for the public demo relay (no quota or loop mount without root here).
#   size >= SOFT              : flag writes-off  -> Caddy answers 507 to POST/PUT on mp-relay (new rooms, uploads)
#   size >= HARD or free < MIN : flag ws-off too  -> Caddy answers 503 to /v1/ws, and the relay is stopped
#   size <  SOFT*9/10, free ok : flags cleared, relay started again if the guard stopped it
# Env: OBRE1_DATA, OBRE1_GUARD_DIR, SOFT_BYTES, HARD_BYTES, MIN_FREE_BYTES, SYSTEMCTL (tests).
set -eu
DATA=${OBRE1_DATA:-$HOME/.local/state/obre1-relay}
FLAGS=${OBRE1_GUARD_DIR:-$HOME/.local/state/obmp-guard}
SOFT=${SOFT_BYTES:-8589934592}        # 8 GiB
HARD=${HARD_BYTES:-12884901888}       # 12 GiB
MIN_FREE=${MIN_FREE_BYTES:-42949672960}  # 40 GiB left on the filesystem
SYSTEMCTL=${SYSTEMCTL:-systemctl}
mkdir -p "$FLAGS"
size=$(du -sb "$DATA" 2>/dev/null | cut -f1)
free=$(df -B1 --output=avail "$DATA" | tail -1 | tr -d ' ')
low=$((SOFT / 10 * 9))
if [ "$size" -ge "$HARD" ] || [ "$free" -lt "$MIN_FREE" ]; then
  touch "$FLAGS/writes-off" "$FLAGS/ws-off"
  if [ ! -e "$FLAGS/stopped" ]; then
    touch "$FLAGS/stopped"
    $SYSTEMCTL --user stop obre1-relay.service || true
  fi
  echo "obre1-relay-guard: HARD size=$size free=$free: writes and sockets refused, relay stopped" >&2
  exit 0
fi
if [ "$size" -ge "$SOFT" ]; then
  touch "$FLAGS/writes-off"
  echo "obre1-relay-guard: SOFT size=$size free=$free: new rooms and uploads refused" >&2
  exit 0
fi
if [ "$size" -lt "$low" ]; then
  rm -f "$FLAGS/writes-off" "$FLAGS/ws-off"
  if [ -e "$FLAGS/stopped" ]; then
    rm -f "$FLAGS/stopped"
    $SYSTEMCTL --user start obre1-relay.service || true
    echo "obre1-relay-guard: recovered size=$size free=$free: relay started" >&2
  fi
fi
echo "obre1-relay-guard: ok size=$size free=$free"
