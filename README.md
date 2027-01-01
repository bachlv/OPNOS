# OPNOS

[![Rust](https://img.shields.io/badge/Rust-2021-orange?logo=rust)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19%20%2B%20TypeScript-61dafb?logo=react)](https://react.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, self-hosted network console. The agent collects live telemetry on OPNsense / FreeBSD, and the static Axum + SQLite server serves a UniFi-inspired React UI without an external database.

![OPNOS Overview](docs/images/overview.png)

## What it does

- **Live gateway overview**: 1-second upload and download line charts for selected WAN/LAN/VLAN/VPN interfaces (`2m` / `15m` / `1h` / `6h` / `24h`), CPU/memory/load stats, WAN IPv4 & IPv6 prefix, and a 3D N150 router chassis view with animated live port activity
- **Gateways & WAN probes**: reads OPNsense `dpinger` Unix sockets directly and runs async TCP probes (`1.1.1.1:443`, `8.8.8.8:443`, or custom targets) with RTT, jitter, packet loss, and a 24-segment line health bar
- **Interfaces & tunnels**: per-interface Rx/Tx throughput, packet rates, drops/errors, inline sparklines, and WireGuard / Tailscale tunnel visibility
- **Client inventory**: merges `dnsmasq.leases`, `arp -an`, `ndp -an`, and OPNsense's hostwatch OUI vendor table into a searchable device list with subnet grouping, hardware glyphs, and a slide-over inspector drawer
- **Instant local preview**: built-in `--mock` agent pre-seeds synthetic live telemetry so you can run and explore the full UI on macOS or Linux without a router
- **Dark & light themes**: responsive desktop + mobile layout with History API clean URLs (`/`, `/interfaces`, `/gateways`, `/devices`)

> **Roadmap**: Phase 1 focuses on read-only, ultra-low-overhead observability. Planned next steps include optional gateway failover visibility, per-client traffic counters, and opt-in firewall/pf state metrics.

## Why it's lightweight

OPNsense stays fast because the agent never shells out on its 1-second hot path, and the server keeps recent history in memory while batching SQLite writes to avoid constant disk wakeups.

```text
OPNsense (FreeBSD amd64)                                      Server (Linux x86_64 / Docker)
┌──────────────────────────────────────────┐                  ┌────────────────────────────────────────────┐
│ opnos-agent (native FreeBSD binary)   │   WebSocket +    │ opnos-server (Axum + SQLite WAL + SPA)  │
│ • sysctl / getifaddrs (zero-fork 1s)     │ ──Noise_IK E2E─▶ │ • 3,600-sample 1s in-memory ring buffer    │
│ • dpinger Unix sockets + TCP WAN probes  │  (X25519/ChaCha) │ • Batched SQLite rollups (7d retain)       │
│ • dnsmasq + arp + ndp + OUI + PF + DNS   │                  │ • /ws/live fan-out + REST API + React UI   │
│ ~14 MB RAM · <0.1% CPU                   │                  │ ~18 MB RAM · zero external DB required     │
└──────────────────────────────────────────┘                  └────────────────────────────────────────────┘
```

| Component | Target | Typical Footprint | Notes |
| --- | --- | --- | --- |
| `opnos-agent` | `x86_64-unknown-freebsd` | ~14 MB RAM, <0.1% CPU | Pure `libc` `sysctl`/`getifaddrs` on the 1s tick loop; `arp`/`ndp` runs every 10s |
| `opnos-server` | `x86_64-unknown-linux-musl` | ~18 MB RAM, minimal disk I/O | Embedded SQLite (WAL), batched flushes & dirty-checked device sync, 7-day auto-pruning |
| `web/` UI | Static SPA (`web/dist`) | ~88 KB gzipped JS + CSS | Served directly by `opnos-server`; zero runtime Node.js dependency |

## Requirements & Compatibility

| | Requirement |
| --- | --- |
| **Router (Agent)** | OPNsense on FreeBSD 14–15 `amd64` (tested on N150 multi-NIC appliances) |
| **Collector (Server)** | Any Linux `x86_64` host or Docker / TrueNAS container (Alpine + static musl binary) |
| **Interfaces** | Configurable via `INTERFACE_MAP` (PPPoE, Ethernet, VLANs, WireGuard, Tailscale) |
| **Gateways** | OPNsense `dpinger` sockets in `/var/run` + optional `WAN_PROBES` TCP targets |
| **Client discovery** | `dnsmasq` leases (`/var/db/dnsmasq.leases`), `arp -an`, `ndp -an`, optional hostwatch OUI DB |

Missing optional components (such as `dpinger` sockets, `dnsmasq`, or the OUI database) degrade gracefully without breaking the rest of the console.

## Quick Start

### 1. Local Mock Preview (macOS / Linux)

Try the full stack locally with synthetic data — no OPNsense box needed:

```sh
# Terminal 1: Start the collector & API server
make dev-server

# Terminal 2: Get a fresh setup token against the same database
DB_PATH=./dev.db cargo run -p opnos-server -- admin bootstrap-token

# Terminal 3: Start the Vite dev server (proxies /api and /ws to 127.0.0.1:8090)
cd web && pnpm install && pnpm dev
```

Open `http://localhost:5173`, enter the token, and choose a username or email and a password. The wizard shows **Generate new key** on a fresh install and displays the server public key after setup. Start the mock agent in a terminal at the repository root, then sign in and select **Adopt** in the console.

```sh
AGENT_SERVER_PUBKEY="<public_key_from_setup>" make dev-agent
```

If serving the built UI directly on `http://localhost:8090`, set `WEB_ORIGIN=http://localhost:8090` when running `make dev-server`.

### 2. Build Release Binaries

Build the static Linux server, native FreeBSD agent, and production UI from macOS (or Linux) with [`cargo-zigbuild`](https://github.com/rust-cross/cargo-zigbuild):

```sh
rustup target add x86_64-unknown-linux-musl x86_64-unknown-freebsd
brew install zig pnpm
cargo install cargo-zigbuild

./scripts/build-release.sh
```

Release artifacts are written to:
- `target/x86_64-unknown-linux-musl/release/opnos-server`
- `target/x86_64-unknown-freebsd/release/opnos-agent`
- `web/dist/`

### 3. Deploy the Server (Docker / TrueNAS)

1. Build the minimal Alpine image containing `opnos-server` and `web/dist`:
   ```sh
   docker build -f deploy/truenas/Dockerfile -t opnos:latest .
   ```
2. Adjust the bind IP and reverse proxy labels in [`deploy/truenas/compose.yaml`](deploy/truenas/compose.yaml), and set `WEB_ORIGIN` to the exact HTTPS browser origin, including a non-default port if used. Start the service and retrieve a bootstrap token from an owner-controlled terminal.
   ```sh
   docker compose -f deploy/truenas/compose.yaml up -d
   docker compose -f deploy/truenas/compose.yaml exec opnos \
     /app/opnos-server admin bootstrap-token
   ```
3. Open the configured web origin. Enter the token and choose the administrator login and password. The wizard checks for a server key and shows what setup will do.
   - **Generate new key** creates a persistent X25519 key with mode `0600`. When replacing an existing key, OPNOS stores the replacement beside `SERVER_KEY_PATH` with a `.replacement` suffix and updates the saved credentials to use it. Update each agent’s pin after replacement. Keep the SQLite database and key files together in backups.
   - **Use existing key** is selected by default when a Base64-encoded X25519 private key is already at `SERVER_KEY_PATH` (normally `/data/server.key`). Keep the private key on the server and share only the public key.
4. Copy the displayed Base64 public key into each agent's `AGENT_SERVER_PUBKEY` setting. The Overview sidebar and the authenticated `GET /api/transport` also show the public key and fingerprint after setup. Existing installations continue to use their configured identity and agent adoptions.

For an upgrade, keep your current TrueNAS app or Compose service name, mounts, `DB_PATH`, `SERVER_KEY_PATH`, and `WEB_ORIGIN`. Change a bind-mounted server entry point to the new `opnos-server` path. The packaged image also provides `/app/opnsense-server` as a compatibility symlink. Without a database path override, the server uses an existing `/data/opnsense-os.db` or defaults to `/data/opnos.db` for fresh installs.

### 4. Deploy the Agent (OPNsense / FreeBSD)

1. Copy `target/x86_64-unknown-freebsd/release/opnos-agent` to `/usr/local/bin/opnos-agent` (`chmod 0755`).
2. Copy [`deploy/opnsense/opnos-agent.env.example`](deploy/opnsense/opnos-agent.env.example) to `/usr/local/etc/opnos-agent.env` (`chmod 0600`) and set `AGENT_SERVER_URL`, `AGENT_SERVER_PUBKEY` (the server's Base64 X25519 public key), and `INTERFACE_MAP`.
3. Install the `rc.d` daemon and OPNsense boot syshook:
   ```sh
   install -m 0755 deploy/opnsense/opnos_agent.rc /usr/local/etc/rc.d/opnos_agent
   install -m 0755 deploy/opnsense/96-opnos-agent /usr/local/etc/rc.syshook.d/start/96-opnos-agent
   /usr/local/etc/rc.d/opnos_agent onestart
   ```
4. On first start, `opnos-agent` auto-generates `/usr/local/etc/opnos-agent.key` (`0600`) if it has no configured or existing key, then initiates a `Noise_IK` handshake. Sign in and click **Adopt** in the UI's "Ready to adopt" banner, or pre-authorize via `ALLOWED_AGENT_PUBKEYS`, to start encrypted telemetry streaming.

For an existing OPNsense installation, you can keep the `opnsense_os_agent` service, its boot syshook, and its env file. Install the new binary alongside the previous one, set `sysrc opnsense_os_agent_bin=/usr/local/bin/opnos-agent`, and restart with `service opnsense_os_agent onerestart`. Retain your existing `AGENT_SERVER_PUBKEY` and any explicit `AGENT_KEY_PATH`. Without an override, the agent checks `/usr/local/etc/opnsense-agent.key` and `/usr/local/etc/opnsense-os-agent.key` before using the new default. If you switch to the new service scripts, stop the old service and remove its boot hook before starting the new one to avoid running two agents.

### Rebuild and redeploy an existing installation

Run [`scripts/redeploy.py`](scripts/redeploy.py) with Python 3.11 or newer and `websockets>=13` installed, plus the release build tools above. Create `${XDG_CONFIG_HOME:-$HOME/.config}/opnos/redeploy.json` outside the checkout and set its mode to `0600`. Substitute your own management URL, authorized TrueNAS API key, app name, SSH target, and service name.

```json
{
  "truenas_url": "https://truenas.example.com",
  "truenas_api_key": "replace-with-authorized-api-key",
  "truenas_app": "opnos",
  "agent_ssh": ["ssh", "root@router.example.com"],
  "agent_service": "opnos_agent",
  "agent_binary": "/usr/local/bin/opnos-agent"
}
```

```sh
python3 scripts/redeploy.py both
python3 scripts/redeploy.py server
python3 scripts/redeploy.py agent
```

`server` includes the web UI. Use `--config /path/to/private.json` for another profile or `--build-only` for a local build with no host access. Cargo and pnpm reuse the checkout's build and dependency caches. The existing app must be a TrueNAS SCALE custom app with a Python-capable image, one container, `/app/bin`, `/app/web`, and `/app/data` bind mounts, and explicit `DB_PATH`, `SERVER_KEY_PATH`, `WEB_DIR`, and `WEB_ORIGIN`. The management API needs access to app jobs and the container console. For agent deployment, SSH must accept the target using a known host key and an account authorized to manage the installed FreeBSD service. Both hosts must be available for the server-side HTTPS and adopted-agent telemetry checks even when deploying the agent alone.

The command stages checksummed artifacts, tests the Linux build in isolation, and restarts only the selected services. Keep administrator setup and other configuration changes outside this maintenance window. On a failed check, it restores the previous executables and UI, then verifies HTTPS and returning telemetry. Each server release keeps a private SQLite and server key snapshot with its previous binary and index inside the reported rollback directory. Versioned assets stay in place so the prior index can still load them. The agent retains its previous binary in the reported rollback directory. A binary rollback leaves live SQLite data in place. If an incompatible schema change prevents recovery, the operator can use the private snapshot during a separate restore. Interrupted runs that lose management connectivity may leave the helper and backups available for recovery.

## Security & Privacy

- **Administrator setup** uses a one-time token issued by `opnos-server admin bootstrap-token` against the same persistent `DB_PATH` the server uses. The owner command prints a fresh token valid for 30 minutes and replaces any previous token. Account creation consumes it and closes setup. Keep the token private until used. For terminal-only setup, use `opnos-server admin setup USERNAME_OR_EMAIL` with the serving `DB_PATH` and `SERVER_KEY_PATH`.
- **Administrator sign-in** accepts the chosen username or email regardless of ASCII letter case. Browser and terminal setup require at least 8 characters and accept passwords up to 1024 bytes. OPNOS stores passwords as Argon2id hashes. An existing administrator cannot be replaced through setup.
- **Password changes** are available in **Settings → Authentication**. Enter your current password and a new password, then sign in again. A successful change signs the administrator out on all devices.
- **Browser sessions** expire after eight hours and are invalidated at sign-out, including live WebSockets. Operator APIs require the session cookie. API mutations and browser WebSocket upgrades also require an `Origin` header matching `WEB_ORIGIN`. The unauthenticated `/healthz` exposes process liveness. The authenticated `/api/healthz` includes agent status.
- **HTTPS and reverse proxies**. Terminate browser HTTPS at the reverse proxy and forward the original `Origin`, cookies, and `/ws/live` upgrade. Existing OIDC access controls at the proxy can continue to authorize entry to the console. OPNOS then prompts for its administrator credentials and issues its own session. Route Noise agents to `/ws/agent` without browser authentication at the proxy. Plain HTTP browser sign-in is available for loopback development.
- **End-to-end encrypted agent transport (`Noise_IK_25519_ChaChaPoly_BLAKE2s`)**: `/ws/agent` requires a 1-RTT mutually authenticated Noise_IK handshake over WebSocket Binary frames with chunked framing for large payloads (>64 KiB). No plaintext tokens are transmitted in HTTP upgrade headers or query strings, and plaintext WebSocket frames, wrong server keys, tampered ciphertexts, replays, and unadopted agents are strictly rejected.
- **UniFi-style agent adoption**: `opnos-server` persists adopted agent public keys in SQLite (written only on adopt/revoke) and also supports `ALLOWED_AGENT_PUBKEYS` env pre-authorization. Unadopted agents appear in the UI/API for explicit one-click adoption before any telemetry is accepted.
- **Public-repo safety**: contributors and coding agents should follow [`AGENTS.md`](AGENTS.md) and run `./scripts/check-public-safe.sh --staged` (or `--tracked`) so no real IPs, tokens, `.env`, `.key`, or `.db` files are ever committed.

## Development

```sh
# Run all Rust unit + end-to-end integration tests
cargo test --workspace

# Type-check and build the React UI
cd web && pnpm build

# Audit tracked files for secrets or non-documentation IPs
./scripts/check-public-safe.sh --tracked
```

Workspace layout:
- `shared/` (`opnos-shared`): Wire protocol (`AgentEnvelope`), REST DTOs, and live WebSocket frames (`LiveFrame`)
- `agent/` (`opnos-agent`): FreeBSD native collector, `dpinger`/TCP probes, device merger, and `--mock` generator
- `server/` (`opnos-server`): Axum HTTP/WS server, ring buffer, batched SQLite WAL store, and SPA fallback
- `web/`: Vite + React + TypeScript + Tailwind CSS console
- `deploy/`: Ready-to-use OPNsense `rc.d`/syshook scripts and Docker/TrueNAS templates

## License & Attribution

Licensed under the [MIT License](LICENSE).

The UniFi-inspired visual design system, Porcelain/Graphite design tokens, 3D N150 router chassis illustration, vector hardware device glyphs, mirrored vertical bar throughput histograms, and health bar primitives are ported and adapted from **[HomeLab OS (`imetn/homelab-os`)](https://github.com/imetn/homelab-os)** under the MIT License — see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full attribution.
