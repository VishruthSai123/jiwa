# Jiwa Mobile relay

A small blind relay plus the static Jiwa Mobile phone app. It routes opaque,
end-to-end encrypted WebSocket frames between one PC running Jiwa and its paired
phones. It never receives audio, screen frames, commands, device keys or pairing
secrets.

## Run locally (same computer / testing)

From the repository root:

```powershell
npm run relay
```

The relay listens on `http://127.0.0.1:8787`. In Jiwa open **Phone**, set the
relay URL to `http://127.0.0.1:8787`, turn **Phone access** on, and show a
pairing code. `http://127.0.0.1` works only on the computer itself. To open the
phone app from another device, serve the relay over HTTPS.

## Run for real phones (HTTPS/WSS)

A phone browser only allows microphone access on an HTTPS page, so production
needs a TLS-terminating reverse proxy in front of the relay (Caddy, nginx,
Traefik, or a container platform's HTTPS router). WebSocket upgrades must be
allowed.

Docker:

```sh
docker build -t jiwa-relay ./relay
docker run -d --name jiwa-relay -p 127.0.0.1:8787:8787 \
  -e PUBLIC_ORIGIN=https://relay.example.com \
  jiwa-relay
```

Caddy example (`/etc/caddy/Caddyfile`):

```text
relay.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

Environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` inside a container. |
| `PORT` | `8787` | Listen port. |
| `PUBLIC_ORIGIN` | derived from `Host` | Exact external origin, e.g. `https://relay.example.com`. Set this behind a reverse proxy; it is used for the PWA WebSocket Origin check and for pairing descriptors. |
| `PUBLIC_DIR` | `relay/public` | Static phone app directory. |

Then in Jiwa **Phone** set the relay URL to `https://relay.example.com` and show
a pairing code. Scan the QR with the phone camera, or open the same address on
the phone and enter the 6-digit code under **Pair this phone**.

The relay keeps channel metadata in memory. Use one process (no load-balanced
replicas). If it restarts, Jiwa reconnects and re-registers device token hashes
and pairings automatically.

## Security notes

- Hosts register with a 256-bit secret and connect outbound; no inbound port is
  opened on the PC.
- Devices attach with a phone-generated 256-bit token whose hash is registered
  by the PC. Pairing lanes exist only while a single-use 2-minute offer is open.
- Device WebSockets must come from the relay's own origin; host sockets with a
  browser `Origin` header are refused.
- Manual-code lookup is `POST /api/pair/lookup` with JSON + same-origin checks
  and a per-IP limit of 5 attempts per 10 minutes. The relay stores only a keyed
  hash of each active code.
- Frames are capped at 256 KiB, device buffers at 64 frames / 2 MiB, and silent
  or dead WebSockets are removed by ping/pong.
- Revoking a phone on the PC removes its token hash and closes its live socket
  with code 4403 in the same operation.
- The phone app is static and uses no third-party scripts; CSP is sent on every
  response. Pairing secrets stay in the URL fragment and never reach the relay
  in an HTTP request.

## Health check

`GET /api/health` returns `{"ok":true,"v":1}`.
