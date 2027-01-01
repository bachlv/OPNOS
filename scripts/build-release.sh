#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

export PATH="${HOME}/.cargo/bin:/opt/homebrew/bin:${PATH}"

echo "==> Building React UI (web/dist)..."
(cd web && pnpm install --frozen-lockfile && pnpm build)

echo "==> Cross-compiling opnos-server for x86_64-unknown-linux-musl..."
cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnos-server

echo "==> Cross-compiling opnos-agent for x86_64-unknown-freebsd..."
cargo zigbuild --release --target x86_64-unknown-freebsd -p opnos-agent

echo "==> Release artifacts:"
file target/x86_64-unknown-linux-musl/release/opnos-server \
     target/x86_64-unknown-freebsd/release/opnos-agent
ls -lh target/x86_64-unknown-linux-musl/release/opnos-server \
       target/x86_64-unknown-freebsd/release/opnos-agent
