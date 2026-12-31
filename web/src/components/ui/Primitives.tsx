import {
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Check, Copy, Globe, Shield } from "lucide-react";

export interface SegOption<T extends string> {
  id: T;
  label: string;
  count?: number;
}

/**
 * Canonical UniFi Segmented Control (.u5-capsule-seg)
 * Ported from imetn/homelab-os SegControl.tsx (MIT)
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = "",
}: {
  options: ReadonlyArray<SegOption<T>>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let target = idx;
    if (e.key === "ArrowRight") target = (idx + 1) % options.length;
    else if (e.key === "ArrowLeft") target = (idx - 1 + options.length) % options.length;
    else if (e.key === "Home") target = 0;
    else if (e.key === "End") target = options.length - 1;
    else return;

    e.preventDefault();
    onChange(options[target].id);
    refs.current[target]?.focus();
  };

  return (
    <div role="tablist" aria-label={ariaLabel} className={`u5-capsule-seg ${className}`}>
      {options.map((opt, idx) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              refs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={active ? "on" : ""}
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span className="u5-mono ml-1.5 text-[11px] opacity-65">{opt.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Crisp semantic status dot with optional subtle pulse halo */
export function StatusDot({
  tone,
  pulse = false,
  size = "sm",
}: {
  tone: "ok" | "warn" | "bad" | "offline" | "blue";
  pulse?: boolean;
  size?: "xs" | "sm" | "md";
}) {
  const colorVar =
    tone === "ok"
      ? "var(--u5-ok)"
      : tone === "warn"
        ? "var(--u5-warn)"
        : tone === "bad"
          ? "var(--u5-bad)"
          : tone === "blue"
            ? "var(--u5-blue)"
            : "var(--u5-offline)";

  const dim = size === "xs" ? "h-1.5 w-1.5" : size === "md" ? "h-2.5 w-2.5" : "h-2 w-2";

  return (
    <span className={`relative inline-flex shrink-0 items-center justify-center ${dim}`}>
      {pulse && (
        <span
          aria-hidden="true"
          className="status-pulse-ring absolute inset-0 rounded-full"
          style={{ backgroundColor: colorVar }}
        />
      )}
      <span
        className={`relative inline-block rounded-full ${dim}`}
        style={{ backgroundColor: colorVar }}
      />
    </span>
  );
}

/**
 * Ubiquiti/HomeLab-inspired Pixel-Dissolve Brand Mark (adapted from HomeLabBrandH, MIT).
 */
export function BrandMark({ size = 23 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="text-[var(--u5-ink-2)]"
      aria-label="OPNsense OS"
    >
      <path
        d="M5.2 4.6C5.2 3.94 5.74 3.4 6.4 3.4H13.4V7.1H9.1V16.9H14.3V9.8H18.2V19.4C18.2 20.06 17.66 20.6 17.0 20.6H6.4C5.74 20.6 5.2 20.06 5.2 19.4V4.6Z"
        fill="currentColor"
      />
      <rect x="14.4" y="7.1" width="2.1" height="2.1" rx="0.45" fill="currentColor" fillOpacity="0.82" />
      <rect x="17.0" y="6.8" width="1.8" height="1.8" rx="0.4" fill="currentColor" fillOpacity="0.68" />
      <rect x="15.1" y="4.5" width="1.7" height="1.7" rx="0.4" fill="currentColor" fillOpacity="0.54" />
      <rect x="17.7" y="4.5" width="1.45" height="1.45" rx="0.35" fill="currentColor" fillOpacity="0.4" />
      <rect x="19.6" y="6.0" width="1.25" height="1.25" rx="0.3" fill="currentColor" fillOpacity="0.28" />
      <rect x="17.1" y="2.6" width="1.2" height="1.2" rx="0.3" fill="currentColor" fillOpacity="0.2" />
    </svg>
  );
}

/** Half-Moon Theme Toggle Icon — Exact HomeLab OS UniFiShell icon (MIT). */
export function HalfMoonIcon({ size = 15.5 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10 2.5A7.5 7.5 0 0 1 10 17.5Z" fill="currentColor" />
    </svg>
  );
}

/**
 * Gateway / WAN Probe Vendor Brand Icon (Cloudflare, Google, ProtonSG/VN, WAN).
 * Official Cloudflare & Google SVGs ported from HomeLab OS ProbeVendorLogo (MIT).
 */
export function GatewayVendorIcon({
  name,
  source,
  size = 16,
}: {
  name: string;
  source?: "dpinger" | "tcp_probe";
  size?: number;
}) {
  const lower = name.toLowerCase();
  if (lower.includes("cloudflare") || lower.includes("1.1.1.1")) {
    return (
      <svg viewBox="0 0 24 24" width={size + 1} height={size + 1} fill="#F38020" aria-hidden="true">
        <path d="M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727" />
      </svg>
    );
  }
  if (lower.includes("google") || lower.includes("8.8.8.8")) {
    return (
      <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <path
          d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
          fill="#4285F4"
        />
        <path
          d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
          fill="#34A853"
        />
        <path
          d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
          fill="#FBBC05"
        />
        <path
          d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
          fill="#EA4335"
        />
      </svg>
    );
  }
  if (lower.includes("proton") || lower.includes("wg") || lower.includes("vpn")) {
    const isV6 = lower.includes("v6") || lower.includes("6");
    const isVn = lower.includes("vn");
    return (
      <svg viewBox="0 0 24 24" width={size} height={size} fill="none" aria-hidden="true">
        <path
          d="M12 2.5L4.5 5.8V11.6C4.5 16.5 7.7 20.8 12 22C16.3 20.8 19.5 16.5 19.5 11.6V5.8L12 2.5Z"
          fill={isVn ? "#22c55e" : isV6 ? "#38bdf8" : "#6d4aff"}
          fillOpacity="0.2"
          stroke={isVn ? "#22c55e" : isV6 ? "#38bdf8" : "#8b5cf6"}
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <text
          x="12"
          y="14.5"
          textAnchor="middle"
          fontSize="7.2"
          fontWeight="700"
          fill={isVn ? "#22c55e" : isV6 ? "#38bdf8" : "#a78bfa"}
          fontFamily="system-ui, sans-serif"
        >
          {isVn ? "VN" : isV6 ? "v6" : "SG"}
        </text>
      </svg>
    );
  }
  if (lower.includes("wan") || lower.includes("pppoe") || lower.includes("gpon")) {
    return <Globe size={size} strokeWidth={1.8} className="shrink-0 text-[var(--u5-ink-2)]" />;
  }
  if (source === "tcp_probe") {
    return <Globe size={size} strokeWidth={1.8} className="shrink-0 text-[var(--u5-blue)]" />;
  }
  return <Shield size={size} strokeWidth={1.8} className="shrink-0 text-[var(--u5-ok)]" />;
}

/** Semantic VLAN / Interface Pill */
export function VlanPill({ label }: { label: string }) {
  const upper = label.toUpperCase();
  let style: CSSProperties = {
    backgroundColor: "var(--u5-subtle)",
    color: "var(--u5-ink-2)",
  };
  if (upper === "WAN" || upper === "GPON") {
    style = { backgroundColor: "var(--u5-blue-soft)", color: "var(--u5-blue)" };
  } else if (upper === "LAN") {
    style = { backgroundColor: "var(--u5-ok-soft)", color: "var(--u5-ok)" };
  } else if (upper === "NAS") {
    style = { backgroundColor: "var(--u5-cyan-soft)", color: "var(--u5-cyan)" };
  } else if (upper === "PRXMX" || upper.includes("PROX")) {
    style = { backgroundColor: "var(--u5-warn-soft)", color: "var(--u5-warn)" };
  } else if (upper === "IOT") {
    style = { backgroundColor: "var(--u5-purple-soft)", color: "var(--u5-purple)" };
  } else if (upper.includes("PROTON") || upper === "TLSCL") {
    style = { backgroundColor: "var(--u5-blue-soft)", color: "var(--u5-blue)" };
  }

  return (
    <span className="u5-badge u5-mono" style={style}>
      {label}
    </span>
  );
}

/** 1-Click Copy Button */
export function CopyButton({
  value,
  label = "Copy",
}: {
  value: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: MouseEvent) => {
    e.stopPropagation();
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={label}
      title={copied ? "Copied" : label}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--u5-ink-3)] transition hover:bg-[var(--u5-hover)] hover:text-[var(--u5-blue)]"
    >
      {copied ? <Check size={13} className="text-[var(--u5-ok)]" /> : <Copy size={13} />}
    </button>
  );
}
