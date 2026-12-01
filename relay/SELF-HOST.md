# Self-host the relay

`obre1-relay` is a blind relay: it orders and stores encrypted ops, checks signatures and roles, and never holds a key. One binary, one SQLite file, about 150 MiB at 3,000 open sockets. Run your own, then paste its `https://` URL into the plugin under Settings, Relay URL.

Every option below serves `GET /v1/health` (`{"ok":true,...}`) and keeps all state under `/data`. Run one instance per data directory.

## Docker

```sh
cd relay
docker build -t obre1-relay .
docker run -d --name obre1-relay --restart unless-stopped -p 127.0.0.1:8787:8787 -v obre1-data:/data obre1-relay
curl -s http://127.0.0.1:8787/v1/health
```

The container runs as uid 10001 and has a healthcheck. Clients need HTTPS: put it behind your TLS proxy, or use Tailscale Funnel below.

## Tailscale Funnel (Mac or Linux, no server)

```sh
docker run -d --name obre1-relay --restart unless-stopped -p 127.0.0.1:8787:8787 -v obre1-data:/data obre1-relay && tailscale funnel --bg 8787
```

Without Docker: `cargo install --path relay`, then `obre1-relay --listen 127.0.0.1:8787 --data ~/.local/state/obre1-relay & tailscale funnel --bg 8787`.

Relay URL: `https://<machine>.<tailnet>.ts.net`. `tailscale funnel status` prints it. Funnel must be enabled for the tailnet.

## Fly.io

```sh
cd relay
fly launch --copy-config --no-deploy --name <your-app>
fly volumes create obre1_data --size 1 --region iad
fly deploy
```

`fly.toml` sets 512 MB, one always-on machine, the volume at `/data`, the health check, and a connection limit sized for WebSockets. Relay URL: `https://<your-app>.fly.dev`.

## Railway

1. New project, deploy from your fork of this repo.
2. Service settings: Root Directory `relay`, Config File `/relay/railway.json`.
3. Add a volume mounted at `/data`.
4. Networking: generate a domain on port `8787`.

`railway.json` builds the Dockerfile, keeps one replica, and checks `/v1/health`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Listen port inside the container |
| `OBRE1_PUBLIC_ORIGIN` | none | Extra browser origin allowed by CORS, for a self-hosted web guest |
| `OBRE1_LOG` | `info` | Log filter. Logs carry no content, names, paths or IPs |

Backups: the relay writes a SQLite online backup to `/data/backups` every 24 h and keeps 7. Back up the volume to keep more.

Behind a platform proxy (Fly, Railway) every client reaches the relay from the proxy's address, so the per-IP handshake cap (20 sockets mid-handshake per room) is shared by all clients. Behind Cloudflare Tunnel or a loopback proxy that sets `CF-Connecting-IP`, it is per client.
