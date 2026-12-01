# obre1-relay on hearth

Serves `mp-relay.abhaymettu.com` (relay) and `mp-share.abhaymettu.com` (web guest files) through the Cloudflare tunnel `hearth-obmp`. SPEC 10, ADR-20.

```
Cloudflare -> hearth-tunnel@obmp.service -> Caddy 127.0.0.1:8790 -> mp-relay: obre1-relay 127.0.0.1:8787
                                                                 -> mp-share: ~/.local/share/obmp/guest/
```

| Piece | Where |
|---|---|
| Relay binary | `~/.local/bin/obre1-relay` (release build of `relay/`) |
| Relay data | `~/.local/state/obre1-relay/` (0700): `relay.db` (WAL), `relay.secret` (0600, made on first start), `ckpt/`, `blobs/`, `backups/` (nightly, keep 7) |
| Caddy | `~/.local/bin/caddy` (official static release, SHA-512 checked against the release's checksums file) |
| Caddy config | `~/.config/systemd/user/obmp-caddy.Caddyfile` (copy of `deploy/Caddyfile`) |
| Units | `~/.config/systemd/user/{obre1-relay.service, obmp-caddy.service, obre1-relay-health.service, obre1-relay-health.timer, obre1-relay-guard.service, obre1-relay-guard.timer, obre1-room-ttl.service, obre1-room-ttl.timer}` and `hearth-tunnel@obmp.service.d/limits.conf` |
| Disk guard | `~/.local/bin/obre1-relay-guard` (from `obre1-relay-guard.sh`), flags in `~/.local/state/obmp-guard/` read by Caddy |
| Storage cap | the relay's own `--storage-max 8G` (the guard's soft cap): past it, room create, upload and op append are 507; a backup also runs at start when the newest is a day old |
| Room TTL | `~/.local/bin/obre1-room-ttl.py`, daily 03:40, backup first |
| Tunnel | `~/.config/hearth-tunnels/obmp.yml` (from `deploy/obmp.yml`) and `hearth-obmp.json` beside it (0600), run by the existing `hearth-tunnel@.service` template |
| Guest files | `~/.local/share/obmp/guest/` (BUILD-3 replaces it with `guest.new` plus `mv`; a one-line placeholder until then) |

## Install or update (from the repo root, on hearth)

```sh
export PATH=$HOME/.cargo/bin:$PATH
heavy-slot run -- cargo build --release --manifest-path relay/Cargo.toml
install -m 0755 relay/target/release/obre1-relay ~/.local/bin/obre1-relay
mkdir -p -m 0700 ~/.local/state/obre1-relay

# Caddy (only when installing or upgrading it): V is the release tag, e.g. v2.11.9
V=v2.11.9; N=${V#v}; D=$(mktemp -d); cd "$D"
curl -fsSLO https://github.com/caddyserver/caddy/releases/download/$V/caddy_${N}_linux_amd64.tar.gz
curl -fsSLO https://github.com/caddyserver/caddy/releases/download/$V/caddy_${N}_checksums.txt
grep " caddy_${N}_linux_amd64.tar.gz$" caddy_${N}_checksums.txt | sha512sum -c -
tar -xzf caddy_${N}_linux_amd64.tar.gz caddy && install -m 0755 caddy ~/.local/bin/caddy; cd -

for f in obre1-relay.service obmp-caddy.service obre1-relay-health.service obre1-relay-health.timer \
         obre1-relay-guard.service obre1-relay-guard.timer obre1-room-ttl.service obre1-room-ttl.timer; do
  install -m 0644 relay/deploy/$f ~/.config/systemd/user/$f
done
mkdir -p ~/.config/systemd/user/hearth-tunnel@obmp.service.d
install -m 0644 relay/deploy/hearth-tunnel@obmp.service.d/limits.conf ~/.config/systemd/user/hearth-tunnel@obmp.service.d/limits.conf
install -m 0755 relay/deploy/obre1-relay-guard.sh ~/.local/bin/obre1-relay-guard
install -m 0755 relay/deploy/obre1-room-ttl.py ~/.local/bin/obre1-room-ttl.py
install -m 0644 relay/deploy/Caddyfile ~/.config/systemd/user/obmp-caddy.Caddyfile   # {$HOME} resolves when Caddy starts
~/.local/bin/caddy validate --config ~/.config/systemd/user/obmp-caddy.Caddyfile --adapter caddyfile
systemctl --user daemon-reload
systemctl --user enable --now obre1-relay.service obmp-caddy.service obre1-relay-guard.timer obre1-room-ttl.timer
systemctl --user restart obre1-relay.service obmp-caddy.service   # on update
```

## Tunnel (once; needs a Cloudflare origin cert, which only the Mac holds)

```sh
ssh mac 'cloudflared tunnel create hearth-obmp'                     # prints the tunnel UUID
ssh mac 'cat ~/.cloudflared/<UUID>.json' > ~/.config/hearth-tunnels/hearth-obmp.json   # never printed
chmod 0600 ~/.config/hearth-tunnels/hearth-obmp.json
sed -e "s/<TUNNEL_UUID>/<UUID>/" -e "s#<HOME>#$HOME#" relay/deploy/obmp.yml > ~/.config/hearth-tunnels/obmp.yml
ssh mac 'cloudflared tunnel route dns hearth-obmp mp-relay.abhaymettu.com'
ssh mac 'cloudflared tunnel route dns hearth-obmp mp-share.abhaymettu.com'
systemctl --user enable --now hearth-tunnel@obmp.service
systemctl --user enable --now obre1-relay-health.timer
```

## Check

```sh
curl -fsS http://127.0.0.1:8787/v1/health                                   # {"ok":true,"version":"0.1.0"}
curl -fsS -H 'Host: mp-relay.abhaymettu.com' http://127.0.0.1:8790/v1/health
curl -fsSI -H 'Host: mp-share.abhaymettu.com' http://127.0.0.1:8790/r/x     # 200 with the SPEC 9 headers
curl -fsS https://mp-relay.abhaymettu.com/v1/health
OBRE1_RELAY_URL=ws://127.0.0.1:8787 heavy-slot run -- cargo test --manifest-path relay/Cargo.toml --test conformance     # the relay itself
OBRE1_RELAY_URL=ws://127.0.0.1:8790 OBRE1_RELAY_HOST=mp-relay.abhaymettu.com heavy-slot run -- cargo test --manifest-path relay/Cargo.toml --test conformance   # through Caddy
OBRE1_RELAY_URL=wss://mp-relay.abhaymettu.com heavy-slot run -- cargo test --manifest-path relay/Cargo.toml --test conformance
systemctl --user list-timers obre1-relay-health.timer
journalctl --user -u obre1-relay-health.service -n 20                       # a failure logs "obre1-relay-health: FAIL ..."
```

The conformance run creates a few small test rooms in the live database (random ids, nothing readable).

## Restore a backup (SPEC 10, 5.6 B15)

```sh
systemctl --user stop obre1-relay.service
cp ~/.local/state/obre1-relay/backups/<file> ~/.local/state/obre1-relay/relay.db
rm -f ~/.local/state/obre1-relay/relay.db-wal ~/.local/state/obre1-relay/relay.db-shm
systemctl --user start obre1-relay.service
```

Clients ahead of the restored head are told ROLLBACK (plan 3), go DETACHED and rejoin as disk peers.

## Undo (everything this deploy added)

```sh
systemctl --user disable --now obre1-room-ttl.timer obre1-relay-guard.timer obre1-relay-health.timer hearth-tunnel@obmp.service obmp-caddy.service obre1-relay.service
ssh mac 'cloudflared tunnel delete -f hearth-obmp'
# DNS: cloudflared cannot remove a route; delete the CNAMEs mp-relay and mp-share in the Cloudflare dashboard.
rm -f ~/.config/systemd/user/obre1-relay.service ~/.config/systemd/user/obmp-caddy.service \
      ~/.config/systemd/user/obre1-relay-health.service ~/.config/systemd/user/obre1-relay-health.timer \
      ~/.config/systemd/user/obmp-caddy.Caddyfile ~/.config/hearth-tunnels/obmp.yml ~/.config/hearth-tunnels/hearth-obmp.json \
      ~/.local/bin/obre1-relay ~/.local/bin/caddy ~/.local/bin/obre1-relay-guard ~/.local/bin/obre1-room-ttl.py \
      ~/.config/systemd/user/obre1-relay-guard.* ~/.config/systemd/user/obre1-room-ttl.* \
      ~/.config/systemd/user/hearth-tunnel@obmp.service.d/limits.conf
rm -rf ~/.local/state/obmp-guard
systemctl --user daemon-reload
# Relay data (rooms, blobs, backups) stays in ~/.local/state/obre1-relay/ until you remove it yourself.
```

## Hardening on hearth

The relay unit sets SPEC 10's `Restart=on-failure`, `MemoryMax=512M`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=` the data dir. Measured 2026-11-29: `MemoryMax` (cgroup `memory.max` = 536870912) and `NoNewPrivileges` (`NoNewPrivs: 1`) hold. `ProtectSystem` and `ReadWritePaths` have no effect in a user unit here: the relay shares the host mount namespace, and a transient `systemd-run --user -p ProtectSystem=strict touch ~/.local/bin/z` succeeds (`kernel.apparmor_restrict_unprivileged_userns = 1`, no sudo for a system unit). Enforcing them needs root: a system unit with `User=driver`, or an AppArmor profile allowing user namespaces for the user manager.

## Day-1 isolation (public demo relay on a shared box, 2026-11-30)

| Bound | Where | Value |
|---|---|---|
| Relay memory | `obre1-relay.service` | `MemoryMax=512M`, `MemoryHigh=448M`, `MemorySwapMax=0` |
| Relay CPU, threads, sockets | `obre1-relay.service` | `CPUQuota=200%` (2 of 8 vCPU), `TasksMax=256`, `LimitNOFILE=16384` |
| Caddy, tunnel | `obmp-caddy.service`, `hearth-tunnel@obmp.service.d/limits.conf` | `MemoryMax=256M`, `CPUQuota=100%`, `TasksMax=128` each |
| Disk | `obre1-relay-guard.timer` (every minute) | data dir 8 GiB: Caddy answers 507 to POST/PUT (new rooms, uploads); 12 GiB or under 40 GiB free on the filesystem: 503 to `/v1/ws` and the relay is stopped; under 7.2 GiB: flags cleared, relay started |
| Idle rooms | `obre1-room-ttl.timer` (03:40 daily) | backup, then rooms with no activity for 14 days are deleted (rows, `ckpt/`, `blobs/`); the relay is stopped for the sweep, about one second |
| Resident rooms, per-IP | relay defaults (`relay/src/lib.rs` `Limits`) | 1024 resident room actors, 10 room creates per IP per minute, 64 pre-auth sockets per IP, 256 sockets per room |

The demo relay is for trying Obsidian Multiplayer. Rooms idle for 14 days are deleted; your notes stay on your devices.
For anything you rely on, self-host it: `relay/SELF-HOST.md`.

The io cgroup controller is not delegated to user units here, so disk bandwidth is not capped; the guard caps disk size.
Check: `systemctl --user show obre1-relay.service -p CPUQuotaPerSecUSec -p MemoryMax -p TasksMax`, `journalctl --user -u obre1-relay-guard.service -n 3`, `python3 ~/.local/bin/obre1-room-ttl.py --dry-run`.
