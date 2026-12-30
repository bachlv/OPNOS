#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

export PATH="${HOME}/.cargo/bin:/opt/homebrew/bin:${PATH}"

echo "==> Building React UI (web/dist)..."
(cd web && pnpm install --frozen-lockfile && pnpm build)

echo "==> Cross-compiling opnsense-server for x86_64-unknown-linux-musl..."
cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnsense-server

echo "==> Cross-compiling opnsense-agent for x86_64-unknown-freebsd..."
cargo zigbuild --release --target x86_64-unknown-freebsd -p opnsense-agent

echo "==> Release artifacts:"
file target/x86_64-unknown-linux-musl/release/opnsense-server \
     target/x86_64-unknown-freebsd/release/opnsense-agent
ls -lh target/x86_64-unknown-linux-musl/release/opnsense-server \
       target/x86_64-unknown-freebsd/release/opnsense-agent
