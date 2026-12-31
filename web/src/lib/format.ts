export function formatBps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 bps";
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(2)} Gbps`;
  if (bps >= 100_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(1)} Kbps`;
  return `${Math.round(bps)} bps`;
}

export function formatBpsParts(bps: number): { value: string; unit: string } {
  if (!Number.isFinite(bps) || bps <= 0) return { value: "0", unit: "bps" };
  if (bps >= 1_000_000_000) return { value: (bps / 1_000_000_000).toFixed(2), unit: "Gbps" };
  if (bps >= 100_000_000) return { value: (bps / 1_000_000).toFixed(1), unit: "Mbps" };
  if (bps >= 1_000_000) return { value: (bps / 1_000_000).toFixed(2), unit: "Mbps" };
  if (bps >= 1_000) return { value: (bps / 1_000).toFixed(1), unit: "Kbps" };
  return { value: String(Math.round(bps)), unit: "bps" };
}

export function formatBpsCompact(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 b";
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(1)}G`;
  if (bps >= 100_000_000) return `${(bps / 1_000_000).toFixed(0)}M`;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)}M`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(0)}K`;
  return `${Math.round(bps)}b`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "—";
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${Math.floor(secs % 60)}s`;
}

export function formatTimeShort(tsMs: number, includeSeconds = true): string {
  const d = new Date(tsMs);
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" } : {}),
  });
}

export function formatLeaseExpiry(expiryUnix?: number): string {
  if (!expiryUnix) return "Static / ARP";
  const diffSecs = expiryUnix - Math.floor(Date.now() / 1000);
  if (diffSecs <= 0) return "Expired";
  const hours = Math.floor(diffSecs / 3600);
  const mins = Math.floor((diffSecs % 3600) / 60);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `in ${days}d ${hours % 24}h`;
  }
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${mins}m`;
}

export function formatLeaseExact(expiryUnix?: number): string {
  if (!expiryUnix) return "Static / ARP entry";
  const d = new Date(expiryUnix * 1000);
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatPps(pps: number): string {
  if (!Number.isFinite(pps) || pps <= 0) return "0 pps";
  if (pps >= 1_000_000) return `${(pps / 1_000_000).toFixed(1)}M pps`;
  if (pps >= 1_000) return `${(pps / 1_000).toFixed(1)}k pps`;
  return `${Math.round(pps)} pps`;
}

export function formatRtt(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return `${ms.toFixed(1)} ms`;
}

export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString();
}

export function formatUptimeCompact(secs: number): string {
  if (!Number.isFinite(secs) || secs <= 0) return "—";
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 GB";
  const gb = bytes / 1_000_000_000;
  if (gb >= 1000) return `${(gb / 1000).toFixed(2)} TB`;
  if (gb >= 100) return `${gb.toFixed(0)} GB`;
  if (gb >= 10) return `${gb.toFixed(1)} GB`;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / 1_000_000;
  if (mb >= 1) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${Math.round(bytes / 1000)} KB`;
}

export function formatMemGbPair(usedBytes: number, totalBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return "—";
  const gib = 1024 * 1024 * 1024;
  const used = usedBytes / gib;
  const total = totalBytes / gib;
  return `${used.toFixed(used >= 10 ? 1 : 2)} / ${total.toFixed(total >= 10 ? 1 : 2)} GB`;
}

/**
 * Strips common local search-domain suffixes for clean display in tables/strips
 * while leaving full FQDNs available in the device inspector drawer.
 */
export function friendlyHostname(hostname?: string | null): string {
  if (!hostname) return "Unknown host";
  const trimmed = hostname.trim();
  if (!trimmed) return "Unknown host";
  const stripped = trimmed.replace(
    /\.(home\.arpa|home|lan|local|internal)$/i,
    "",
  );
  return stripped || trimmed;
}

export function middleEllipsis(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const head = Math.ceil((maxLen - 1) * 0.58);
  const tail = Math.max(2, maxLen - 1 - head);
  return `${text.slice(0, head).trimEnd()}…${text.slice(-tail).trimStart()}`;
}

/**
 * Formats a client bandwidth rate (input in bytes/sec) into compact bits/sec
 * matching HomeLab OS (`0`, `<1K`, `320K`, `12.4M`, `145M`, `1.2G`).
 */
export function formatClientRateCompact(bytesPerSec: number | undefined | null): string {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "0";
  }
  const bitsPerSec = bytesPerSec * 8;
  if (bitsPerSec >= 1_000_000_000) return `${(bitsPerSec / 1_000_000_000).toFixed(1)}G`;
  if (bitsPerSec >= 100_000_000) return `${Math.round(bitsPerSec / 1_000_000)}M`;
  if (bitsPerSec >= 1_000_000) return `${(bitsPerSec / 1_000_000).toFixed(1)}M`;
  if (bitsPerSec >= 1_000) return `${Math.round(bitsPerSec / 1_000)}K`;
  return "<1K";
}

/** Formats a client bandwidth rate (input in bytes/sec) into readable bps/Kbps/Mbps/Gbps. */
export function formatClientRate(bytesPerSec: number | undefined | null): string {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "0 bps";
  }
  return formatBps(bytesPerSec * 8);
}

/**
 * Formats cumulative traffic bytes into clean B / KB / MB / GB / TB
 * matching HomeLab OS client traffic column formatting.
 */
export function formatTrafficBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1000 && idx < units.length - 1) {
    value /= 1000;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(value)} B`;
  if (value >= 100) return `${value.toFixed(0)} ${units[idx]}`;
  if (value >= 10) return `${value.toFixed(1)} ${units[idx]}`;
  return `${value.toFixed(2)} ${units[idx]}`;
}

export function formatRelativeTime(tsMs?: number | null): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "—";
  const diffSecs = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSecs < 10) return "Just now";
  if (diffSecs < 60) return `${diffSecs}s ago`;
  const mins = Math.floor(diffSecs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h ago`;
}

export function formatTimestampExact(tsMs?: number | null): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "—";
  const d = new Date(tsMs);
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
