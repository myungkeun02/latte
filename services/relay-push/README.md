# `@ax-devstudio/relay-push`

Lightweight, self-hostable **Cloud Relay + Centralized APNs Push Server** for **ax-devstudio**.

Pairs an iPhone/iPad with one or more Macs behind home/corporate NAT via QR code in seconds — with **zero Tailscale, zero Cloudflare Tunnel, and zero per-user APNs `.p8` key setup**.

## Architecture

```text
iPhone / iPad App (WKWebView + SSE + SwiftTerm WS)
        │
        │  HTTPS / WSS
        │  https://<machineId>.relay.axstudio.dev/m/v1/app/...
        │  (or fallback: https://relay.axstudio.dev/r/<machineId>/m/v1/app/...)
        ▼
┌───────────────────────────────────────────────┐
│            @ax-devstudio/relay-push           │
│  • Per-machine subdomain + /r/<id> router     │
│  • Binary/JSON multiplexed tunnel broker      │
│  • Pairing brute-force & rate-limit edge guard│
│  • Multi-Mac Federation relay                 │
│  • Centralized HTTP/2 APNs Alert & LiveAct    │
└───────────────────────▲───────────────────────┘
                        │ Outbound WSS tunnel (NAT-friendly)
                        │ wss://<relay>/tunnel/connect?machineId=<id>
                        │ Authorization: Bearer <machineSecret>
                  Mac Daemon (@ax-devstudio/daemon)
```

## Key Features

- **Per-Machine Subdomain Routing (`https://<machineId>.<relayBaseDomain>/m/v1/app/...`)**:
  - Preserves exact `/m/v1/app/dev/web/<host>/<port>/...` paths verbatim so `Set-Cookie: ax_web=...; Path=/m/v1/app/dev/web/...`, HTML `<base href>`, and browser cookie/storage isolation work per Mac without rewriting.
  - Injects `X-Forwarded-Proto: https` when TLS/proxied so the Mac daemon sets `Secure` on `ax_web` cookies.
  - Local-dev / IP fallback mode `/r/<machineId>/m/...` strips `/r/<machineId>` and injects `X-Forwarded-Prefix: /r/<machineId>`.
- **Outbound Multiplexed Tunnel (`protocol.ts`, `tunnel.ts`)**:
  - Concurrent HTTP, SSE, binary upload/download, and WebSocket streams over a single outbound WebSocket without head-of-line blocking.
  - Streams up to **12 MB** uploads in **64 KB** chunks and **20 MB** responses.
  - **Zero-buffering SSE**: flushes `res_head` and `res_chunk` immediately with TCP `noDelay` and `X-Accel-Buffering: no`.
  - **Immediate `stream_cancel`**: closing an SSE stream or aborting a download sends `stream_cancel` immediately so daemon stream slots never leak.
  - **WebSocket PTY passthrough**: `ws_open` / `ws_opened` / `ws_data` / `ws_close` frames carry remote `/m/v1/app/dev/pty` (`SwiftTerm`) sessions seamlessly.
  - **25s heartbeat**: detects dead NAT connections quickly and returns `503 { ok: false, error: "machine_offline" }`.
- **Edge Protection & Multi-Mac Federation (`security.ts`, `router.ts`)**:
  - **Safe-by-default proxy handling**: `RELAY_TRUST_PROXY` defaults to `false` so spoofed `X-Forwarded-For` / `CF-Connecting-IP` / `X-Forwarded-Host` headers are ignored unless explicitly enabled. When running behind a reverse proxy, set `RELAY_TRUST_PROXY=true` and `RELAY_TRUSTED_PROXIES` (comma-separated IPs or IPv4/IPv6 CIDRs); the relay selects the rightmost untrusted hop from `X-Forwarded-For`.
  - **Registration & WebSocket upgrade rate limits**: `POST /v1/machines/register` rejects reserved subdomain names (`www`, `api`, `relay`, `admin`, `root`, `auth`, `push`, `tunnel`, `status`, `health`, `localhost`, `mail`, `static`, `assets`), enforces per-IP registration limits (default `10 / hour`), and validates `RELAY_REGISTRATION_TOKEN` in constant time. WebSocket upgrades (`/tunnel/connect` and proxied `/m/v1/app/dev/pty`) are rate-limited per IP (`RELAY_WS_UPGRADE_RPM`, default `60 / min`).
  - Pairing endpoint (`POST /m/p/<nonce>/app`): 20 req / 10 min sliding rate limit + 10 consecutive `401`/`403` lockout → `423 Locked` for 15 min with `retryAfterSec`.
  - Multi-Mac Federation (`/v1/federation/<targetMachineId>/dev/v1/...`): allows sibling Macs in the same `accountId` group to communicate directly through the relay.
  - **Privacy-by-design**: never logs request/response bodies, `Authorization`, `Cookie`, `Set-Cookie`, or device push tokens.
- **Centralized APNs Push & Live Activities (`apns.ts`, `push-routes.ts`)**:
  - Holds a single Apple Team `.p8` key (`APNS_KEY_PATH` or `APNS_KEY_PEM`), signs ES256 JWTs cached for 50 minutes, and maintains persistent HTTP/2 sessions to `api.push.apple.com` and `api.sandbox.push.apple.com`.
  - Supports both `POST /v1/push/send` and in-tunnel `push_send` control frames.
  - Supports `kind: "alert"` (`DEV_PERM`, `DEV_ASK`, `AX_CARD`, `AX_OPEN`, `interruptionLevel`, `collapseId`, `priority`) and `kind: "liveactivity"` (`update` / `end`, `contentState`, `staleDate`, `dismissalDate`).
  - Strictly validates `apns-topic` against `APNS_BUNDLE_ID`, enforces bounded per-device and global push queues (`RELAY_APNS_MAX_QUEUE_PER_DEVICE`, `RELAY_APNS_MAX_TOTAL_QUEUED`, returning `429 PushQueueFull` on overflow and `503 ServiceClosed` on shutdown), and returns `shouldClearToken: true` on `410` or `400 BadDeviceToken / DeviceTokenNotForTopic / Unregistered`.
  - Runs automatically in **dry-run / mock mode** when no `.p8` key is configured.

## Quick Start (Local Development)

```bash
# From monorepo root
pnpm --filter @ax-devstudio/relay-push dev
```

Copy `.env.example` to `.env` and adjust as needed. When no APNs key is set, the server starts in `apns=dry-run` mode on `http://0.0.0.0:8787`.

## Production Security Checklist

Before exposing `@ax-devstudio/relay-push` to the public internet:

1. **Reverse proxy trust (`RELAY_TRUST_PROXY` & `RELAY_TRUSTED_PROXIES`)**:
   - `RELAY_TRUST_PROXY` defaults to `false`. Leave it `false` if clients connect directly to the relay.
   - Behind Caddy, Nginx, Cloudflare, or Fly.io, set `RELAY_TRUST_PROXY=true` **and** restrict `RELAY_TRUSTED_PROXIES` to your proxy's exact IPs or IPv4/IPv6 CIDRs (e.g. `RELAY_TRUSTED_PROXIES=127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12`) so untrusted clients cannot spoof `X-Forwarded-For`, `CF-Connecting-IP`, or `X-Forwarded-Host`.
2. **Protect machine registration (`RELAY_REGISTRATION_TOKEN`)**:
   - Set a high-entropy `RELAY_REGISTRATION_TOKEN` (clients pass `Authorization: Bearer <token>` or `X-Registration-Token: <token>`, verified in constant time), **or** disable open registration with `RELAY_ALLOW_OPEN_REGISTRATION=false` and pre-seed `RELAY_MACHINES_JSON`.
   - Running with `NODE_ENV=production`, `RELAY_ALLOW_OPEN_REGISTRATION=true`, and no `RELAY_REGISTRATION_TOKEN` emits a startup warning (`open_registration_enabled_without_token`).

## Self-Hosting

### Docker Compose + Caddy (Recommended)

```bash
cd services/relay-push
cp .env.example .env
cp Caddyfile.example Caddyfile
# Edit .env (set RELAY_BASE_DOMAIN, RELAY_REGISTRATION_TOKEN, and optional APNs credentials)
# Edit Caddyfile (replace relay.example.com with your domain)
docker compose up -d --build
```

### Docker (Standalone)

Build from the repository root:

```bash
docker build -f services/relay-push/Dockerfile -t ax-devstudio/relay-push .
docker run -d \
  --name ax-relay-push \
  -p 8787:8787 \
  -v ax-relay-data:/data \
  -e RELAY_BASE_DOMAIN=relay.your-domain.com \
  -e RELAY_REGISTRATION_TOKEN="$(openssl rand -hex 32)" \
  -e RELAY_STATE_PATH=/data/machines.json \
  -e APNS_BUNDLE_ID=dev.axstudio.app \
  ax-devstudio/relay-push
```

Put a reverse proxy (Caddy, Nginx, Cloudflare, or Fly.io) with wildcard TLS (`*.relay.your-domain.com`) in front of port `8787`.

### Health, Readiness & Metrics Endpoints

- `GET /healthz`: minimal liveness probe (`200 { ok: true, status: "ok" }`).
- `GET /readyz`: readiness probe — returns `503` during graceful shutdown or if registry storage encounters read/write errors (registry mutations fail closed with `503` and roll back in-memory state when persistence fails).
- `GET /v1/metrics`: token-protected operational snapshot (`Authorization: Bearer <RELAY_METRICS_TOKEN>` or `X-Metrics-Token`, falling back to `RELAY_REGISTRATION_TOKEN`).
- `DELETE /v1/machines/:id` and `POST /v1/machines/:id/rotate-secret`: authenticated by either the machine's current secret or `RELAY_REGISTRATION_TOKEN`.

### Fly.io (Single Command)

```bash
cp services/relay-push/fly.toml.example services/relay-push/fly.toml
# Edit app name & RELAY_BASE_DOMAIN
fly volumes create relay_data --size 1
fly certs add relay.your-domain.com
fly certs add '*.relay.your-domain.com'
fly secrets set \
  APNS_TEAM_ID=YOURTEAMID \
  APNS_KEY_ID=YOURKEYID1 \
  APNS_KEY_PEM="$(cat AuthKey_YOURKEYID1.p8)"
fly deploy --config services/relay-push/fly.toml --dockerfile services/relay-push/Dockerfile .
```

## Wire Protocol Summary

See [`src/protocol.ts`](./src/protocol.ts) for the exported `RelayTunnelProtocol` helpers and TypeScript types shared with `@ax-devstudio/daemon`:

- Control frames are JSON text WebSocket frames (`req_open`, `req_end`, `res_head`, `res_end`, `stream_cancel`, `ws_open`, `ws_opened`, `ws_close`, `push_send`, `push_result`, `ping`, `pong`).
- High-throughput data frames (`req_chunk`, `res_chunk`, `ws_data`) support both **compact binary WebSocket frames** (default, zero base64 overhead) and **JSON base64 frames** (opt-in via `?encoding=json` on `/tunnel/connect`).
