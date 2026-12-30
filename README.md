# OPNsense OS (`OPNOS`)

[![Rust](https://img.shields.io/badge/Rust-2021-orange?logo=rust)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-18%20%2B%20TypeScript-61dafb?logo=react)](https://react.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, self-hosted network console for **OPNsense**. Zero-fork Rust telemetry on FreeBSD, a single static Axum + SQLite server with no external database, and a UniFi-inspired live React UI that runs comfortably on a 4-core N150 box.

![OPNsense OS Overview](docs/images/overview.png)

## What it does

- **Live gateway overview**: 1-second WAN/LAN/VLAN/VPN throughput mirrored bar histograms (`2m` / `15m` / `1h` / `6h` / `24h`), CPU/memory/load stats, WAN IPv4 & IPv6 prefix, and a 3D N150 router chassis view with animated live port activity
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
│ opnsense-agent (static Rust binary)      │   WebSocket +    │ opnsense-server (Axum + SQLite WAL + SPA)  │
│ • sysctl / getifaddrs (zero-fork 1s)     │ ──Bearer Auth──▶ │ • 3,600-sample 1s in-memory ring buffer    │
│ • dpinger Unix sockets + TCP WAN probes  │                  │ • Batched 10s SQLite rollups (7d retain)   │
│ • dnsmasq + arp + ndp + OUI merger       │                  │ • /ws/live fan-out + REST API + React UI   │
│ ~14 MB RAM · <0.1% CPU                   │                  │ ~18 MB RAM · zero external DB required     │
└──────────────────────────────────────────┘                  └────────────────────────────────────────────┘
```

| Component | Target | Typical Footprint | Notes |
| --- | --- | --- | --- |
| `opnsense-agent` | `x86_64-unknown-freebsd` | ~14 MB RAM, <0.1% CPU | Pure `libc` `sysctl`/`getifaddrs` on the 1s tick loop; `arp`/`ndp` runs every 10s |
| `opnsense-server` | `x86_64-unknown-linux-musl` | ~18 MB RAM, minimal disk I/O | Embedded SQLite (WAL), batched flushes & dirty-checked device sync, 7-day auto-pruning |
| `web/` UI | Static SPA (`web/dist`) | ~88 KB gzipped JS + CSS | Served directly by `opnsense-server`; zero runtime Node.js dependency |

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

# Terminal 2: Start the mock agent (pre-seeds synthetic live telemetry)
make dev-agent

# Terminal 3: Start the Vite dev server (proxies /api and /ws to 127.0.0.1:8090)
cd web && npm install && npm run dev
```

Open `http://localhost:5173`.

### 2. Build Release Binaries

Cross-compile both static release binaries + production UI from macOS (or Linux) with [`cargo-zigbuild`](https://github.com/rust-cross/cargo-zigbuild):

```sh
rustup target add x86_64-unknown-linux-musl x86_64-unknown-freebsd
brew install zig
cargo install cargo-zigbuild

./scripts/build-release.sh
```

Release artifacts are written to:
- `target/x86_64-unknown-linux-musl/release/opnsense-server`
- `target/x86_64-unknown-freebsd/release/opnsense-agent`
- `web/dist/`

### 3. Deploy the Server (Docker / TrueNAS)

1. Build the minimal Alpine image containing `opnsense-server` and `web/dist`:
   ```sh
   docker build -f deploy/truenas/Dockerfile -t opnsense-os:latest .
   ```
2. Create a local `.env` next to [`deploy/truenas/compose.yaml`](deploy/truenas/compose.yaml) with a strong random `AGENT_TOKEN` (`openssl rand -hex 32`), adjust the bind IP / reverse proxy labels for your network, and start it:
   ```sh
   docker compose -f deploy/truenas/compose.yaml up -d
   ```

### 4. Deploy the Agent (OPNsense / FreeBSD)

1. Copy `target/x86_64-unknown-freebsd/release/opnsense-agent` to `/usr/local/bin/opnsense-agent` (`chmod 0755`).
2. Copy [`deploy/opnsense/opnsense-os-agent.env.example`](deploy/opnsense/opnsense-os-agent.env.example) to `/usr/local/etc/opnsense-os-agent.env` (`chmod 0600`) and set `AGENT_SERVER_URL`, `AGENT_TOKEN`, and `INTERFACE_MAP`.
3. Install the `rc.d` daemon and OPNsense boot syshook:
   ```sh
   install -m 0755 deploy/opnsense/opnsense_os_agent.rc /usr/local/etc/rc.d/opnsense_os_agent
   install -m 0755 deploy/opnsense/96-opnsense-os-agent /usr/local/etc/rc.syshook.d/start/96-opnsense-os-agent
   /usr/local/etc/rc.d/opnsense_os_agent onestart
   ```

## Security & Privacy

- **Keep the dashboard private**: bind `opnsense-server` to your LAN or place it behind an authenticated reverse proxy / VPN (such as Tailscale or WireGuard). Never expose the console unauthenticated on the public internet.
- **Agent authentication**: always set a strong random `AGENT_TOKEN` (`chmod 0600` on `/usr/local/etc/opnsense-os-agent.env`); `/ws/agent` enforces Bearer token auth whenever `AGENT_TOKEN` is set.
- **Public-repo safety**: contributors and coding agents should follow [`AGENTS.md`](AGENTS.md) and run `./scripts/check-public-safe.sh --staged` (or `--tracked`) so no real IPs, tokens, `.env`, or `.db` files are ever committed.

## Development

```sh
# Run all Rust unit + end-to-end integration tests
cargo test --workspace

# Type-check and build the React UI
cd web && npm run build

# Audit tracked files for secrets or non-documentation IPs
./scripts/check-public-safe.sh --tracked
```

Workspace layout:
- `shared/` (`opnsense-shared`): Wire protocol (`AgentEnvelope`), REST DTOs, and live WebSocket frames (`LiveFrame`)
- `agent/` (`opnsense-agent`): FreeBSD native collector, `dpinger`/TCP probes, device merger, and `--mock` generator
- `server/` (`opnsense-server`): Axum HTTP/WS server, ring buffer, batched SQLite WAL store, and SPA fallback
- `web/`: Vite + React + TypeScript + Tailwind CSS console
- `deploy/`: Ready-to-use OPNsense `rc.d`/syshook scripts and Docker/TrueNAS templates

## License & Attribution

Licensed under the [MIT License](LICENSE).

The UniFi-inspired visual design system, Porcelain/Graphite design tokens, 3D N150 router chassis illustration, vector hardware device glyphs, mirrored vertical bar throughput histograms, and health bar primitives are ported and adapted from **[HomeLab OS (`imetn/homelab-os`)](https://github.com/imetn/homelab-os)** under the MIT License — see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full attribution.
