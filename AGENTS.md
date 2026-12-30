# Agent & Contributor Guidelines (`bachlv/OPNOS`)

> **WARNING: `bachlv/OPNOS` is a PUBLIC GitHub repository.**
> Never commit or push secrets, credentials, personal infrastructure details, or real LAN data to any branch or commit in this repository.

## Strict Public-Safety Rules

Before staging, committing, or pushing any change, ensure NONE of the following ever appear in tracked files or commit messages:

1. **Secrets & Sensitive Files**
   - No real `AGENT_TOKEN`, API keys, Bearer tokens, passwords, SSH private keys (`id_rsa*`, `id_ed25519*`), certificates/keys (`*.pem`, `*.key`), `.env` files (only `*.env.example` templates with placeholder values), or SQLite databases (`*.db`, `*.db-wal`, `*.db-shm`).
2. **Real Public & Tailscale Addresses**
   - No real ISP public IPv4 addresses or real global unicast IPv6 prefixes.
   - No Tailscale / CGNAT addresses (`100.64.0.0/10`) or private Tailnet hostnames (`*.ts.net`).
3. **Personal Domains, Hostnames & Device MACs**
   - No personal domain names, internal home domains tied to real people/addresses, personal device hostnames, or real hardware MAC addresses copied from a live network.

## Required Placeholders for Docs, Tests & `--mock` Mode

Always use standardized documentation/example values:

- **Public IPv4 (RFC 5737)**: `192.0.2.x`, `198.51.100.x`, or `203.0.113.x` (well-known DNS probe targets like `1.1.1.1`, `8.8.8.8`, and `9.9.9.9` are also fine).
- **Private LAN IPv4 (RFC 1918)**: `192.168.x.x`, `10.x.x.x`, or `172.16.x.x` with generic device names (`macbook-pro`, `nas-01`, `pve-node1`, `smart-plug`).
- **Global IPv6 (RFC 3849)**: `2001:db8::/32` (and link-local `fe80::/10` derived from documentation MACs).
- **MAC Addresses (RFC 7042 / locally administered)**: `00:00:5e:00:53:xx` or `02:00:00:00:00:xx`.
- **Domains & Tokens**: `example.com` / `opnsense-os.example.com` and explicit placeholders such as `replace-with-strong-random-token`, `dev-token`, or `test-token`.

## Automated Public-Safety Checks

This repository includes `scripts/check-public-safe.sh` to enforce these rules automatically:

```sh
# Check staged changes (used by local .git/hooks/pre-commit)
./scripts/check-public-safe.sh --staged

# Check a commit range
./scripts/check-public-safe.sh --range origin/main..HEAD

# Audit all currently tracked files
./scripts/check-public-safe.sh --tracked
```

For machine-local personal redaction rules that must never be tracked in Git, place one case-insensitive regex per line in `.git/private-patterns.txt` (`chmod 600`); `scripts/check-public-safe.sh` automatically loads it if present.
