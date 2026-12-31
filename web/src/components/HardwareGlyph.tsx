import type { DeviceInfo } from "@/lib/types";

/**
 * Vector Hardware Product Glyphs — Ported from imetn/homelab-os (MIT).
 * Covers Apple devices, NAS/Servers, Routers/Switches, Consoles, Smart Home/IoT, and Generic clients.
 */

export type DeviceGlyphKind =
  | "macbook"
  | "mac-mini"
  | "ipad"
  | "watch"
  | "iphone"
  | "apple-tv"
  | "homepod"
  | "phone"
  | "laptop"
  | "pc-tower"
  | "tv"
  | "console"
  | "drive"
  | "server"
  | "switch"
  | "router"
  | "camera"
  | "speaker"
  | "vacuum"
  | "ac"
  | "light"
  | "smart-plug"
  | "smart-hub"
  | "iot";

const SCALE_MAP = {
  xs: "scale-[0.62]",
  sm: "scale-[0.78]",
  md: "scale-100",
  lg: "scale-[1.25]",
} as const;

export function inferDeviceKind(device: Pick<DeviceInfo, "hostname" | "vendor" | "iface_label">): DeviceGlyphKind {
  const hay = `${device.hostname ?? ""} ${device.vendor ?? ""} ${device.iface_label ?? ""}`.toLowerCase();

  // Apple ecosystem
  if (hay.includes("macbook") || hay.includes("mbp") || hay.includes("mba")) return "macbook";
  if (hay.includes("mac-mini") || hay.includes("macmini") || hay.includes("mac-studio") || hay.includes("studio-mac") || hay.includes("imac")) return "mac-mini";
  if (hay.includes("ipad")) return "ipad";
  if (hay.includes("watch")) return "watch";
  if (hay.includes("iphone")) return "iphone";
  if (hay.includes("apple-tv") || hay.includes("appletv") || hay.includes("atv")) return "apple-tv";
  if (hay.includes("homepod")) return "homepod";

  // NAS & Servers
  if (hay.includes("truenas") || hay.includes("synology") || hay.includes("qnap") || hay.includes("nas") || device.iface_label.toUpperCase() === "NAS") return "drive";
  if (
    hay.includes("proxmox") ||
    hay.includes("pve") ||
    hay.includes("k3s") ||
    hay.includes("server") ||
    hay.includes("ubuntu") ||
    hay.includes("debian") ||
    hay.includes("docker") ||
    device.iface_label.toUpperCase() === "PRXMX"
  ) {
    return "server";
  }

  // Network gear
  if (hay.includes("switch") || hay.includes("mikrotik") || hay.includes("unifi-sw")) return "switch";
  if (hay.includes("router") || hay.includes("ap-") || hay.includes("-ap") || hay.includes("ont") || hay.includes("gpon") || hay.includes("ubiquiti") || hay.includes("opnsense")) return "router";

  // Smart Home / IoT
  if (hay.includes("roborock") || hay.includes("vacuum") || hay.includes("dreame")) return "vacuum";
  if (hay.includes("-ac") || hay.includes("aircon") || hay.includes("midea") || hay.includes("daikin")) return "ac";
  if (hay.includes("cam") || hay.includes("hikvision") || hay.includes("reolink") || hay.includes("ring")) return "camera";
  if (hay.includes("hue") || hay.includes("signify") || hay.includes("yeelight") || hay.includes("bulb") || hay.includes("light") || hay.includes("lamp")) return "light";
  if (hay.includes("plug") || hay.includes("socket") || hay.includes("shelly") || hay.includes("sonoff")) return "smart-plug";
  if (hay.includes("speaker") || hay.includes("sonos") || hay.includes("echo") || hay.includes("nest-mini")) return "speaker";
  if (hay.includes("hub") || hay.includes("bridge") || hay.includes("aqara") || hay.includes("tuya") || hay.includes("zigbee")) return "smart-hub";
  if (hay.includes("esp32") || hay.includes("espressif") || hay.includes("sensor") || device.iface_label.toUpperCase() === "IOT") return "iot";

  // Media / Gaming / PC / Phones
  if (hay.includes("ps5") || hay.includes("playstation") || hay.includes("xbox") || hay.includes("nintendo") || hay.includes("switch-oled") || hay.includes("steamdeck")) return "console";
  if (hay.includes("tv") || hay.includes("lgwebos") || hay.includes("bravia") || hay.includes("roku") || hay.includes("chromecast")) return "tv";
  if (hay.includes("pixel") || hay.includes("galaxy") || hay.includes("samsung") || hay.includes("xiaomi") || hay.includes("oneplus") || hay.includes("phone") || hay.includes("android")) return "phone";
  if (hay.includes("desktop") || hay.includes("workstation") || hay.includes("pc") || hay.includes("gaming")) return "pc-tower";
  if (hay.includes("apple")) return "macbook";
  if (hay.includes("laptop") || hay.includes("thinkpad") || hay.includes("dell") || hay.includes("lenovo") || hay.includes("intel")) return "laptop";

  return "iot";
}

export function HardwareGlyph({
  kind,
  size = "sm",
  dim = false,
}: {
  kind: DeviceGlyphKind;
  size?: "xs" | "sm" | "md" | "lg";
  dim?: boolean;
}) {
  const wrapClass =
    size === "xs"
      ? "flex h-7 w-7 items-center justify-center"
      : size === "sm"
        ? "flex h-9 w-9 items-center justify-center"
        : size === "lg"
          ? "flex h-12 w-12 items-center justify-center"
          : "flex h-10 w-10 items-center justify-center";

  const inner = (() => {
    switch (kind) {
      case "macbook":
        return (
          <svg viewBox="0 0 56 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <defs>
              <linearGradient id="hgMbScreen" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#1d4ed8" />
                <stop offset="50%" stopColor="#6366f1" />
                <stop offset="100%" stopColor="#38bdf8" />
              </linearGradient>
            </defs>
            <rect x="10" y="6" width="36" height="24" rx="2.5" fill="#1e293b" stroke="#475569" strokeWidth="0.7" />
            <rect x="12" y="8" width="32" height="20" rx="1.2" fill="url(#hgMbScreen)" />
            <rect x="24.5" y="8" width="7" height="2" rx="0.8" fill="#0f172a" />
            <path d="M5 31.5 H51 L48.5 35 H7.5 Z" fill="#cbd5e1" stroke="#94a3b8" strokeWidth="0.6" />
            <rect x="23" y="31.5" width="10" height="1.2" rx="0.6" fill="#64748b" />
          </svg>
        );

      case "mac-mini":
        return (
          <svg viewBox="0 0 52 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(15,23,42,0.16)]">
            <defs>
              <linearGradient id="hgMiniTop" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#f8fafc" />
                <stop offset="100%" stopColor="#cbd5e1" />
              </linearGradient>
            </defs>
            <rect x="7" y="13" width="38" height="18" rx="5" fill="url(#hgMiniTop)" stroke="#94a3b8" strokeWidth="0.9" />
            <rect x="10" y="25" width="32" height="4" rx="2" fill="#1e293b" opacity="0.85" />
            <circle cx="37" cy="21" r="1.3" fill="#22c55e" />
            <rect x="15" y="20.5" width="5" height="1.4" rx="0.7" fill="#64748b" />
          </svg>
        );

      case "ipad":
        return (
          <svg viewBox="0 0 52 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <defs>
              <linearGradient id="hgIpadScr" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#0ea5e9" />
                <stop offset="55%" stopColor="#6366f1" />
                <stop offset="100%" stopColor="#a855f7" />
              </linearGradient>
            </defs>
            <rect x="7" y="7" width="38" height="30" rx="4" fill="#1e293b" stroke="#64748b" strokeWidth="0.9" />
            <rect x="9.5" y="9.5" width="33" height="25" rx="2.2" fill="url(#hgIpadScr)" />
            <circle cx="26" cy="8.3" r="0.7" fill="#94a3b8" />
          </svg>
        );

      case "watch":
        return (
          <svg viewBox="0 0 44 48" className="h-10 w-9 drop-shadow-[0_2px_4px_rgba(15,23,42,0.18)]">
            <rect x="16" y="4" width="12" height="9" rx="2" fill="#475569" />
            <rect x="16" y="35" width="12" height="9" rx="2" fill="#475569" />
            <rect x="11" y="11" width="22" height="26" rx="6" fill="#0f172a" stroke="#64748b" strokeWidth="1" />
            <rect x="13.5" y="13.5" width="17" height="21" rx="4" fill="#1e293b" />
            <circle cx="22" cy="24" r="5.5" fill="none" stroke="#22c55e" strokeWidth="1.6" strokeDasharray="24 12" />
            <circle cx="22" cy="24" r="3" fill="none" stroke="#38bdf8" strokeWidth="1.4" />
          </svg>
        );

      case "iphone":
        return (
          <svg viewBox="0 0 36 48" className="h-10 w-8 drop-shadow-[0_3px_5px_rgba(15,23,42,0.2)]">
            <defs>
              <linearGradient id="hgIphoneScr" x1="0" y1="0" x2="0.6" y2="1">
                <stop offset="0%" stopColor="#0f172a" />
                <stop offset="48%" stopColor="#1e3a8a" />
                <stop offset="100%" stopColor="#38bdf8" />
              </linearGradient>
            </defs>
            <rect x="6.5" y="4.5" width="23" height="39" rx="5" fill="#1e293b" stroke="#94a3b8" strokeWidth="1" />
            <rect x="8.5" y="6.8" width="19" height="34.4" rx="3.4" fill="url(#hgIphoneScr)" />
            <rect x="14" y="8.4" width="8" height="2.2" rx="1.1" fill="#020617" />
            <rect x="14.5" y="38.5" width="7" height="1" rx="0.5" fill="#ffffff" opacity="0.55" />
          </svg>
        );

      case "apple-tv":
        return (
          <svg viewBox="0 0 54 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <rect x="6" y="12" width="28" height="22" rx="5.5" fill="#111827" stroke="#334155" strokeWidth="1" />
            <rect x="8.5" y="14.5" width="23" height="17" rx="3.5" fill="#1e293b" opacity="0.65" />
            <circle cx="20" cy="23" r="3" fill="#38bdf8" opacity="0.3" />
            <circle cx="29" cy="30" r="1" fill="#f8fafc" opacity="0.8" />
            <rect x="38" y="8" width="9" height="28" rx="3.5" fill="#e2e8f0" stroke="#94a3b8" strokeWidth="0.9" />
            <circle cx="42.5" cy="14.5" r="2.6" fill="#334155" />
            <circle cx="40.8" cy="21" r="1" fill="#64748b" />
            <circle cx="44.2" cy="21" r="1" fill="#64748b" />
            <rect x="43.4" y="24" width="1.6" height="5" rx="0.8" fill="#64748b" />
          </svg>
        );

      case "homepod":
        return (
          <svg viewBox="0 0 44 48" className="h-10 w-9 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <rect x="10" y="9" width="24" height="31" rx="10" fill="#1e293b" stroke="#475569" strokeWidth="1" />
            <ellipse cx="22" cy="12" rx="8" ry="2.5" fill="#0f172a" />
            <ellipse cx="22" cy="12" rx="4.5" ry="1.3" fill="none" stroke="#ec4899" strokeWidth="1.2" opacity="0.85" />
            <line x1="12" y1="19" x2="32" y2="19" stroke="#334155" strokeWidth="0.8" />
            <line x1="12" y1="25" x2="32" y2="25" stroke="#334155" strokeWidth="0.8" />
            <line x1="12" y1="31" x2="32" y2="31" stroke="#334155" strokeWidth="0.8" />
          </svg>
        );

      case "phone":
        return (
          <svg viewBox="0 0 36 48" className="h-10 w-8 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <defs>
              <linearGradient id="hgAndroidScr" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#0f172a" />
                <stop offset="55%" stopColor="#1d4ed8" />
                <stop offset="100%" stopColor="#60a5fa" />
              </linearGradient>
            </defs>
            <rect x="6.5" y="4.5" width="23" height="39" rx="3.4" fill="#0f172a" stroke="#64748b" strokeWidth="1" />
            <rect x="8.4" y="6.5" width="19.2" height="35" rx="2" fill="url(#hgAndroidScr)" />
            <circle cx="18" cy="8.8" r="1.1" fill="#020617" />
          </svg>
        );

      case "drive":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <defs>
              <linearGradient id="hgDriveMetal" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#ffffff" />
                <stop offset="55%" stopColor="#e2e8f0" />
                <stop offset="100%" stopColor="#cbd5e1" />
              </linearGradient>
              <linearGradient id="hgDriveNvme" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#263144" />
                <stop offset="100%" stopColor="#0f172a" />
              </linearGradient>
            </defs>
            <rect x="9" y="8" width="30" height="11" rx="2" fill="url(#hgDriveNvme)" stroke="#475569" strokeWidth="0.75" />
            {[9.5, 11.5, 13.5, 15.5].map((y) => (
              <line key={y} x1="9.6" y1={y} x2="12.2" y2={y} stroke="#f59e0b" strokeWidth="1.1" />
            ))}
            <rect x="15.5" y="10.2" width="5.5" height="6.6" rx="0.8" fill="#334155" />
            <rect x="23" y="10.2" width="12.5" height="6.6" rx="0.8" fill="#1e293b" stroke="#475569" strokeWidth="0.5" />
            <rect x="6" y="17.5" width="36" height="22.5" rx="3.4" fill="url(#hgDriveMetal)" stroke="#94a3b8" strokeWidth="0.9" />
            <circle cx="24" cy="25.5" r="4.5" fill="none" stroke="#94a3b8" strokeOpacity="0.45" strokeWidth="1" />
            <circle cx="24" cy="25.5" r="1.4" fill="#94a3b8" opacity="0.6" />
            <rect x="8.5" y="32.2" width="31" height="5.2" rx="1.6" fill="#1e293b" />
            <rect x="11.5" y="34.1" width="11" height="1.5" rx="0.75" fill="#475569" />
            <circle cx="32.5" cy="34.8" r="1.2" fill="#22c55e" />
            <circle cx="36.2" cy="34.8" r="1.2" fill="#38bdf8" />
          </svg>
        );

      case "server":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_6px_rgba(0,111,255,0.2)]">
            <defs>
              <linearGradient id="hgSrvBlade" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#283548" />
                <stop offset="100%" stopColor="#0f172a" />
              </linearGradient>
            </defs>
            <rect x="6" y="9" width="36" height="12" rx="2.6" fill="url(#hgSrvBlade)" stroke="#475569" strokeWidth="0.85" />
            <line x1="10" y1="13.5" x2="22" y2="13.5" stroke="#64748b" strokeWidth="1.2" strokeLinecap="round" />
            <line x1="10" y1="16.8" x2="19" y2="16.8" stroke="#334155" strokeWidth="1.1" strokeLinecap="round" />
            <circle cx="33" cy="15" r="1.4" fill="#22c55e" />
            <circle cx="37.2" cy="15" r="1.4" fill="#38bdf8" />
            <rect x="6" y="25" width="36" height="12" rx="2.6" fill="url(#hgSrvBlade)" stroke="#475569" strokeWidth="0.85" />
            <line x1="10" y1="29.5" x2="22" y2="29.5" stroke="#64748b" strokeWidth="1.2" strokeLinecap="round" />
            <line x1="10" y1="32.8" x2="19" y2="32.8" stroke="#334155" strokeWidth="1.1" strokeLinecap="round" />
            <circle cx="33" cy="31" r="1.4" fill="#22c55e" />
            <circle cx="37.2" cy="31" r="1.4" fill="#f59e0b" />
          </svg>
        );

      case "switch":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_2px_4px_rgba(15,23,42,0.18)]">
            <path d="M9 17h30l5 7H4z" fill="#94a3b8" />
            <rect x="4" y="23" width="40" height="13" rx="2.5" fill="#475569" stroke="#64748b" />
            {[8, 14, 20, 26, 32].map((x) => (
              <rect key={x} x={x} y="27.5" width="4.4" height="4.6" rx="0.8" fill="#101928" />
            ))}
            <circle cx="40" cy="29.8" r="1.4" fill="#10b981" />
          </svg>
        );

      case "router":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_5px_rgba(15,23,42,0.2)]">
            <rect x="13" y="7" width="3" height="15" rx="1.5" fill="#cbd5e1" />
            <rect x="22.5" y="6" width="3" height="16" rx="1.5" fill="#cbd5e1" />
            <rect x="32" y="7" width="3" height="15" rx="1.5" fill="#cbd5e1" />
            <rect x="6" y="21" width="36" height="15" rx="3.5" fill="#e2e8f0" stroke="#94a3b8" strokeWidth="0.9" />
            <rect x="9" y="28" width="12" height="2" rx="1" fill="#64748b" />
            <circle cx="34" cy="29" r="1.6" fill="#22c55e" />
            <circle cx="38" cy="29" r="1.6" fill="#38bdf8" />
          </svg>
        );

      case "laptop":
        return (
          <svg viewBox="0 0 56 44" className="h-10 w-12 drop-shadow-sm">
            <rect x="8" y="5" width="40" height="27" rx="2" fill="#293544" stroke="#64748b" />
            <path d="M11 8h34v21H11z" fill="#1778c3" />
            <path d="M11 27 45 9v20H11Z" fill="#1459af" />
            <path d="M8 32h40l5 4-2 2H5l-2-2Z" fill="#91a2b7" stroke="#475569" />
            <path d="M22 35h12" stroke="#dce6ef" strokeWidth="2" />
          </svg>
        );

      case "pc-tower":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <rect x="12" y="6" width="24" height="35" rx="3" fill="#1e293b" stroke="#475569" strokeWidth="1" />
            <rect x="15" y="10" width="18" height="18" rx="1.5" fill="#0f172a" />
            <circle cx="24" cy="19" r="5" fill="none" stroke="#38bdf8" strokeWidth="1.4" opacity="0.85" />
            <rect x="16" y="32" width="16" height="2" rx="1" fill="#3b82f6" />
            <circle cx="31" cy="37" r="1.3" fill="#22c55e" />
          </svg>
        );

      case "tv":
        return (
          <svg viewBox="0 0 56 44" className="h-10 w-12 drop-shadow-sm">
            <path d="m12 33-5 6m37-6 5 6" stroke="#475569" strokeWidth="2.4" strokeLinecap="round" />
            <rect x="3" y="5" width="50" height="30" rx="2" fill="#16212f" stroke="#475569" />
            <path d="M5 7h46v25H5z" fill="#4c86cb" />
            <path d="M5 25 18 15 32 26 45 12 51 17V32H5Z" fill="#aacff2" />
            <path d="M5 30 25 21 36 27 51 22V32H5Z" fill="#225085" />
          </svg>
        );

      case "console":
        return (
          <svg viewBox="0 0 52 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(15,23,42,0.18)]">
            <rect x="9" y="11" width="34" height="22" rx="7" fill="#1e293b" stroke="#475569" strokeWidth="1" />
            <path d="M16 22 H22 M19 19 V25" stroke="#e2e8f0" strokeWidth="2" strokeLinecap="round" />
            <circle cx="32" cy="19.5" r="1.5" fill="#38bdf8" />
            <circle cx="35.5" cy="22" r="1.5" fill="#f43f5e" />
            <circle cx="32" cy="24.5" r="1.5" fill="#22c55e" />
            <circle cx="28.5" cy="22" r="1.5" fill="#f59e0b" />
          </svg>
        );

      case "vacuum":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_5px_rgba(15,23,42,0.16)]">
            <circle cx="24" cy="24" r="17" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.3" />
            <path d="M10 15 A16 16 0 0 1 38 15" fill="none" stroke="#94a3b8" strokeWidth="1.4" />
            <circle cx="24" cy="21" r="5.5" fill="#e2e8f0" stroke="#94a3b8" strokeWidth="1" />
            <circle cx="24" cy="21" r="2.5" fill="#0f172a" />
            <rect x="21" y="31" width="6" height="2" rx="1" fill="#006FFF" />
          </svg>
        );

      case "ac":
        return (
          <svg viewBox="0 0 54 44" className="h-10 w-12 drop-shadow-[0_3px_5px_rgba(14,165,233,0.16)]">
            <rect x="5" y="10" width="44" height="16" rx="4" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.1" />
            <rect x="9" y="21" width="36" height="2.6" rx="1.2" fill="#94a3b8" />
            <circle cx="42" cy="15.5" r="1.4" fill="#0ea5e9" />
            <path d="M15 29 Q13 33 15 36 M27 29 Q25 33 27 36 M39 29 Q37 33 39 36" fill="none" stroke="#38bdf8" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        );

      case "camera":
        return (
          <svg viewBox="0 0 44 48" className="h-10 w-10 drop-shadow-[0_3px_5px_rgba(15,23,42,0.16)]">
            <rect x="11" y="6" width="22" height="31" rx="11" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.1" />
            <rect x="13" y="36" width="18" height="5" rx="2.5" fill="#cbd5e1" />
            <circle cx="22" cy="19" r="6.5" fill="#0f172a" />
            <circle cx="22" cy="19" r="3" fill="#1d4ed8" />
            <circle cx="23.5" cy="17.5" r="1" fill="#7dd3fc" />
            <circle cx="22" cy="30" r="1.3" fill="#22c55e" />
          </svg>
        );

      case "speaker":
        return (
          <svg viewBox="0 0 44 48" className="h-10 w-9 drop-shadow-[0_3px_6px_rgba(15,23,42,0.22)]">
            <rect x="11.5" y="6.5" width="21" height="35" rx="4.8" fill="#161b24" stroke="#475569" strokeWidth="0.9" />
            <rect x="14.5" y="9" width="15" height="2.2" rx="1.1" fill="#38bdf8" />
            {[16, 20.5, 25, 29.5, 34, 38].map((y) => (
              <line key={y} x1="15" y1={y} x2="29" y2={y} stroke="#475569" strokeOpacity="0.7" strokeWidth="1.15" strokeDasharray="1.4 2.2" strokeLinecap="round" />
            ))}
          </svg>
        );

      case "light":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_3px_6px_rgba(245,158,11,0.2)]">
            <circle cx="24" cy="24" r="17" fill="#fef3c7" stroke="#cbd5e1" strokeWidth="1.2" />
            <circle cx="24" cy="24" r="11" fill="none" stroke="#f59e0b" strokeWidth="1.2" opacity="0.5" />
            <circle cx="24" cy="24" r="4.5" fill="#fbbf24" opacity="0.55" />
          </svg>
        );

      case "smart-plug":
        return (
          <svg viewBox="0 0 46 46" className="h-10 w-10 drop-shadow-[0_2px_4px_rgba(15,23,42,0.14)]">
            <rect x="9" y="9" width="28" height="28" rx="7" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.2" />
            <rect x="17" y="16" width="2.4" height="6" rx="1" fill="#334155" />
            <rect x="26.6" y="16" width="2.4" height="6" rx="1" fill="#334155" />
            <path d="M18 27 L20.5 30 M28 27 L25.5 30" stroke="#334155" strokeWidth="2.2" strokeLinecap="round" />
            <circle cx="23" cy="13" r="1.4" fill="#006FFF" />
          </svg>
        );

      case "smart-hub":
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_2px_4px_rgba(15,23,42,0.14)]">
            <rect x="8" y="14" width="32" height="22" rx="7" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.2" />
            <path d="M18 24 A8.5 8.5 0 0 1 30 24" fill="none" stroke="#f97316" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M20.5 26.5 A5 5 0 0 1 27.5 26.5" fill="none" stroke="#fb923c" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="24" cy="29" r="1.6" fill="#f97316" />
          </svg>
        );

      default:
        return (
          <svg viewBox="0 0 48 48" className="h-10 w-10 drop-shadow-[0_2px_4px_rgba(15,23,42,0.14)]">
            <rect x="8" y="10" width="32" height="28" rx="8" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="1.2" />
            <path d="M17.5 23.5 A9 9 0 0 1 30.5 23.5" fill="none" stroke="#006FFF" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
            <path d="M20.5 26.5 A5 5 0 0 1 27.5 26.5" fill="none" stroke="#006FFF" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="24" cy="29.5" r="2" fill="#006FFF" />
          </svg>
        );
    }
  })();

  return (
    <div className={`shrink-0 ${wrapClass} ${dim ? "opacity-55 grayscale" : ""}`} aria-hidden="true">
      <div className={SCALE_MAP[size]}>{inner}</div>
    </div>
  );
}
