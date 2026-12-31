import type { ConnectionAction } from "@/lib/types";

interface MonogramStyle {
  letter: string;
  bg: string;
  fg: string;
  kind?: "local" | "ip";
}

const KNOWN_SERVICES: ReadonlyArray<{
  re: RegExp;
  letter: string;
  bg: string;
  fg: string;
}> = [
  { re: /(^|\.)(github|githubusercontent|githubassets|ghcr)\./i, letter: "G", bg: "rgba(100,116,139,0.16)", fg: "var(--u5-ink)" },
  { re: /(^|\.)(figma)\./i, letter: "F", bg: "rgba(162,89,255,0.16)", fg: "#a259ff" },
  { re: /(^|\.)(google|googleapis|gstatic|googleusercontent|1e100)\./i, letter: "G", bg: "rgba(66,133,244,0.15)", fg: "#4285f4" },
  { re: /(^|\.)(youtube|googlevideo|ytimg|youtu\.be)/i, letter: "Y", bg: "rgba(239,68,68,0.15)", fg: "#ef4444" },
  { re: /(^|\.)(spotify|scdn)\./i, letter: "S", bg: "rgba(29,185,84,0.15)", fg: "#1db954" },
  { re: /(^|\.)(wikipedia|wikimedia)\./i, letter: "W", bg: "rgba(148,163,184,0.18)", fg: "var(--u5-ink)" },
  { re: /(^|\.)(apple|icloud|mzstatic|aaplimg|cdn-apple)\./i, letter: "A", bg: "rgba(148,163,184,0.18)", fg: "var(--u5-ink)" },
  { re: /(^|\.)(cloudflare|cloudflare-dns|workers\.dev|pages\.dev)/i, letter: "C", bg: "rgba(249,115,22,0.15)", fg: "#f97316" },
  { re: /(^|\.)(anthropic|claude)\./i, letter: "A", bg: "rgba(217,119,87,0.18)", fg: "#d97757" },
  { re: /(^|\.)(openai|chatgpt|oaiusercontent)\./i, letter: "O", bg: "rgba(16,185,129,0.15)", fg: "#10b981" },
  { re: /(^|\.)(docker)\./i, letter: "D", bg: "rgba(14,165,233,0.16)", fg: "#0ea5e9" },
  { re: /(^|\.)(microsoft|azure|live|office|windows|msedge)\./i, letter: "M", bg: "rgba(59,130,246,0.16)", fg: "#3b82f6" },
  { re: /(^|\.)(amazonaws|cloudfront|awsstatic)\./i, letter: "A", bg: "rgba(245,158,11,0.15)", fg: "#f59e0b" },
  { re: /(^|\.)(discord|discordapp)\./i, letter: "D", bg: "rgba(88,101,242,0.16)", fg: "#6366f1" },
  { re: /(^|\.)(tailscale)\./i, letter: "T", bg: "rgba(59,139,255,0.16)", fg: "var(--u5-blue)" },
  { re: /(^|\.)(jsdelivr|unpkg|npmjs)\./i, letter: "J", bg: "rgba(234,88,12,0.15)", fg: "#ea580c" },
];

const FALLBACK_PALETTE: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: "rgba(59,139,255,0.15)", fg: "#3b8bff" },
  { bg: "rgba(34,197,94,0.14)", fg: "#16a34a" },
  { bg: "rgba(139,92,246,0.15)", fg: "#8b5cf6" },
  { bg: "rgba(6,182,212,0.15)", fg: "#0891b2" },
  { bg: "rgba(245,158,11,0.15)", fg: "#d97706" },
  { bg: "rgba(236,72,153,0.14)", fg: "#db2777" },
];

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function isLocalHost(host: string, action?: ConnectionAction): boolean {
  if (action === "local") return true;
  return (
    /\.(home\.example|home\.arpa|home|lan|local|internal)$/i.test(host) ||
    /^192\.168\./.test(host) ||
    /^10\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host)
  );
}

function registrableLabel(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 1) return host;
  if (parts[0] === "www" && parts.length >= 2) return parts[1];
  if (parts.length >= 3 && (parts[parts.length - 1].length === 2 && parts[parts.length - 2].length <= 3)) {
    return parts[parts.length - 3];
  }
  return parts[parts.length - 2];
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function resolveMonogram(rawHost: string, action?: ConnectionAction): MonogramStyle {
  const host = (rawHost || "").trim().toLowerCase();
  if (isLocalHost(host, action)) {
    return {
      letter: "L",
      bg: "var(--u5-ok-soft)",
      fg: "var(--u5-ok)",
      kind: "local",
    };
  }
  if (isIpLiteral(host)) {
    return {
      letter: "•",
      bg: action === "vpn" ? "var(--u5-blue-soft)" : "var(--u5-subtle)",
      fg: action === "vpn" ? "var(--u5-blue)" : "var(--u5-ink-3)",
      kind: "ip",
    };
  }
  for (const svc of KNOWN_SERVICES) {
    if (svc.re.test(host)) {
      return { letter: svc.letter, bg: svc.bg, fg: svc.fg };
    }
  }
  const label = registrableLabel(host);
  const letter = (label[0] || "?").toUpperCase();
  const palette = FALLBACK_PALETTE[hashString(label) % FALLBACK_PALETTE.length];
  return { letter, bg: palette.bg, fg: palette.fg };
}

/**
 * Purely local domain/service monogram icon (zero external network requests).
 */
export function DomainGlyph({
  host,
  action,
  size = 18,
}: {
  host: string;
  action?: ConnectionAction;
  size?: number;
}) {
  const style = resolveMonogram(host, action);

  if (style.kind === "local") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center rounded-full"
        style={{
          width: size,
          height: size,
          backgroundColor: style.bg,
          color: style.fg,
        }}
      >
        <svg width={Math.round(size * 0.62)} height={Math.round(size * 0.62)} viewBox="0 0 16 16" fill="none">
          <path
            d="M2.5 7.4 8 2.8l5.5 4.6v5.4a.7.7 0 0 1-.7.7H3.2a.7.7 0 0 1-.7-.7V7.4Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  if (style.kind === "ip") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center rounded-full"
        style={{
          width: size,
          height: size,
          backgroundColor: style.bg,
        }}
      >
        <span
          className="rounded-full"
          style={{
            width: Math.max(5, Math.round(size * 0.34)),
            height: Math.max(5, Math.round(size * 0.34)),
            backgroundColor: style.fg,
          }}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.56)),
        backgroundColor: style.bg,
        color: style.fg,
      }}
    >
      {style.letter}
    </span>
  );
}
