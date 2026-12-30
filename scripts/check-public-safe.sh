#!/usr/bin/env bash
set -euo pipefail

# Generic public-repository safety scanner for bachlv/OPNOS.
# Checks staged diffs, commit ranges, pre-push refs, or tracked files for:
#   - Forbidden files (.env, *.db*, *.pem, *.key, SSH keys)
#   - Secret / token / private key literals
#   - Non-private / non-documentation public IPv4 addresses
#   - Tailscale CGNAT IPs (100.64.0.0/10) and *.ts.net hostnames
#   - Non-documentation global unicast IPv6 addresses (2000::/3)
#   - Optional local-only patterns in .git/private-patterns.txt (untracked)
#
# Usage:
#   scripts/check-public-safe.sh --staged
#   scripts/check-public-safe.sh --range <base>..<head>
#   scripts/check-public-safe.sh --push          # reads git pre-push stdin
#   scripts/check-public-safe.sh --tracked       # audits all tracked files

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required to run scripts/check-public-safe.sh" >&2
  exit 1
fi

exec python3 - "$@" <<'PYEOF'
from __future__ import annotations

import ipaddress
import os
import re
import subprocess
import sys

ZERO_SHA = "0" * 40
LOCKFILES = {"Cargo.lock", "web/pnpm-lock.yaml", "pnpm-lock.yaml", "web/package-lock.json", "package-lock.json"}

# Allowed IPv4 networks and well-known public DNS probes
ALLOWED_IPV4_NETS = [
    ipaddress.ip_network("10.0.0.0/8"),         # RFC 1918
    ipaddress.ip_network("172.16.0.0/12"),      # RFC 1918
    ipaddress.ip_network("192.168.0.0/16"),     # RFC 1918
    ipaddress.ip_network("127.0.0.0/8"),        # Loopback
    ipaddress.ip_network("169.254.0.0/16"),     # Link-local
    ipaddress.ip_network("0.0.0.0/32"),         # Unspecified
    ipaddress.ip_network("255.255.255.255/32"), # Broadcast
    ipaddress.ip_network("192.0.2.0/24"),       # RFC 5737 TEST-NET-1
    ipaddress.ip_network("198.51.100.0/24"),    # RFC 5737 TEST-NET-2
    ipaddress.ip_network("203.0.113.0/24"),     # RFC 5737 TEST-NET-3
    ipaddress.ip_network("1.1.1.1/32"),         # Cloudflare DNS
    ipaddress.ip_network("1.0.0.1/32"),         # Cloudflare DNS
    ipaddress.ip_network("8.8.8.8/32"),         # Google DNS
    ipaddress.ip_network("8.8.4.4/32"),         # Google DNS
    ipaddress.ip_network("9.9.9.9/32"),         # Quad9 DNS
]
CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")

GLOBAL_V6_NET = ipaddress.ip_network("2000::/3")
ALLOWED_GLOBAL_V6_NETS = [
    ipaddress.ip_network("2001:db8::/32"),      # RFC 3849 Documentation
    ipaddress.ip_network("2606:4700::/32"),     # Cloudflare DNS
    ipaddress.ip_network("2001:4860::/32"),     # Google DNS
]

PLACEHOLDER_WORDS = (
    "replace-with",
    "test-token",
    "phase1-test-token",
    "dev-token",
    "mock",
    "example",
    "placeholder",
    "changeme",
    "your-token",
    "dummy",
)

SECRET_REGEXES = [
    ("private key block", re.compile(r"-{5}BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-{5}")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b")),
    ("GitHub fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}\b")),
    ("AWS access key ID", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("API secret key (sk-*)", re.compile(r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b")),
    (
        "Cloudflare API token",
        re.compile(
            r"\b(?:CLOUDFLARE_API_TOKEN|CF_API_TOKEN|CF_TOKEN)\s*[:=]\s*['\"]?([A-Za-z0-9_-]{24,})['\"]?"
        ),
    ),
    (
        "hardcoded Bearer token",
        re.compile(r"\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)"),
    ),
    (
        "hardcoded AGENT_TOKEN",
        re.compile(
            r"\bAGENT_TOKEN\s*[:=]\s*['\"]?([A-Fa-f0-9]{32,}|[A-Za-z0-9._~+/-]{32,})['\"]?"
        ),
    ),
]

IPV4_RE = re.compile(r"(?<![0-9A-Za-z._-])(\d{1,3}(?:\.\d{1,3}){3})(?:/(\d{1,2}))?(?![0-9A-Za-z._-])")
TS_NET_RE = re.compile(
    r"(?<![A-Za-z0-9*._-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.ts\.net)\b",
    re.IGNORECASE,
)
MAC_RE = re.compile(r"^[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}$")
TIME_RE = re.compile(r"^\d{1,2}:\d{2}:\d{2}$")
IPV6_CANDIDATE_RE = re.compile(r"(?<![0-9A-Za-z:])([0-9A-Fa-f:]{4,39})(?:/(\d{1,3}))?(?![0-9A-Za-z:])")


def run_git(*args: str, check: bool = True) -> str:
    res = subprocess.run(
        ["git", *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
    )
    if check and res.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout


def load_private_patterns() -> list[tuple[int, re.Pattern[str]]]:
    patterns: list[tuple[int, re.Pattern[str]]] = []
    try:
        git_common = run_git("rev-parse", "--git-common-dir").strip()
    except RuntimeError:
        return patterns
    path = os.path.join(git_common, "private-patterns.txt")
    if not os.path.isfile(path):
        return patterns
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            try:
                patterns.append((lineno, re.compile(line, re.IGNORECASE)))
            except re.error as exc:
                print(
                    f"warning: ignoring invalid regex on line {lineno} of {path}: {exc}",
                    file=sys.stderr,
                )
    return patterns


def is_forbidden_file(path: str) -> str | None:
    base = os.path.basename(path)
    lower = base.lower()
    if lower in (".env.example",) or lower.endswith(".env.example"):
        return None
    if lower == ".env" or lower.startswith(".env.") or lower.endswith(".env"):
        return "forbidden .env file (only *.env.example templates may be committed)"
    if lower.endswith((".db", ".db-wal", ".db-shm")):
        return "forbidden SQLite database file"
    if lower.endswith((".pem", ".key")):
        return "forbidden key/certificate file"
    if lower == "id_ed25519" or lower.startswith("id_ed25519.") or lower == "id_rsa" or lower.startswith("id_rsa."):
        return "forbidden SSH key file"
    return None


def looks_like_placeholder(val: str) -> bool:
    low = val.lower()
    if "${" in val or "{{" in val or "<" in val:
        return True
    return any(word in low for word in PLACEHOLDER_WORDS)


def scan_line(
    location: str,
    filepath: str,
    line: str,
    private_patterns: list[tuple[int, re.Pattern[str]]],
    violations: list[str],
) -> None:
    # 1. Secret patterns
    for label, rx in SECRET_REGEXES:
        for m in rx.finditer(line):
            captured = m.group(1) if m.lastindex else m.group(0)
            if looks_like_placeholder(captured):
                continue
            violations.append(f"[{location}] {label}: {m.group(0)[:64]}")

    # 2. Private local patterns (.git/private-patterns.txt)
    for pat_line, rx in private_patterns:
        if rx.search(line):
            violations.append(
                f"[{location}] matched local private pattern (line {pat_line} of .git/private-patterns.txt)"
            )

    # Skip IP/hostname scans on lockfiles to avoid version-number noise
    if filepath in LOCKFILES:
        return

    # 3. Tailscale *.ts.net hostnames
    for m in TS_NET_RE.finditer(line):
        violations.append(f"[{location}] Tailscale hostname: {m.group(1)}")

    # 4. IPv4 addresses
    for m in IPV4_RE.finditer(line):
        ip_str = m.group(1)
        prefix = m.group(2)
        try:
            addr = ipaddress.IPv4Address(ip_str)
        except ValueError:
            continue
        if addr in CGNAT_NET:
            # Allow exact CIDR documentation notation 100.64.0.0/10
            if prefix is not None and f"{ip_str}/{prefix}" == str(CGNAT_NET):
                continue
            violations.append(f"[{location}] Tailscale/CGNAT IPv4: {ip_str}")
            continue
        if any(addr in net for net in ALLOWED_IPV4_NETS):
            continue
        violations.append(f"[{location}] non-documentation public IPv4: {ip_str}")

    # 5. Global unicast IPv6 addresses (2000::/3)
    for m in IPV6_CANDIDATE_RE.finditer(line):
        cand = m.group(1)
        prefix = m.group(2)
        if cand.count(":") < 2:
            continue
        if MAC_RE.match(cand) or TIME_RE.match(cand):
            continue
        try:
            addr = ipaddress.IPv6Address(cand)
        except ValueError:
            continue
        if addr in GLOBAL_V6_NET:
            # Allow exact CIDR documentation notation 2000::/3
            if prefix is not None and f"{cand.lower()}/{prefix}" == str(GLOBAL_V6_NET):
                continue
            if any(addr in net for net in ALLOWED_GLOBAL_V6_NETS):
                continue
            violations.append(f"[{location}] non-documentation global IPv6: {cand}")


def scan_diff(
    diff_text: str,
    context_label: str,
    private_patterns: list[tuple[int, re.Pattern[str]]],
    violations: list[str],
) -> None:
    current_file = ""
    current_line = 0
    for raw in diff_text.splitlines():
        if raw.startswith("+++ b/"):
            current_file = raw[6:]
            continue
        if raw.startswith("+++ /dev/null"):
            current_file = ""
            continue
        if raw.startswith("@@ "):
            m = re.search(r"\+(\d+)", raw)
            current_line = int(m.group(1)) if m else 0
            continue
        if raw.startswith("+") and not raw.startswith("+++"):
            content = raw[1:]
            loc = f"{context_label}:{current_file}:{current_line}" if context_label else f"{current_file}:{current_line}"
            scan_line(loc, current_file, content, private_patterns, violations)
            current_line += 1


def scan_staged(private_patterns: list[tuple[int, re.Pattern[str]]], violations: list[str]) -> None:
    files = [
        f
        for f in run_git("diff", "--cached", "--name-only", "--diff-filter=ACMR").splitlines()
        if f.strip()
    ]
    for f in files:
        reason = is_forbidden_file(f)
        if reason:
            violations.append(f"[staged:{f}] {reason}")
        for pat_line, rx in private_patterns:
            if rx.search(f):
                violations.append(
                    f"[staged:{f}] filename matched local private pattern (line {pat_line})"
                )
    diff_text = run_git("diff", "--cached", "--unified=0", "--no-color", "--diff-filter=ACMR")
    scan_diff(diff_text, "staged", private_patterns, violations)


def scan_commits(
    commits: list[str],
    private_patterns: list[tuple[int, re.Pattern[str]]],
    violations: list[str],
) -> None:
    for sha in commits:
        short = sha[:8]
        files = [
            f
            for f in run_git(
                "diff-tree", "--no-commit-id", "--name-only", "-r", "--diff-filter=ACMR", sha
            ).splitlines()
            if f.strip()
        ]
        for f in files:
            reason = is_forbidden_file(f)
            if reason:
                violations.append(f"[{short}:{f}] {reason}")
            for pat_line, rx in private_patterns:
                if rx.search(f):
                    violations.append(
                        f"[{short}:{f}] filename matched local private pattern (line {pat_line})"
                    )
        # Check commit message subject + body (not Author/Commit headers)
        msg = run_git("log", "-n", "1", "--format=%B", sha)
        for idx, line in enumerate(msg.splitlines(), 1):
            scan_line(f"{short}:commit-msg:{idx}", "", line, private_patterns, violations)
        # Check added lines in this commit
        diff_text = run_git("show", "--format=", "--unified=0", "--no-color", "--diff-filter=ACMR", sha)
        scan_diff(diff_text, short, private_patterns, violations)


def scan_range(
    rev_range: str,
    private_patterns: list[tuple[int, re.Pattern[str]]],
    violations: list[str],
) -> None:
    commits = [c for c in run_git("rev-list", rev_range).splitlines() if c.strip()]
    scan_commits(commits, private_patterns, violations)


def scan_push(private_patterns: list[tuple[int, re.Pattern[str]]], violations: list[str]) -> None:
    stdin_lines: list[str] = []
    if not sys.stdin.isatty():
        stdin_lines = [ln.strip() for ln in sys.stdin.read().splitlines() if ln.strip()]

    commits: list[str] = []
    seen: set[str] = set()

    if stdin_lines:
        for line in stdin_lines:
            parts = line.split()
            if len(parts) < 4:
                continue
            _local_ref, local_sha, _remote_ref, remote_sha = parts[:4]
            if local_sha == ZERO_SHA:
                continue  # branch deletion
            if remote_sha == ZERO_SHA:
                revs = run_git("rev-list", local_sha, "--not", "--remotes").splitlines()
            else:
                revs = run_git("rev-list", f"{remote_sha}..{local_sha}").splitlines()
            for c in revs:
                if c and c not in seen:
                    seen.add(c)
                    commits.append(c)
    else:
        # Manual invocation without hook stdin: check @{upstream}..HEAD or HEAD
        up = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if up.returncode == 0 and up.stdout.strip():
            revs = run_git("rev-list", f"{up.stdout.strip()}..HEAD").splitlines()
        else:
            revs = run_git("rev-list", "HEAD").splitlines()
        commits = [c for c in revs if c]

    scan_commits(commits, private_patterns, violations)


def scan_tracked(private_patterns: list[tuple[int, re.Pattern[str]]], violations: list[str]) -> None:
    files = [f for f in run_git("ls-files").splitlines() if f.strip()]
    for f in files:
        reason = is_forbidden_file(f)
        if reason:
            violations.append(f"[tracked:{f}] {reason}")
        for pat_line, rx in private_patterns:
            if rx.search(f):
                violations.append(
                    f"[tracked:{f}] filename matched local private pattern (line {pat_line})"
                )
        if not os.path.isfile(f):
            continue
        with open(f, "r", encoding="utf-8", errors="replace") as fh:
            for lineno, line in enumerate(fh, 1):
                scan_line(f"{f}:{lineno}", f, line.rstrip("\n"), private_patterns, violations)


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(
            "Usage: check-public-safe.sh [--staged | --range <base>..<head> | --push | --tracked]",
            file=sys.stderr,
        )
        return 2

    private_patterns = load_private_patterns()
    violations: list[str] = []

    mode = args[0]
    if mode == "--staged":
        scan_staged(private_patterns, violations)
    elif mode == "--range":
        if len(args) < 2:
            print("error: --range requires <base>..<head>", file=sys.stderr)
            return 2
        scan_range(args[1], private_patterns, violations)
    elif mode == "--push":
        scan_push(private_patterns, violations)
    elif mode == "--tracked":
        scan_tracked(private_patterns, violations)
    else:
        print(f"error: unknown argument '{mode}'", file=sys.stderr)
        return 2

    if violations:
        print("PUBLIC-SAFETY CHECK FAILED (bachlv/OPNOS is a PUBLIC repo):", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        print(
            "\nFix or scrub the flagged items before committing/pushing. See AGENTS.md for allowed RFC placeholders.",
            file=sys.stderr,
        )
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
PYEOF
