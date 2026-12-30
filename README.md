# OPNOS (`opnsense-os`)

A lightweight, low-overhead Rust telemetry agent for OPNsense (FreeBSD `amd64`), an Axum + embedded SQLite collector/API server (Linux `x86_64` musl), and a UniFi-inspired live React/TypeScript network console.

## Highlights

- **Zero-fork 1s FreeBSD telemetry agent (`opnsense-agent`)**: Reads CPU, memory, uptime, WAN IPv4/IPv6 prefix, and per-interface counters directly via `libc` (`sysctl` / `getifaddrs`), reads `dpinger` Unix sockets for gateway health, runs non-blocking TCP WAN latency probes, and merges `dnsmasq.leases`, `arp -an`, `ndp -an`, and OUI vendor lookups into a unified client inventory.
- **Lightweight Axum + SQLite server (`opnsense-server`)**: Authenticates the agent over `/ws/agent` (Bearer token), fans out live 1-second frames to browsers over `/ws/live`, keeps an in-memory 3,600-sample 1s ring buffer, and persists batched 10-second SQLite (WAL) rollups with 7-day retention alongside static SPA hosting.
- **Live UniFi-inspired Web Console (`web/`)**: Vite + React + TypeScript + Tailwind CSS dashboard featuring dark & light themes, an interactive 3D N150 router chassis view, mirrored vertical bar throughput histograms, gateway/probe latency strips, interface breakdowns, and a searchable device table + slide-over inspector drawer.
- **Built-in `--mock` mode**: Develop and preview the entire stack locally on macOS or Linux without an OPNsense router.

## Workspace Layout

- `shared/` (`opnsense-shared`): Wire protocol (`AgentEnvelope`), REST DTOs, and live browser WebSocket frames (`LiveFrame`).
- `agent/` (`opnsense-agent`): Pure-Rust OPNsense telemetry agent with FreeBSD native collectors and `--mock` simulator.
- `server/` (`opnsense-server`): Axum + SQLite collector, REST API, WebSocket fan-out, and SPA server.
- `web/`: React + TypeScript + Vite dashboard UI.
- `deploy/opnsense/`: FreeBSD `rc.d` daemon script, OPNsense boot syshook, and `.env.example` template.
- `deploy/truenas/`: Minimal Alpine `Dockerfile` and `compose.yaml` for running `opnsense-server` in Docker / TrueNAS.

## Quick Start (Local Demo with `--mock`)

```sh
# Terminal 1: Start the collector/API server
make dev-server

# Terminal 2: Start the mock agent streaming synthetic live telemetry
make dev-agent

# Terminal 3: Start the Vite dev server (proxies /api and /ws to 127.0.0.1:8090)
cd web && npm install && npm run dev
```

Open `http://localhost:5173` in your browser.

## Testing & Production Builds

### Run Tests & Frontend Build

```sh
# Run all Rust unit + end-to-end integration tests
cargo test --workspace

# Type-check and build production web assets (web/dist)
cd web && npm run build
```

### Cross-Compiling Release Binaries (from macOS)

Install the Rust cross-compilation toolchain with `cargo-zigbuild`:

```sh
rustup target add x86_64-unknown-linux-musl x86_64-unknown-freebsd
brew install zig
cargo install cargo-zigbuild
```

Build the UI and both static release binaries:

```sh
./scripts/build-release.sh
```

Or build targets individually:

```sh
cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnsense-server
cargo zigbuild --release --target x86_64-unknown-freebsd -p opnsense-agent
```

## Deployment Overview

### 1. Server (Docker / TrueNAS)

1. Build `web/dist` and the `x86_64-unknown-linux-musl` binary via `./scripts/build-release.sh`.
2. Build the container image:
   ```sh
   docker build -f deploy/truenas/Dockerfile -t opnsense-os:latest .
   ```
3. Configure `AGENT_TOKEN` in a local `.env` file (not committed) and adjust the bind address / reverse proxy labels in `deploy/truenas/compose.yaml`, then run `docker compose -f deploy/truenas/compose.yaml up -d`.

### 2. Agent (OPNsense / FreeBSD)

1. Copy `target/x86_64-unknown-freebsd/release/opnsense-agent` to `/usr/local/bin/opnsense-agent` (`chmod 0755`).
2. Copy `deploy/opnsense/opnsense-os-agent.env.example` to `/usr/local/etc/opnsense-os-agent.env` (`chmod 0600`) and set `AGENT_SERVER_URL`, `AGENT_TOKEN`, and `INTERFACE_MAP` for your router.
3. Install `deploy/opnsense/opnsense_os_agent.rc` to `/usr/local/etc/rc.d/opnsense_os_agent` (`chmod 0755`) and `deploy/opnsense/96-opnsense-os-agent` to `/usr/local/etc/rc.syshook.d/start/96-opnsense-os-agent` (`chmod 0755`).
4. Start the service:
   ```sh
   /usr/local/etc/rc.d/opnsense_os_agent onestart
   ```

## License & Attribution

Licensed under the [MIT License](LICENSE).

UI design tokens, layout primitives, 3D N150 router chassis illustration, vector hardware glyphs, and chart components are ported/adapted from [HomeLab OS (`imetn/homelab-os`)](https://github.com/imetn/homelab-os) under the MIT License; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full details.
