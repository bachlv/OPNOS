import { TooltipHint } from "@/components/ui/tooltip";
import { paneScrollbar } from "@/lib/scroll-styles";
import { useMemo, useState } from "react";
import { Check, Copy, Globe, Lock, Shield, ShieldAlert } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  formatBps,
  formatBpsCompact,
  formatGb,
  formatMemGbPair,
  formatRtt,
  formatUptimeCompact,
} from "@/lib/format";
import type {
  DeviceInfo,
  GatewayStatus,
  HelloPayload,
  HistoryPoint,
  HistoryRange,
  InterfaceRate,
  SystemSnapshot,
  TransportStatus,
} from "@/lib/types";
import { InterfaceThroughputChart, InterfaceTraceSwatch, type InterfaceSeries } from "./interface-throughput-chart";
import { OverviewClientStrip } from "./overview-client-strip";
import { N150Chassis, type ChassisPortInfo } from "./n150-chassis";
import {
  LineHealthBar,
  MiniSparkline,
  RANGE_WINDOW_MS,
  SYSTEM_RANGE_MAX_GAP_MS,
  type HealthSegment,
} from "@/components/ui/charts";
import { GatewayVendorIcon } from "@/components/ui/gateway-vendor-icon";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusDot } from "@/components/ui/status-dot";

const RANGE_OPTIONS: ReadonlyArray<{ id: HistoryRange; label: string }> = [
  { id: "2m", label: "2m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

const ZONE_ORDER = ["LAN", "IoT", "NAS", "PRXMX", "GPON"];

const INTERFACE_PALETTE = [
  "light-dark(#2563a8, #76b3fd)",
  "light-dark(#087d74, #53cabd)",
  "light-dark(#8350a4, #c7a0eb)",
  "light-dark(#956219, #dfb365)",
  "light-dark(#ae4568, #ec8fb0)",
  "light-dark(#557626, #a9ca6d)",
  "light-dark(#16728f, #6cc8e2)",
  "light-dark(#aa4d35, #ec9d85)",
  "light-dark(#5559a7, #a1a5fd)",
  "light-dark(#416b57, #81bf9f)",
];

function interfaceHash(id: string): number {
  let hash = 0;
  for (const char of id) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x45d9f3b);
    hash ^= hash >>> 16;
  }
  return hash >>> 0;
}

function interfaceColors(interfaces: InterfaceRate[]) {
  // Assign from the full, sorted inventory so selection and telemetry order cannot change colors.
  const colors = new Map<string, string>();
  const occupied = new Set<number>();
  for (const id of [...new Set(interfaces.map(({ iface }) => iface))].sort()) {
    const hash = interfaceHash(id);
    if (occupied.size === INTERFACE_PALETTE.length) {
      const hue = (hash / 2 ** 32 * 360).toFixed(3);
      colors.set(id, `light-dark(oklch(48% 0.11 ${hue}), oklch(77% 0.10 ${hue}))`);
      continue;
    }
    let slot = hash % INTERFACE_PALETTE.length;
    while (occupied.has(slot)) slot = (slot + 1) % INTERFACE_PALETTE.length;
    occupied.add(slot);
    colors.set(id, INTERFACE_PALETTE[slot]);
  }
  return (id: string) => colors.get(id) ?? INTERFACE_PALETTE[0];
}

function InterfaceBadge({ id, color }: { id: string; color: string }) {
  return (
    <Badge
      variant="outline"
      className="rounded-full font-mono"
      style={{ borderColor: color, color }}
    >
      {id}
    </Badge>
  );
}

interface OverviewViewProps {
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  transport: TransportStatus | null;
  agentConnected: boolean;
  onAdoptAgent: (pubkey: string, hostname?: string) => Promise<boolean>;
  interfaces: InterfaceRate[];
  gateways: GatewayStatus[];
  devices: DeviceInfo[];
  liveHistory: HistoryPoint[];
  history: HistoryPoint[];
  range: HistoryRange;
  historyLoading: boolean;
  onChangeRange: (range: HistoryRange) => void;
  defaultIface: string;
  selectedIfaces: string[] | null;
  onSelectIfaces: (ifaces: string[]) => void;
  onOpenInterface: (iface: string) => void;
  onOpenGateways: () => void;
  onOpenDevices: (zone?: string) => void;
  onSelectDevice: (device: Pick<DeviceInfo, "mac">) => void;
  onOpenSettings: () => void;
}

export function OverviewView({
  hello,
  system,
  transport,
  agentConnected,
  onAdoptAgent,
  interfaces,
  gateways,
  devices,
  liveHistory,
  history,
  range,
  historyLoading,
  onChangeRange,
  defaultIface,
  selectedIfaces,
  onSelectIfaces,
  onOpenInterface,
  onOpenGateways,
  onOpenDevices,
  onSelectDevice,
  onOpenSettings,
}: OverviewViewProps) {
  const [sidebarTab, setSidebarTab] = useState<"wan" | "vpn">("wan");
  const [copiedServerKey, setCopiedServerKey] = useState(false);

  const handleCopyServerPubkey = () => {
    if (!transport?.server_pubkey) return;
    navigator.clipboard
      ?.writeText(transport.server_pubkey)
      .then(() => {
        setCopiedServerKey(true);
        window.setTimeout(() => setCopiedServerKey(false), 1600);
      })
      .catch(() => {});
  };

  const wanIface = useMemo(() => {
    return (
      interfaces.find((i) => i.label.toUpperCase() === "WAN") ??
      interfaces.find((i) => i.iface === "pppoe0") ??
      interfaces[0] ??
      null
    );
  }, [interfaces]);

  const chartIfaces = useMemo(() => {
    const initialIface = interfaces.find(({ iface }) => iface === defaultIface) ?? wanIface;
    if (selectedIfaces === null) return initialIface ? [initialIface] : [];
    return interfaces.filter(({ iface }) => selectedIfaces.includes(iface));
  }, [interfaces, defaultIface, selectedIfaces, wanIface]);
  const chartIds = chartIfaces.map(({ iface }) => iface);
  // Comparing several interfaces: give each trace its own palette color so they stay
  // distinguishable; otherwise upload/download keep the lighter direction colors.
  const comparing = chartIfaces.length > 1;
  const interfaceColor = useMemo(() => interfaceColors(interfaces), [interfaces]);
  const selectedRates = chartIfaces.reduce((total, { tx_bps, rx_bps }) => ({
    upload: total.upload + tx_bps,
    download: total.download + rx_bps,
  }), { upload: 0, download: 0 });

  // 3D N150 Chassis 6-port mapping: WAN, LAN, NAS, PRXMX, IoT, GPON
  const chassisPorts: ChassisPortInfo[] = useMemo(() => {
    const wanted = ["WAN", "LAN", "NAS", "PRXMX", "IoT", "GPON"];
    return wanted.map((label) => {
      const hit = interfaces.find((i) => i.label.toUpperCase() === label.toUpperCase());
      return {
        label,
        linkUp: hit?.link_up ?? false,
        isWan: label === "WAN",
        rxMbps: hit ? hit.rx_bps / 1_000_000 : 0,
        txMbps: hit ? hit.tx_bps / 1_000_000 : 0,
      };
    });
  }, [interfaces]);

  const historyTimeline = useMemo(
    () => history.filter(({ ts_unix_ms }) => Number.isFinite(ts_unix_ms) && ts_unix_ms > 0)
      .sort((a, b) => a.ts_unix_ms - b.ts_unix_ms),
    [history],
  );
  const chartTimes = useMemo(() => historyTimeline.map(({ ts_unix_ms }) => ts_unix_ms), [historyTimeline]);
  const chartSeries = useMemo(() => {
    const series = new Map<string, InterfaceSeries>();
    for (const { iface, label } of chartIfaces) {
      series.set(iface, comparing
        ? { id: iface, label, color: interfaceColor(iface), points: [] }
        : { id: iface, label, points: [] });
    }
    for (const sample of historyTimeline) {
      for (const { iface, rx_bps, tx_bps } of sample.interfaces) {
        const item = series.get(iface);
        if (!item) continue;
        const rx = Number.isFinite(rx_bps) ? Math.max(0, rx_bps) : 0;
        const tx = Number.isFinite(tx_bps) ? Math.max(0, tx_bps) : 0;
        item.points.push({ ts: sample.ts_unix_ms, rx, tx });
      }
    }
    return Array.from(series.values());
  }, [chartIfaces, comparing, historyTimeline, interfaceColor]);

  const wanPeaks = useMemo(() => {
    if (!wanIface) return { rx: 0, tx: 0 };
    let rx = wanIface.rx_bps;
    let tx = wanIface.tx_bps;
    for (const pt of liveHistory) {
      const hit = pt.interfaces.find((i) => i.iface === wanIface.iface);
      if (hit) {
        if (hit.rx_bps > rx) rx = hit.rx_bps;
        if (hit.tx_bps > tx) tx = hit.tx_bps;
      }
    }
    return { rx, tx };
  }, [liveHistory, wanIface]);

  // 24-segment WAN line health bar
  const { healthSegments, healthPct, wanLossPct } = useMemo(() => {
    const wanGw =
      gateways.find((g) => /wan|pppoe/i.test(g.name)) ??
      gateways.find((g) => /cloudflare/i.test(g.name)) ??
      gateways[0] ??
      null;

    const currentLoss = wanGw?.loss_pct ?? 0;
    const isWanDown = (wanIface && !wanIface.link_up) || wanGw?.status === "down";
    const isWanDegraded = wanGw?.status === "degraded" || currentLoss > 0;

    const slots = 24;
    const segments: HealthSegment[] = [];
    let healthyCount = 0;

    if (liveHistory.length >= 6 && wanGw) {
      for (let i = 0; i < slots; i++) {
        const start = Math.floor((i / slots) * liveHistory.length);
        const end = Math.max(start + 1, Math.floor(((i + 1) / slots) * liveHistory.length));
        let maxLoss = 0;
        let maxRtt = 0;
        let seen = false;
        for (let k = start; k < Math.min(liveHistory.length, end); k++) {
          const hit = liveHistory[k].gateways.find((g) => g.name === wanGw.name);
          if (hit) {
            seen = true;
            if (hit.loss_pct > maxLoss) maxLoss = hit.loss_pct;
            if (hit.rtt_ms > maxRtt) maxRtt = hit.rtt_ms;
          }
        }
        if (!seen) {
          segments.push({ status: "ok", tip: `Segment ${i + 1}: Nominal` });
          healthyCount++;
        } else if (maxLoss >= 50) {
          segments.push({
            status: "outage",
            tip: `Segment ${i + 1}: Outage (${maxLoss.toFixed(0)}% loss)`,
          });
        } else if (maxLoss > 0 || maxRtt > 180) {
          segments.push({
            status: "degraded",
            tip: `Segment ${i + 1}: Degraded (${maxRtt.toFixed(0)}ms, ${maxLoss.toFixed(1)}% loss)`,
          });
          healthyCount += 0.5;
        } else {
          segments.push({
            status: "ok",
            tip: `Segment ${i + 1}: Healthy (${maxRtt.toFixed(1)}ms)`,
          });
          healthyCount++;
        }
      }
    } else {
      for (let i = 0; i < slots; i++) {
        const isLast = i === slots - 1;
        if (isLast && isWanDown) {
          segments.push({ status: "outage", tip: "WAN link down" });
        } else if (isLast && isWanDegraded) {
          segments.push({ status: "degraded", tip: `WAN degraded (${currentLoss.toFixed(1)}% loss)` });
          healthyCount += 0.5;
        } else {
          segments.push({ status: "ok", tip: "WAN healthy" });
          healthyCount++;
        }
      }
    }

    const pct = Math.max(0, Math.min(100, (healthyCount / slots) * 100));
    return { healthSegments: segments, healthPct: pct, wanLossPct: currentLoss };
  }, [gateways, liveHistory, wanIface]);

  // Horizontal 5-icon latency strip
  const probeStrip = useMemo(() => {
    const score = (g: GatewayStatus) => {
      const n = g.name.toLowerCase();
      if (n.includes("cloudflare")) return 1;
      if (n.includes("google")) return 2;
      if ((n.includes("protonsg") || n.includes("wg-sg")) && n.includes("v4")) return 3;
      if ((n.includes("protonsg") || n.includes("wg-sg")) && n.includes("v6")) return 4;
      if (n.includes("protonsg") || n.includes("wg-sg")) return 3.5;
      if (n.includes("protonvn") || n.includes("wg-backup")) return 5;
      if (n.includes("wan")) return 6;
      return 10;
    };
    return [...gateways].sort((a, b) => score(a) - score(b)).slice(0, 5);
  }, [gateways]);

  const primaryVpnGw = useMemo(() => {
    return (
      gateways.find((g) => /proton|wg|vpn/i.test(g.name) && g.status === "up") ??
      gateways.find((g) => /proton|wg|vpn/i.test(g.name)) ??
      gateways.find((g) => g.source === "dpinger") ??
      null
    );
  }, [gateways]);

  const vpnInterfaces = useMemo(() => {
    return interfaces.filter((i) =>
      /proton|wg|tlscl|tailscale|vpn/i.test(`${i.label} ${i.iface}`),
    );
  }, [interfaces]);

  const ifaceSparklines = useMemo(() => {
    const map = new Map<string, { rx: number[]; tx: number[] }>();
    for (const iface of interfaces) {
      map.set(iface.iface, { rx: [], tx: [] });
    }
    const recent = liveHistory.slice(-32);
    for (const pt of recent) {
      for (const item of pt.interfaces) {
        const bucket = map.get(item.iface);
        if (bucket) {
          bucket.rx.push(item.rx_bps);
          bucket.tx.push(item.tx_bps);
        }
      }
    }
    return map;
  }, [interfaces, liveHistory]);

  const { zoneCounts, onlineCount } = useMemo(() => {
    let onlineCount = 0;
    const counts = new Map<string, { online: number; total: number }>();
    for (const z of ZONE_ORDER) {
      counts.set(z, { online: 0, total: 0 });
    }
    for (const d of devices) {
      const lbl = d.iface_label || "Other";
      const cur = counts.get(lbl) ?? { online: 0, total: 0 };
      cur.total += 1;
      if (d.status === "online") {
        cur.online += 1;
        onlineCount += 1;
      }
      counts.set(lbl, cur);
    }
    const zoneCounts = Array.from(counts.entries()).filter(
      ([label, c]) => ZONE_ORDER.includes(label) || c.total > 0,
    );
    return { zoneCounts, onlineCount };
  }, [devices]);

  const upIfacesCount = interfaces.filter((i) => i.link_up).length;
  const upGatewaysCount = gateways.filter((g) => g.status === "up").length;
  const wanSessionTotal = wanIface
    ? wanIface.rx_bytes_total + wanIface.tx_bytes_total
    : 0;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 bg-canvas md:overflow-hidden lg:grid-cols-[304px_minmax(0,1fr)] xl:grid-cols-[324px_minmax(0,1fr)]">
      {/* ==================== LEFT GATEWAY INSPECTOR PANEL ==================== */}
      <aside data-scroll-pane className={`${paneScrollbar} flex h-full min-h-0 overflow-y-auto overscroll-y-contain flex-col justify-start gap-4 border-b border-hairline bg-canvas px-5 py-4 lg:border-r lg:border-b-0`}>
        {/* Top 3D N150 Hardware Chassis + Uptime */}
        <section className="flex flex-col gap-2.5">
          <TooltipHint content="Inspect OPNsense interfaces & hardware">
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              aria-label="Inspect OPNsense interfaces and hardware"
              className="group flex cursor-pointer flex-col items-center gap-1 pt-0.5 text-center"
            >
              <div className="flex h-[122px] w-full items-center justify-center">
                <N150Chassis size={212} leads ports={chassisPorts} />
              </div>
              <span className="text-[11px] text-ink-3 tabular-nums">
                Up {formatUptimeCompact(system?.uptime_secs ?? 0)}
              </span>
            </button>
          </TooltipHint>

          {/* Compact 3-Slot Summary Pill Bar */}
          <div className="grid grid-cols-3 gap-1 rounded-md bg-subtle px-2 py-1.5 text-center text-[11px] text-ink-2 tabular-nums">
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              className="cursor-pointer transition-colors hover:text-blue"
            >
              <span className="font-semibold text-ink">
                {upIfacesCount}/{interfaces.length}
              </span>{" "}
              ifaces
            </button>
            <button
              type="button"
              onClick={() => onOpenDevices()}
              className="cursor-pointer transition-colors hover:text-blue"
            >
              <span className="font-semibold text-ink">
                {onlineCount}
              </span>{" "}
              online
            </button>
            <button
              type="button"
              onClick={onOpenGateways}
              className="cursor-pointer transition-colors hover:text-blue"
            >
              <span className="font-semibold text-ink">
                {upGatewaysCount}/{gateways.length}
              </span>{" "}
              gw
            </button>
          </div>

          {/* Segmented Toggle: WAN | VPN (Base UI Tabs) */}
          <SegmentedControl
            ariaLabel="Gateway inspector view"
            className="w-full"
            value={sidebarTab}
            onChange={setSidebarTab}
            options={[
              { id: "wan", label: "WAN" },
              { id: "vpn", label: "VPN" },
            ]}
          />

          {/* Borderless Key-Value Details */}
          {sidebarTab === "wan" ? (
            <div className="flex flex-col text-[12px]">
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-ink-2">WAN IPv4</span>
                <span className="truncate text-right font-mono font-medium text-ink tabular-nums">
                  {system?.wan_ipv4 || "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-ink-2">IPv6 prefix</span>
                <span className="truncate text-right font-mono text-[11px] font-medium text-ink tabular-nums">
                  {system?.wan_ipv6_prefix || "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-ink-2">CPU / memory</span>
                <span className="inline-flex items-center justify-end gap-1 font-medium whitespace-nowrap text-ink tabular-nums">
                  <span className="inline-block w-[40px] text-right">
                    {system ? `${system.cpu_total_pct.toFixed(1)}%` : "—"}
                  </span>
                  <span className="text-ink-3">·</span>
                  <span className="inline-block min-w-[92px] text-right">
                    {system
                      ? formatMemGbPair(system.mem_used_bytes, system.mem_total_bytes)
                      : "—"}
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-ink-2">Load avg</span>
                <span className="font-medium whitespace-nowrap text-ink tabular-nums">
                  {system
                    ? `${system.load_1m.toFixed(2)} · ${system.load_5m.toFixed(2)} · ${system.load_15m.toFixed(2)}`
                    : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-ink-2">VPN tunnel</span>
                <button
                  type="button"
                  onClick={onOpenGateways}
                  className="cursor-pointer truncate font-medium whitespace-nowrap text-blue tabular-nums hover:underline"
                >
                  {primaryVpnGw
                    ? `${primaryVpnGw.name.replace(/_v[46]$/i, "")} · ${
                        primaryVpnGw.status === "down"
                          ? "Down"
                          : formatRtt(primaryVpnGw.rtt_ms)
                      }`
                    : "—"}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col text-[12px]">
              {vpnInterfaces.length === 0 ? (
                <div className="py-2 text-[11px] text-ink-3">
                  No WireGuard or Tailscale tunnels reported.
                </div>
              ) : (
                vpnInterfaces.map((iface) => (
                  <button
                    key={iface.iface}
                    type="button"
                    onClick={() => onOpenInterface(iface.iface)}
                    className="flex cursor-pointer items-center justify-between gap-2 py-[3.5px] text-left transition-colors hover:text-blue"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-2">
                      <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                      <span className="truncate font-medium text-ink">{iface.label}</span>
                      <span className="font-mono text-[10px] text-ink-3 tabular-nums">{iface.iface}</span>
                    </span>
                    <span className="inline-grid shrink-0 grid-cols-[58px_58px] gap-1 text-right text-[11px] whitespace-nowrap tabular-nums">
                      <span className="text-rate-up">↑ {formatBpsCompact(iface.tx_bps)}</span>
                      <span className="text-rate-down">↓ {formatBpsCompact(iface.rx_bps)}</span>
                    </span>
                  </button>
                ))
              )}
              {hello && (
                <div className="mt-1 flex items-center justify-between gap-3 border-t border-hairline pt-2 text-[11px]">
                  <span className="text-ink-3">System</span>
                  <span className="truncate font-mono text-ink-2 tabular-nums">{hello.os_version}</span>
                </div>
              )}
            </div>
          )}
        </section>

        {/* WAN / ISP Section */}
        <section className="flex flex-col gap-2 border-t border-hairline pt-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Globe size={15} strokeWidth={1.8} className="shrink-0 text-ink-2" />
              <span className="text-[12px] font-semibold text-ink">
                WAN · <span className="font-mono">{wanIface?.iface ?? "pppoe0"}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              className="cursor-pointer text-[12px] font-medium text-blue hover:underline"
            >
              Details
            </button>
          </div>

          <div className="flex flex-col text-[12px]">
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-ink-2">Session traffic</span>
              <span className="font-medium whitespace-nowrap text-ink tabular-nums">
                {formatGb(wanSessionTotal)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-ink-2">Live rate</span>
              <span className="inline-grid grid-cols-[88px_88px] gap-1 text-right font-medium whitespace-nowrap tabular-nums">
                <span className="text-rate-up">↑ {formatBps(wanIface?.tx_bps ?? 0)}</span>
                <span className="text-rate-down">↓ {formatBps(wanIface?.rx_bps ?? 0)}</span>
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-ink-2">Peak bandwidth</span>
              <span className="whitespace-nowrap text-rate-down tabular-nums">
                ↓ {formatBps(wanPeaks.rx)}
              </span>
            </div>
          </div>

          {/* 24-Segment Green Health Bar */}
          <div className="flex flex-col gap-1.5 pt-0.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-ink-2">
                Line health{" "}
                <span
                  className="font-semibold tabular-nums"
                  style={{
                    color:
                      healthPct >= 95
                        ? "var(--o5-ok)"
                        : healthPct >= 75
                          ? "var(--o5-warn)"
                          : "var(--o5-bad)",
                  }}
                >
                  {healthPct.toFixed(2)}%
                </span>
              </span>
              <span className="text-[11px] text-ink-3 tabular-nums">
                Loss {wanLossPct.toFixed(1)}%
              </span>
            </div>
            <LineHealthBar segments={healthSegments} />
          </div>

          {/* Horizontal 5-Icon Latency Strip */}
          {probeStrip.length > 0 && (
            <div
              className="grid gap-1 pt-1.5"
              style={{
                gridTemplateColumns: `repeat(${Math.min(5, probeStrip.length)}, minmax(0, 1fr))`,
              }}
              aria-label="Gateway and WAN probe latency"
            >
              {probeStrip.map((gw) => {
                const isDown = gw.status === "down";
                const msText = isDown
                  ? "Down"
                  : gw.rtt_ms < 10
                    ? `${gw.rtt_ms.toFixed(1)}ms`
                    : `${Math.round(gw.rtt_ms)}ms`;
                const toneCls = isDown
                  ? "text-bad"
                  : gw.status === "degraded" || gw.rtt_ms >= 180
                    ? "text-warn"
                    : "text-ok";
                return (
                  <TooltipHint key={`${gw.source}-${gw.name}`} content={`${gw.name}${gw.target ? ` (${gw.target})` : ""}: ${isDown ? "Down" : `${gw.rtt_ms.toFixed(1)} ms · ${gw.loss_pct.toFixed(1)}% loss`}`}>
                    <button
                      type="button"
                      onClick={onOpenGateways}
                      className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-[6px] py-0.5 transition-colors hover:bg-hover"
                    >
                      <div className="flex h-[18px] items-center justify-center">
                        <GatewayVendorIcon name={gw.name} source={gw.source} size={16} />
                      </div>
                      <span
                        className={`text-[11px] leading-none font-medium whitespace-nowrap tabular-nums ${toneCls}`}
                      >
                        {msText}
                      </span>
                    </button>
                  </TooltipHint>
                );
              })}
            </div>
          )}
        </section>

        {/* Bottom Left Compact 2-Col Gateways Grid */}
        <section className="flex flex-col gap-2 border-t border-hairline pt-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-ink">
              Gateways &amp; Probes
            </span>
            <button
              type="button"
              onClick={onOpenGateways}
              className="cursor-pointer text-[12px] text-blue hover:underline"
            >
              {upGatewaysCount === gateways.length && gateways.length > 0
                ? "Healthy"
                : `${upGatewaysCount}/${gateways.length} up`}
            </button>
          </div>
          <div className="grid grid-cols-2 gap-x-2 gap-y-0.5">
            {gateways.slice(0, 6).map((gw) => {
              const tone =
                gw.status === "up" ? "ok" : gw.status === "degraded" ? "warn" : "bad";
              return (
                <TooltipHint key={`${gw.source}-${gw.name}`} content={`${gw.name} · ${gw.status === "down" ? "Down" : formatRtt(gw.rtt_ms)}`}>
                  <button
                    type="button"
                    onClick={onOpenGateways}
                    className="-mx-1.5 flex h-7 min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-[6px] px-1.5 text-left text-[12px] font-medium text-ink transition hover:bg-hover"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <StatusDot tone={tone} size="xs" />
                      <span className="truncate text-[12px]">
                        {gw.name.replace(/^WAN_/i, "WAN ").replace(/_/g, " ")}
                      </span>
                    </span>
                  </button>
                </TooltipHint>
              );
            })}
          </div>
        </section>

        {/* Noise_IK Transport Security Section */}
        {transport && (
          <section className="flex flex-col gap-1.5 border-t border-hairline pt-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {agentConnected && transport.encrypted ? (
                  <Lock size={13} strokeWidth={2} className="shrink-0 text-ok" />
                ) : (
                  <ShieldAlert size={13} strokeWidth={2} className="shrink-0 text-ink-3" />
                )}
                <span className="text-[12px] font-semibold text-ink">
                  Agent Transport
                </span>
              </div>
              <TooltipHint content={`Manage Paired Devices (${transport.protocol})`}>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="cursor-pointer text-[12px] font-medium text-blue hover:underline"
                >
                  Manage
                </button>
              </TooltipHint>
            </div>

            <div className="flex flex-col text-[11px]">
              <div className="flex items-center justify-between gap-2 py-[2px]">
                <span className="text-ink-3">Protocol</span>
                <TooltipHint content={transport.protocol} passive>
                  <span
                    className="font-mono font-medium tabular-nums"
                    style={{
                      color:
                        agentConnected && transport.encrypted
                          ? "var(--o5-ok)"
                          : "var(--o5-ink-3)",
                    }}
                  >
                    {agentConnected && transport.encrypted ? "Noise_IK" : "Waiting"}
                  </span>
                </TooltipHint>
              </div>
              <div className="flex items-center justify-between gap-2 py-[2px]">
                <span className="text-ink-3">Server key</span>
                <TooltipHint content={`Copy server pubkey (${transport.server_pubkey})`}>
                  <button
                    type="button"
                    onClick={handleCopyServerPubkey}
                    className="inline-flex cursor-pointer items-center gap-1 font-mono text-ink-2 tabular-nums transition-colors hover:text-blue"
                  >
                    <span>{copiedServerKey ? "Copied pubkey" : transport.server_fingerprint}</span>
                    {copiedServerKey ? (
                      <Check size={11} className="text-ok" />
                    ) : (
                      <Copy size={10.5} className="opacity-65" />
                    )}
                  </button>
                </TooltipHint>
              </div>
              {transport.active_agent_fingerprint && (
                <div className="flex items-center justify-between gap-2 py-[2px]">
                  <span className="text-ink-3">Agent key</span>
                  <TooltipHint content={transport.active_agent_pubkey} passive>
                    <span
                      className="font-mono text-ink-2 tabular-nums"
                    >
                      {transport.active_agent_fingerprint}
                    </span>
                  </TooltipHint>
                </div>
              )}
              {(transport.pending_agents?.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-col gap-1 rounded-[6px] bg-blue-soft px-2 py-1.5">
                  {transport.pending_agents!.map((pending) => (
                    <div
                      key={pending.pubkey}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="truncate font-mono text-ink tabular-nums">
                        {pending.hostname ?? "Agent"} · {pending.fingerprint.slice(0, 9)}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        onClick={() => void onAdoptAgent(pending.pubkey, pending.hostname)}
                        className="h-5 rounded-full px-2 text-[10px] font-semibold"
                      >
                        Adopt
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </aside>

      {/* ==================== RIGHT MAIN CANVAS ==================== */}
      <div data-scroll-pane className={`${paneScrollbar} flex h-full min-h-0 overflow-y-auto overscroll-y-contain min-w-0 flex-col justify-start gap-6 bg-canvas px-5 py-4 lg:gap-7 lg:px-7 lg:py-5`}>
        <section className="flex flex-col gap-2.5" aria-labelledby="overview-throughput">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="overview-throughput" className="text-[14px] font-semibold text-ink">
              Live interface throughput
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {interfaces.length > 0 && (
                <Select multiple value={chartIds} onValueChange={onSelectIfaces}>
                  <SelectTrigger aria-label="Throughput interfaces" className="min-w-32">
                    <SelectValue>
                      {chartIfaces.length === 1
                        ? chartIfaces[0].label
                        : chartIfaces.length > 0
                          ? `${chartIfaces.length} interfaces`
                          : "Select interfaces"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent align="end" alignItemWithTrigger={false} className="w-max max-w-(--available-width)">
                    <SelectGroup>
                      {interfaces.map(({ iface, label }) => (
                        <SelectItem key={iface} value={iface} label={label} className="pr-8">
                          {label}
                          <InterfaceBadge id={iface} color={interfaceColor(iface)} />
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
              <SegmentedControl
                ariaLabel="Throughput time range"
                options={RANGE_OPTIONS}
                value={range}
                onChange={onChangeRange}
              />
            </div>
          </div>

          {chartIfaces.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] tabular-nums">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                <span className="text-muted-foreground">Selected-interface throughput</span>
                <span className="whitespace-nowrap font-medium text-rate-up" aria-label={`Live upload ${formatBps(selectedRates.upload)}`}>
                  ↑ {formatBps(selectedRates.upload)}
                </span>
                <span className="whitespace-nowrap font-medium text-rate-down" aria-label={`Live download ${formatBps(selectedRates.download)}`}>
                  ↓ {formatBps(selectedRates.download)}
                </span>
              </div>
              <ul aria-label="Selected interfaces" className="flex flex-wrap gap-1">
                {comparing
                  ? chartIfaces.map(({ iface }) => (
                    <li key={iface}>
                      <InterfaceBadge id={iface} color={interfaceColor(iface)} />
                    </li>
                  ))
                  : chartSeries.map(({ id, label }) => (
                    <li key={id}>
                      <Badge variant="outline" className="rounded-full">
                        <span className="inline-flex"><InterfaceTraceSwatch /></span>
                        {label} · {id}
                      </Badge>
                    </li>
                  ))}
              </ul>
            </div>
          )}

          <div className="transition-opacity duration-120 ease-out aria-busy:opacity-55 aria-busy:delay-160 motion-reduce:transition-none" aria-busy={historyLoading}>
            {interfaces.length > 0 && chartIds.length === 0 ? (
              <div className="grid min-h-60 place-items-center text-xs text-muted-foreground">
                Select interfaces to compare throughput.
              </div>
            ) : (
              <InterfaceThroughputChart
                series={chartSeries}
                timestamps={chartTimes}
                windowMs={RANGE_WINDOW_MS[range]}
                maxGapMs={SYSTEM_RANGE_MAX_GAP_MS[range]}
                includeSeconds={range === "2m"}
              />
            )}
          </div>
        </section>

        <OverviewClientStrip
          devices={devices}
          onlineCount={onlineCount}
          onOpenDevices={onOpenDevices}
          onSelectDevice={onSelectDevice}
        />

        {/* BOTTOM 2-COLUMN FLAT SUMMARY */}
        <section className="grid grid-cols-1 items-start gap-x-8 gap-y-6 border-t border-hairline pt-4 lg:grid-cols-12">
          {/* Left Column: Interfaces & Links */}
          <div className="flex min-w-0 flex-col gap-2 lg:col-span-7">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-ink">
                  Interfaces &amp; links
                </span>
                <span className="text-[11px] text-ink-3 tabular-nums">
                  {upIfacesCount}/{interfaces.length} up
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
                className="cursor-pointer text-[12px] text-blue hover:underline"
              >
                All interfaces
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse tabular-nums">
                <colgroup>
                  <col style={{ width: "30%" }} />
                  <col style={{ width: "20%" }} />
                  <col style={{ width: "40%" }} />
                  <col style={{ width: "10%" }} />
                </colgroup>
                <thead>
                  <tr className="border-b border-hairline text-left text-[11px] font-medium text-ink-3">
                    <th className="py-[7px] pr-2.5 pl-2.5 font-medium whitespace-nowrap">Interface</th>
                    <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Activity</th>
                    <th className="px-2.5 py-[7px] text-right font-medium whitespace-nowrap">Live rate</th>
                    <th className="py-[7px] pr-2.5 pl-2.5 text-right font-medium whitespace-nowrap">Link</th>
                  </tr>
                </thead>
                <tbody>
                  {interfaces.map((iface) => {
                    const spark = ifaceSparklines.get(iface.iface);
                    return (
                      <tr
                        key={iface.iface}
                        onClick={() => onOpenInterface(iface.iface)}
                        className="group cursor-pointer border-b border-hairline/75 text-[12px] transition-colors last:border-b-0 hover:bg-hover"
                      >
                        <td className="py-2 pr-2.5 pl-2.5 align-middle group-hover:rounded-l-md">
                          <div className="flex items-center gap-2">
                            <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                            <span className="font-medium text-ink">{iface.label}</span>
                            <Badge variant="outline" className="rounded-full font-mono">{iface.iface}</Badge>
                          </div>
                        </td>
                        <td className="px-2.5 py-2 align-middle">
                          <MiniSparkline
                            values={spark?.rx ?? []}
                            upValues={spark?.tx ?? []}
                            width={68}
                            height={20}
                          />
                        </td>
                        <td className="px-2.5 py-2 text-right align-middle whitespace-nowrap tabular-nums">
                          <span className="inline-grid grid-cols-[84px_84px] gap-2 text-right">
                            <span className="text-rate-up">↑ {formatBps(iface.tx_bps)}</span>
                            <span className="text-rate-down">↓ {formatBps(iface.rx_bps)}</span>
                          </span>
                        </td>
                        <td className="py-2 pr-2.5 pl-2.5 text-right align-middle tabular-nums group-hover:rounded-r-md">
                          <span
                            className={
                              iface.link_up
                                ? "font-medium text-ok"
                                : "font-medium text-bad"
                            }
                          >
                            {iface.link_up ? "Up" : "Down"}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Right Column: Zones & Gateways */}
          <div className="flex min-w-0 flex-col gap-5 lg:col-span-5">
            <div className="flex flex-col gap-2.5">
              <div className="flex min-h-7 items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-ink">
                  Zones &amp; subnets
                </span>
                <button
                  type="button"
                  onClick={() => onOpenDevices()}
                  className="cursor-pointer text-[12px] text-blue hover:underline"
                >
                  View clients
                </button>
              </div>

              <div className="grid grid-cols-3 gap-x-4 gap-y-3 pt-0.5 sm:grid-cols-5 lg:grid-cols-3">
                {zoneCounts.slice(0, 6).map(([zone, counts]) => {
                  const toneCls =
                    zone === "IoT"
                      ? "text-blue"
                      : zone === "NAS"
                        ? "text-cyan"
                        : zone === "PRXMX"
                          ? "text-ok"
                          : "text-ink";
                  return (
                    <button
                      key={zone}
                      type="button"
                      onClick={() => onOpenDevices(zone)}
                      className="min-w-0 cursor-pointer text-left transition-opacity hover:opacity-80"
                    >
                      <div className="truncate text-[11px] text-ink-3">{zone}</div>
                      <div
                        className={`mt-0.5 text-[18px] leading-tight font-semibold tabular-nums ${toneCls}`}
                      >
                        {counts.online}
                        {counts.total > counts.online && (
                          <span className="ml-1 text-[11px] font-normal text-ink-3">
                            /{counts.total}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="truncate text-[11px] text-ink-3 tabular-nums">
                {hello ? `${hello.cpu_model} · ${hello.cpu_cores} cores` : "OPNsense Firewall"}
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t border-hairline pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-ink">
                  Gateways &amp; VPN
                </span>
                <button
                  type="button"
                  onClick={onOpenGateways}
                  className="cursor-pointer text-[12px] text-blue hover:underline"
                >
                  All gateways
                </button>
              </div>

              <div className="flex flex-col divide-y divide-hairline">
                {gateways.map((gw) => {
                  const isDown = gw.status === "down";
                  const tone = isDown ? "bad" : gw.status === "degraded" ? "warn" : "ok";
                  return (
                    <button
                      key={`${gw.source}-${gw.name}`}
                      type="button"
                      onClick={onOpenGateways}
                      className="flex cursor-pointer items-center justify-between gap-3 py-2 text-left transition-colors hover:bg-hover/60"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <GatewayVendorIcon name={gw.name} source={gw.source} size={15} />
                        <div className="min-w-0">
                          <div className="truncate text-[12px] font-medium text-ink">
                            {gw.name}
                          </div>
                          <div className="truncate text-[10px] text-ink-3 tabular-nums">
                            {gw.source === "dpinger"
                              ? "dpinger"
                              : gw.target ?? "TCP probe"}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2.5 text-right whitespace-nowrap tabular-nums">
                        <span
                          className="inline-block min-w-[56px] text-right text-[12px] font-medium"
                          style={{
                            color: isDown
                              ? "var(--o5-bad)"
                              : gw.status === "degraded"
                                ? "var(--o5-warn)"
                                : "var(--o5-ink)",
                          }}
                        >
                          {isDown ? "Down" : formatRtt(gw.rtt_ms)}
                        </span>
                        <StatusDot tone={tone} size="xs" />
                      </div>
                    </button>
                  );
                })}
                {gateways.length === 0 && (
                  <div className="flex items-center gap-2 py-3 text-[11px] text-ink-3">
                    <Shield size={13} />
                    <span>Waiting for gateway monitors…</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
