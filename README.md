# opnsense-os

Low-overhead Rust telemetry agent for OPNsense (FreeBSD 15.1 amd64), Rust collector/API server with embedded SQLite for TrueNAS (Linux x86_64 musl), and a live React/TypeScript dashboard UI.

## Workspace Layout

- `shared/` (`opnsense-shared`): Wire protocol (`AgentEnvelope`), REST DTOs, and live browser WebSocket frames (`LiveFrame`).
- `agent/` (`opnsense-agent`): Pure-Rust OPNsense telemetry agent (`libc` `sysctl`/`getifaddrs` zero-fork 1s hot path on FreeBSD, `dpinger` Unix socket reader, non-blocking WAN TCP probes, `dnsmasq.leases` + `arp -an` + `ndp -an` device merger, `--mock` mode for local dev).
- `server/` (`opnsense-server`): Axum + embedded SQLite (WAL mode) server with `/ws/agent` (Bearer token auth), `/ws/live` browser push, 3600-sample 1s ring buffer, 10s SQLite rollups with 7-day retention, REST endpoints, and static SPA serving.
- `web/`: Vite + React + TypeScript + Tailwind CSS + Recharts live dashboard (dark mode default + light mode toggle).
- `deploy/`: Ready-to-deploy OPNsense `rc.d` service & syshook (`deploy/opnsense/`) and TrueNAS Dockerfile + Compose (`deploy/truenas/`).

## Prerequisites (macOS Cross-Build)

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
rustup target add x86_64-unknown-linux-musl x86_64-unknown-freebsd
brew install zig
cargo install cargo-zigbuild
```

## Local Development (`--mock`)

```sh
# Terminal 1: Rust server
make dev-server

# Terminal 2: Mock agent streaming live synthetic telemetry
make dev-agent

# Terminal 3: Vite dev server (proxies /api and /ws to 127.0.0.1:8090)
cd web && npm install && npm run dev
```

## Verification & Release Cross-Compilation

```sh
# Run all Rust unit + E2E integration tests
cargo test --workspace

# Build UI + cross-compile both Linux musl and FreeBSD release binaries
./scripts/build-release.sh
```

Individual target build commands:

```sh
cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnsense-server
cargo zigbuild --release --target x86_64-unknown-freebsd -p opnsense-agent
```
