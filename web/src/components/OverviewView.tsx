import { useMemo, useState } from "react";
import { Check, Copy, Globe, Lock, Shield, ShieldAlert } from "lucide-react";
import {
  formatBps,
  formatBpsCompact,
  formatClientRateCompact,
  formatGb,
  formatMemGbPair,
  formatRtt,
  formatUptimeCompact,
  friendlyHostname,
  middleEllipsis,
} from "../format";
import type {
  DeviceInfo,
  GatewayStatus,
  HelloPayload,
  HistoryPoint,
  HistoryRange,
  InterfaceRate,
  SystemSnapshot,
  TransportStatus,
} from "../types";
import { HardwareGlyph, inferDeviceKind } from "./HardwareGlyph";
import { N150Chassis, type ChassisPortInfo } from "./N150Chassis";
import {
  DualBarChart,
  LineHealthBar,
  MiniSparkline,
  RANGE_WINDOW_MS,
  SYSTEM_RANGE_MAX_GAP_MS,
  type HealthSegment,
} from "./ui/Charts";
import { GatewayVendorIcon, SegmentedControl, StatusDot } from "./ui/Primitives";

const RANGE_OPTIONS: ReadonlyArray<{ id: HistoryRange; label: string }> = [
  { id: "2m", label: "2m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

const ZONE_ORDER = ["LAN", "IoT", "NAS", "PRXMX", "GPON"];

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
  selectedIface: string;
  onSelectIface: (iface: string) => void;
  onOpenInterface: (iface: string) => void;
  onOpenGateways: () => void;
  onOpenDevices: (zone?: string) => void;
  onSelectDevice: (device: DeviceInfo) => void;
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
  selectedIface,
  onSelectIface,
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
    navigator.clipboard?.writeText(transport.server_pubkey).then(() => {
      setCopiedServerKey(true);
      window.setTimeout(() => setCopiedServerKey(false), 1600);
    }).catch(() => {});
  };

  const wanIface = useMemo(() => {
    return (
      interfaces.find((i) => i.label.toUpperCase() === "WAN") ??
      interfaces.find((i) => i.iface === "pppoe0") ??
      interfaces[0] ??
      null
    );
  }, [interfaces]);

  const activeChartIface = useMemo(() => {
    const exact = interfaces.find((i) => i.iface === selectedIface);
    return exact ?? wanIface;
  }, [interfaces, selectedIface, wanIface]);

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

  // Throughput chart series for selected interface & range
  const chartSeries = useMemo(() => {
    if (!activeChartIface) return [];
    return history.map((pt) => {
      const hit = pt.interfaces.find((i) => i.iface === activeChartIface.iface);
      return {
        ts: pt.ts_unix_ms,
        rx: hit?.rx_bps ?? 0,
        tx: hit?.tx_bps ?? 0,
      };
    });
  }, [history, activeChartIface]);

  const chartPeaks = useMemo(() => {
    let rx = 0;
    let tx = 0;
    for (const p of chartSeries) {
      if (p.rx > rx) rx = p.rx;
      if (p.tx > tx) tx = p.tx;
    }
    return { rx, tx };
  }, [chartSeries]);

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

  // 24-segment WAN line health bar built from liveHistory gateway samples + current WAN state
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

  // Horizontal 5-icon latency strip: prioritize Cloudflare, Google, primary VPN v4/v6, backup VPN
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

  // Primary VPN gateway for the left inspector blue highlight row
  const primaryVpnGw = useMemo(() => {
    return (
      gateways.find((g) => /proton|wg|vpn/i.test(g.name) && g.status === "up") ??
      gateways.find((g) => /proton|wg|vpn/i.test(g.name)) ??
      gateways.find((g) => g.source === "dpinger") ??
      null
    );
  }, [gateways]);

  // VPN / Tunnel interfaces for the VPN segmented tab
  const vpnInterfaces = useMemo(() => {
    return interfaces.filter((i) =>
      /proton|wg|tlscl|tailscale|vpn/i.test(`${i.label} ${i.iface}`),
    );
  }, [interfaces]);

  // Mini sparklines for bottom Interfaces & Links list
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

  // Devices & Zones
  const onlineDevices = useMemo(
    () => devices.filter((d) => d.status === "online"),
    [devices],
  );

  const activeClientTiles = useMemo(() => {
    const pool = onlineDevices.length > 0 ? onlineDevices : devices;
    // Prioritize actively transferring clients, then 24h traffic, then named hosts
    return [...pool]
      .sort((a, b) => {
        const aRate = (a.rx_bps || 0) + (a.tx_bps || 0);
        const bRate = (b.rx_bps || 0) + (b.tx_bps || 0);
        const aActive = aRate >= 128 ? 1 : 0;
        const bActive = bRate >= 128 ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aTraffic = (a.total_rx_bytes || 0) + (a.total_tx_bytes || 0);
        const bTraffic = (b.total_rx_bytes || 0) + (b.total_tx_bytes || 0);
        if (aTraffic !== bTraffic) return bTraffic - aTraffic;
        const aNamed = a.hostname ? 1 : 0;
        const bNamed = b.hostname ? 1 : 0;
        if (aNamed !== bNamed) return bNamed - aNamed;
        return (a.hostname ?? a.mac).localeCompare(b.hostname ?? b.mac);
      })
      .slice(0, 8);
  }, [onlineDevices, devices]);

  const zoneCounts = useMemo(() => {
    const counts = new Map<string, { online: number; total: number }>();
    for (const z of ZONE_ORDER) {
      counts.set(z, { online: 0, total: 0 });
    }
    for (const d of devices) {
      const lbl = d.iface_label || "Other";
      const cur = counts.get(lbl) ?? { online: 0, total: 0 };
      cur.total += 1;
      if (d.status === "online") cur.online += 1;
      counts.set(lbl, cur);
    }
    return Array.from(counts.entries()).filter(
      ([label, c]) => ZONE_ORDER.includes(label) || c.total > 0,
    );
  }, [devices]);

  const upIfacesCount = interfaces.filter((i) => i.link_up).length;
  const upGatewaysCount = gateways.filter((g) => g.status === "up").length;
  const wanSessionTotal = wanIface
    ? wanIface.rx_bytes_total + wanIface.tx_bytes_total
    : 0;
  const activeSessionTotal = activeChartIface
    ? activeChartIface.rx_bytes_total + activeChartIface.tx_bytes_total
    : 0;

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 bg-[var(--u5-canvas)] md:overflow-hidden lg:grid-cols-[304px_minmax(0,1fr)] xl:grid-cols-[324px_minmax(0,1fr)]">
      {/* ==================== LEFT GATEWAY INSPECTOR PANEL (~304px / 324px) ==================== */}
      <aside className="u5-sticky-rail u5-pane-scroll flex min-h-0 flex-col justify-start gap-4 border-b border-[var(--u5-hairline)] bg-[var(--u5-canvas)] px-5 py-4 lg:border-r lg:border-b-0">
        {/* Top 3D N150 Hardware Chassis + Uptime */}
        <section className="flex flex-col gap-2.5">
          <button
            type="button"
            onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
            className="group flex flex-col items-center gap-1 pt-0.5 text-center cursor-pointer"
            title="Inspect OPNsense interfaces & hardware"
          >
            <div className="flex h-[122px] w-full items-center justify-center">
              <N150Chassis size={212} leads ports={chassisPorts} />
            </div>
            <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
              Up {formatUptimeCompact(system?.uptime_secs ?? 0)}
            </span>
          </button>

          {/* Compact 3-Slot Summary Pill Bar */}
          <div className="u5-mono grid grid-cols-3 gap-1 rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)] px-2 py-1.5 text-center text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              className="transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
            >
              <span className="font-semibold text-[var(--u5-ink)]">
                {upIfacesCount}/{interfaces.length}
              </span>{" "}
              ifaces
            </button>
            <button
              type="button"
              onClick={() => onOpenDevices()}
              className="transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
            >
              <span className="font-semibold text-[var(--u5-ink)]">
                {onlineDevices.length}
              </span>{" "}
              online
            </button>
            <button
              type="button"
              onClick={onOpenGateways}
              className="transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
            >
              <span className="font-semibold text-[var(--u5-ink)]">
                {upGatewaysCount}/{gateways.length}
              </span>{" "}
              gw
            </button>
          </div>

          {/* Segmented Toggle: WAN | VPN */}
          <SegmentedControl
            ariaLabel="Gateway inspector view"
            className="w-full [&>button]:flex-1"
            value={sidebarTab}
            onChange={setSidebarTab}
            options={[
              { id: "wan", label: "WAN" },
              { id: "vpn", label: "VPN" },
            ]}
          />

          {/* Borderless Key-Value Details */}
          {sidebarTab === "wan" ? (
            <div className="flex flex-col text-[length:var(--u5-fs-sm)]">
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">
                  WAN IPv4
                </span>
                <span className="u5-mono truncate text-right font-medium text-[var(--u5-ink)]">
                  {system?.wan_ipv4 || "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">
                  IPv6 prefix
                </span>
                <span className="u5-mono truncate text-right text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink)]">
                  {system?.wan_ipv6_prefix || "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">
                  CPU / memory
                </span>
                <span className="u5-mono inline-flex items-center justify-end gap-1 whitespace-nowrap font-medium text-[var(--u5-ink)]">
                  <span className="inline-block w-[40px] text-right">
                    {system ? `${system.cpu_total_pct.toFixed(1)}%` : "—"}
                  </span>
                  <span className="text-[var(--u5-ink-3)]">·</span>
                  <span className="inline-block min-w-[92px] text-right">
                    {system
                      ? formatMemGbPair(system.mem_used_bytes, system.mem_total_bytes)
                      : "—"}
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">
                  Load avg
                </span>
                <span className="u5-mono whitespace-nowrap font-medium text-[var(--u5-ink)]">
                  {system
                    ? `${system.load_1m.toFixed(2)} · ${system.load_5m.toFixed(2)} · ${system.load_15m.toFixed(2)}`
                    : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 py-[3px]">
                <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">
                  VPN tunnel
                </span>
                <button
                  type="button"
                  onClick={onOpenGateways}
                  className="u5-mono truncate whitespace-nowrap font-medium text-[var(--u5-blue)] hover:underline cursor-pointer"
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
            <div className="flex flex-col text-[length:var(--u5-fs-sm)]">
              {vpnInterfaces.length === 0 ? (
                <div className="py-2 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                  No WireGuard or Tailscale tunnels reported.
                </div>
              ) : (
                vpnInterfaces.map((iface) => (
                  <button
                    key={iface.iface}
                    type="button"
                    onClick={() => onOpenInterface(iface.iface)}
                    className="flex items-center justify-between gap-2 py-[3.5px] text-left transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--u5-ink-2)]">
                      <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                      <span className="truncate font-medium text-[var(--u5-ink)]">
                        {iface.label}
                      </span>
                      <span className="u5-mono text-[10px] text-[var(--u5-ink-3)]">
                        {iface.iface}
                      </span>
                    </span>
                    <span className="u5-mono inline-grid shrink-0 grid-cols-[58px_58px] gap-1 text-right whitespace-nowrap text-[length:var(--u5-fs-xs)]">
                      <span className="text-[var(--rate-up)]">
                        ↑ {formatBpsCompact(iface.tx_bps)}
                      </span>
                      <span className="text-[var(--rate-down)]">
                        ↓ {formatBpsCompact(iface.rx_bps)}
                      </span>
                    </span>
                  </button>
                ))
              )}
              {hello && (
                <div className="mt-1 flex items-center justify-between gap-3 border-t border-[var(--u5-hairline)] pt-2 text-[length:var(--u5-fs-xs)]">
                  <span className="text-[var(--u5-ink-3)]">System</span>
                  <span className="u5-mono truncate text-[var(--u5-ink-2)]">
                    {hello.os_version}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Subtle Hairline Divider -> WAN / ISP Section */}
        <section className="flex flex-col gap-2 border-t border-[var(--u5-hairline)] pt-3.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Globe size={15} strokeWidth={1.8} className="shrink-0 text-[var(--u5-ink-2)]" />
              <span className="text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)]">
                WAN · {wanIface?.iface ?? "pppoe0"}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              className="text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-blue)] hover:underline cursor-pointer"
            >
              Details
            </button>
          </div>

          <div className="flex flex-col text-[length:var(--u5-fs-sm)]">
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">Session traffic</span>
              <span className="u5-mono whitespace-nowrap font-medium text-[var(--u5-ink)]">
                {formatGb(wanSessionTotal)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">Live rate</span>
              <span className="u5-mono inline-grid grid-cols-[88px_88px] gap-1 text-right whitespace-nowrap font-medium">
                <span className="text-[var(--rate-up)]">
                  ↑ {formatBps(wanIface?.tx_bps ?? 0)}
                </span>
                <span className="text-[var(--rate-down)]">
                  ↓ {formatBps(wanIface?.rx_bps ?? 0)}
                </span>
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 py-0.5">
              <span className="shrink-0 whitespace-nowrap text-[var(--u5-ink-2)]">Peak bandwidth</span>
              <span className="u5-mono whitespace-nowrap text-[var(--u5-ink-2)]">
                ↓ {formatBps(wanPeaks.rx)}
              </span>
            </div>
          </div>

          {/* 24-Segment Green Health Bar */}
          <div className="flex flex-col gap-1.5 pt-0.5">
            <div className="flex items-center justify-between text-[length:var(--u5-fs-xs)]">
              <span className="text-[var(--u5-ink-2)]">
                Line health{" "}
                <span
                  className="u5-mono font-semibold"
                  style={{
                    color:
                      healthPct >= 95
                        ? "var(--u5-ok)"
                        : healthPct >= 75
                          ? "var(--u5-warn)"
                          : "var(--u5-bad)",
                  }}
                >
                  {healthPct.toFixed(2)}%
                </span>
              </span>
              <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Loss {wanLossPct.toFixed(1)}%
              </span>
            </div>
            <LineHealthBar segments={healthSegments} />
          </div>

          {/* Horizontal 5-Icon Latency Strip (Exact HomeLab OS VendorLatencyGrid) */}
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
                  ? "text-[var(--u5-bad)]"
                  : gw.status === "degraded" || gw.rtt_ms >= 180
                    ? "text-[var(--u5-warn)]"
                    : "text-[var(--u5-ok)]";
                return (
                  <button
                    key={`${gw.source}-${gw.name}`}
                    type="button"
                    onClick={onOpenGateways}
                    title={`${gw.name}${gw.target ? ` (${gw.target})` : ""}: ${isDown ? "Down" : `${gw.rtt_ms.toFixed(1)} ms · ${gw.loss_pct.toFixed(1)}% loss`}`}
                    className="flex flex-col items-center justify-center gap-1 rounded-[var(--u5-r-xs)] py-0.5 transition-colors hover:bg-[var(--u5-hover)] cursor-pointer"
                  >
                    <div className="flex h-[18px] items-center justify-center">
                      <GatewayVendorIcon name={gw.name} source={gw.source} size={16} />
                    </div>
                    <span
                      className={`u5-mono whitespace-nowrap text-[length:var(--u5-fs-xs)] font-medium leading-none ${toneCls}`}
                    >
                      {msText}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Bottom Left Compact 2-Col Routing / Gateways Grid (matches HomeLab OS Autopilot slot) */}
        <section className="flex flex-col gap-2 border-t border-[var(--u5-hairline)] pt-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)]">
              Gateways &amp; Probes
            </span>
            <button
              type="button"
              onClick={onOpenGateways}
              className="text-[length:var(--u5-fs-sm)] text-[var(--u5-blue)] hover:underline cursor-pointer"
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
                <button
                  key={`${gw.source}-${gw.name}`}
                  type="button"
                  onClick={onOpenGateways}
                  className="-mx-1.5 flex h-7 min-w-0 items-center justify-between gap-1.5 rounded-[var(--u5-r-xs)] px-1.5 text-left text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink)] transition hover:bg-[var(--u5-hover)] cursor-pointer"
                  title={`${gw.name} · ${gw.status === "down" ? "Down" : formatRtt(gw.rtt_ms)}`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <StatusDot tone={tone} size="xs" />
                    <span className="truncate text-[12px]">
                      {gw.name.replace(/^WAN_/i, "WAN ").replace(/_/g, " ")}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Compact Noise_IK Transport Security Section */}
        {transport && (
          <section className="flex flex-col gap-1.5 border-t border-[var(--u5-hairline)] pt-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {agentConnected && transport.encrypted ? (
                  <Lock size={13} strokeWidth={2} className="shrink-0 text-[var(--u5-ok)]" />
                ) : (
                  <ShieldAlert size={13} strokeWidth={2} className="shrink-0 text-[var(--u5-ink-3)]" />
                )}
                <span className="text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)]">
                  Agent Transport
                </span>
              </div>
              <button
                type="button"
                onClick={onOpenSettings}
                className="text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-blue)] hover:underline cursor-pointer"
                title={`Manage Paired Devices (${transport.protocol})`}
              >
                Manage
              </button>
            </div>

            <div className="flex flex-col text-[length:var(--u5-fs-xs)]">
              <div className="flex items-center justify-between gap-2 py-[2px]">
                <span className="text-[var(--u5-ink-3)]">Protocol</span>
                <span
                  className="u5-mono font-medium"
                  style={{
                    color:
                      agentConnected && transport.encrypted
                        ? "var(--u5-ok)"
                        : "var(--u5-ink-3)",
                  }}
                  title={transport.protocol}
                >
                  {agentConnected && transport.encrypted ? "Noise_IK" : "Waiting"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 py-[2px]">
                <span className="text-[var(--u5-ink-3)]">Server key</span>
                <button
                  type="button"
                  onClick={handleCopyServerPubkey}
                  title={`Copy server pubkey (${transport.server_pubkey})`}
                  className="u5-mono inline-flex items-center gap-1 text-[var(--u5-ink-2)] transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
                >
                  <span>{copiedServerKey ? "Copied pubkey" : transport.server_fingerprint}</span>
                  {copiedServerKey ? (
                    <Check size={11} className="text-[var(--u5-ok)]" />
                  ) : (
                    <Copy size={10.5} className="opacity-65" />
                  )}
                </button>
              </div>
              {transport.active_agent_fingerprint && (
                <div className="flex items-center justify-between gap-2 py-[2px]">
                  <span className="text-[var(--u5-ink-3)]">Agent key</span>
                  <span
                    className="u5-mono text-[var(--u5-ink-2)]"
                    title={transport.active_agent_pubkey}
                  >
                    {transport.active_agent_fingerprint}
                  </span>
                </div>
              )}
              {(transport.pending_agents?.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-col gap-1 rounded-[var(--u5-r-xs)] bg-[var(--u5-blue-soft)] px-2 py-1.5">
                  {transport.pending_agents!.map((pending) => (
                    <div
                      key={pending.pubkey}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="u5-mono truncate text-[var(--u5-ink)]">
                        {pending.hostname ?? "Agent"} · {pending.fingerprint.slice(0, 9)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void onAdoptAgent(pending.pubkey, pending.hostname)}
                        className="shrink-0 rounded-full bg-[var(--u5-blue)] px-2 py-0.5 text-[10px] font-semibold text-white transition hover:bg-[var(--u5-blue-hover)] cursor-pointer"
                      >
                        Adopt
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </aside>

      {/* ==================== RIGHT MAIN CANVAS (Flat, Hairline Dividers, Zero Heavy Boxes) ==================== */}
      <div className="u5-pane-scroll flex min-h-0 min-w-0 flex-col justify-start gap-6 bg-[var(--u5-canvas)] px-5 py-4 lg:gap-7 lg:px-7 lg:py-5">
        {/* HERO: Live Internet Throughput Mirrored Vertical Bar Histogram */}
        <section className="flex flex-col gap-2">
          {/* Row 1: Title + Total + Stable Controls (no content-dependent flex-wrap jitter) */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3 whitespace-nowrap">
              <span className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
                Live internet throughput
              </span>
              <span className="u5-mono text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
                Total{" "}
                <strong className="inline-block min-w-[54px] font-medium text-[var(--u5-ink)]">
                  {formatGb(activeSessionTotal)}
                </strong>
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {/* Compact Interface Selector */}
              {interfaces.length > 0 && (
                <select
                  aria-label="Select throughput interface"
                  value={activeChartIface?.iface ?? "pppoe0"}
                  onChange={(e) => onSelectIface(e.target.value)}
                  className="u5-mono h-[28px] w-[122px] shrink-0 rounded-[var(--u5-r-ctrl)] border border-[var(--u5-ctrl-line)] bg-[var(--u5-pill-track)] px-2 text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink)] outline-none transition hover:border-[var(--u5-border-strong)] focus:border-[var(--u5-blue)] cursor-pointer"
                >
                  {interfaces.map((i) => (
                    <option key={i.iface} value={i.iface}>
                      {i.label} ({i.iface})
                    </option>
                  ))}
                </select>
              )}

              {/* Range Selector: 2m | 15m | 1h | 6h | 24h */}
              <SegmentedControl
                ariaLabel="Throughput time range"
                options={RANGE_OPTIONS}
                value={range}
                onChange={onChangeRange}
              />
            </div>
          </div>

          {/* Row 2: Dedicated Fixed-Width Live Rates & Peak Summary (zero horizontal/vertical shift) */}
          <div className="u5-mono flex items-center justify-between gap-3 whitespace-nowrap">
            <div className="inline-grid grid-cols-[98px_98px] gap-2 text-[length:var(--u5-fs-sm)] font-medium">
              <span className="text-[var(--rate-up)]">
                ↑ {formatBps(activeChartIface?.tx_bps ?? 0)}
              </span>
              <span className="text-[var(--rate-down)]">
                ↓ {formatBps(activeChartIface?.rx_bps ?? 0)}
              </span>
            </div>

            <span className="hidden text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)] sm:inline-flex sm:items-center sm:gap-1">
              <span>Peak</span>
              <span className="inline-block w-[88px] text-right">
                ↑ {formatBps(chartPeaks.tx)}
              </span>
              <span>/</span>
              <span className="inline-block w-[88px] text-right">
                ↓ {formatBps(chartPeaks.rx)}
              </span>
            </span>
          </div>

          <div className="u5-swap h-[244px] shrink-0" aria-busy={historyLoading}>
            <DualBarChart
              data={chartSeries}
              windowMs={RANGE_WINDOW_MS[range]}
              maxGapMs={SYSTEM_RANGE_MAX_GAP_MS[range]}
              height={244}
              includeSeconds={range === "2m"}
            />
          </div>
        </section>

        {/* MIDDLE SHELF: Active Clients Horizontal Visual Device Row */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-3)]">
              Active clients ({onlineDevices.length})
            </span>
            <button
              type="button"
              onClick={() => onOpenDevices()}
              className="text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-blue)] hover:underline cursor-pointer"
            >
              All {devices.length} clients ›
            </button>
          </div>

          {activeClientTiles.length === 0 ? (
            <div className="py-4 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
              Discovering active clients…
            </div>
          ) : (
            <div className="u5-active-strip">
              {activeClientTiles.map((dev) => {
                const displayName = middleEllipsis(friendlyHostname(dev.hostname), 15);
                const rxBps = dev.rx_bps || 0;
                const txBps = dev.tx_bps || 0;
                const isTransferring = dev.status === "online" && rxBps + txBps >= 128;
                const idleLabel = dev.ipv4s[0]
                  ? `${dev.iface_label} · ${dev.ipv4s[0].replace(/^192\.168\./, ".")}`
                  : dev.iface_label;
                return (
                  <button
                    key={dev.mac}
                    type="button"
                    onClick={() => onSelectDevice(dev)}
                    className="group flex min-w-0 flex-col items-center gap-1 text-center cursor-pointer"
                    title={`${dev.hostname ?? dev.mac} (${dev.iface_label} · ${dev.ipv4s[0] ?? dev.mac})`}
                  >
                    <div className="flex h-11 w-11 items-center justify-center rounded-[var(--u5-r-ctrl)] bg-[var(--u5-subtle)] p-1.5 transition-transform group-hover:scale-105">
                      <HardwareGlyph
                        kind={inferDeviceKind(dev)}
                        size="sm"
                        dim={dev.status !== "online"}
                      />
                    </div>
                    <span className="max-w-full truncate text-[length:var(--u5-fs-sm)] text-[var(--u5-ink)]">
                      {displayName}
                    </span>
                    {isTransferring ? (
                      <span className="u5-mono max-w-full truncate whitespace-nowrap text-[length:var(--u5-fs-xs)]">
                        {rxBps >= txBps ? (
                          <span className="text-[var(--rate-down)]">
                            ↓ {formatClientRateCompact(rxBps)}
                          </span>
                        ) : (
                          <span className="text-[var(--rate-up)]">
                            ↑ {formatClientRateCompact(txBps)}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="u5-mono max-w-full truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                        {idleLabel}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* BOTTOM 2-COLUMN FLAT SUMMARY (Hairline Divider, Zero Heavy Box Borders) */}
        <section className="grid grid-cols-1 items-start gap-x-8 gap-y-6 border-t border-[var(--u5-hairline)] pt-4 lg:grid-cols-12">
          {/* Left Column: Interfaces & Links */}
          <div className="flex min-w-0 flex-col gap-2 lg:col-span-7">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
                  Interfaces &amp; links
                </span>
                <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                  {upIfacesCount}/{interfaces.length} up
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
                className="text-[length:var(--u5-fs-sm)] text-[var(--u5-blue)] hover:underline cursor-pointer"
              >
                All interfaces
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="u5-table">
                <colgroup>
                  <col style={{ width: "30%" }} />
                  <col style={{ width: "20%" }} />
                  <col style={{ width: "40%" }} />
                  <col style={{ width: "10%" }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>Interface</th>
                    <th>Activity</th>
                    <th className="text-right">Live rate</th>
                    <th className="text-right">Link</th>
                  </tr>
                </thead>
                <tbody>
                  {interfaces.map((iface) => {
                    const spark = ifaceSparklines.get(iface.iface);
                    return (
                      <tr
                        key={iface.iface}
                        onClick={() => onOpenInterface(iface.iface)}
                        className="clickable"
                      >
                        <td className="!py-2">
                          <div className="flex items-center gap-2">
                            <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                            <span className="font-medium text-[var(--u5-ink)]">
                              {iface.label}
                            </span>
                            <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                              {iface.iface}
                            </span>
                          </div>
                        </td>
                        <td className="!py-2">
                          <MiniSparkline
                            values={spark?.rx ?? []}
                            upValues={spark?.tx ?? []}
                            width={68}
                            height={20}
                          />
                        </td>
                        <td className="u5-mono !py-2 text-right whitespace-nowrap">
                          <span className="inline-grid grid-cols-[84px_84px] gap-2 text-right">
                            <span className="text-[var(--rate-up)]">
                              ↑ {formatBps(iface.tx_bps)}
                            </span>
                            <span className="text-[var(--rate-down)]">
                              ↓ {formatBps(iface.rx_bps)}
                            </span>
                          </span>
                        </td>
                        <td className="u5-mono !py-2 text-right">
                          <span
                            className={
                              iface.link_up
                                ? "font-medium text-[var(--u5-ok)]"
                                : "font-medium text-[var(--u5-bad)]"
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

          {/* Right Column: Subnets / Zones & Gateways (Exact HomeLab OS Zones Typography) */}
          <div className="flex min-w-0 flex-col gap-5 lg:col-span-5">
            {/* Zones Big Tabular Counts */}
            <div className="flex flex-col gap-2.5">
              <div className="flex min-h-7 items-center justify-between gap-2">
                <span className="text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
                  Zones &amp; subnets
                </span>
                <button
                  type="button"
                  onClick={() => onOpenDevices()}
                  className="text-[length:var(--u5-fs-sm)] text-[var(--u5-blue)] hover:underline cursor-pointer"
                >
                  View clients
                </button>
              </div>

              <div className="grid grid-cols-3 gap-x-4 gap-y-3 pt-0.5 sm:grid-cols-5 lg:grid-cols-3">
                {zoneCounts.slice(0, 6).map(([zone, counts]) => {
                  const toneCls =
                    zone === "IoT"
                      ? "text-[var(--u5-blue)]"
                      : zone === "NAS"
                        ? "text-[var(--u5-cyan)]"
                        : zone === "PRXMX"
                          ? "text-[var(--u5-ok)]"
                          : "text-[var(--u5-ink)]";
                  return (
                    <button
                      key={zone}
                      type="button"
                      onClick={() => onOpenDevices(zone)}
                      className="min-w-0 text-left transition-opacity hover:opacity-80 cursor-pointer"
                    >
                      <div className="truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                        {zone}
                      </div>
                      <div
                        className={`u5-mono mt-0.5 text-[18px] font-semibold leading-tight ${toneCls}`}
                      >
                        {counts.online}
                        {counts.total > counts.online && (
                          <span className="ml-1 text-[11px] font-normal text-[var(--u5-ink-3)]">
                            /{counts.total}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="u5-mono truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                {hello ? `${hello.cpu_model} · ${hello.cpu_cores} cores` : "OPNsense Firewall"}
              </div>
            </div>

            {/* VPN & WAN Gateways Flat Summary */}
            <div className="flex flex-col gap-2 border-t border-[var(--u5-hairline)] pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
                  Gateways &amp; VPN
                </span>
                <button
                  type="button"
                  onClick={onOpenGateways}
                  className="text-[length:var(--u5-fs-sm)] text-[var(--u5-blue)] hover:underline cursor-pointer"
                >
                  All gateways
                </button>
              </div>

              <div className="flex flex-col divide-y divide-[var(--u5-hairline)]">
                {gateways.map((gw) => {
                  const isDown = gw.status === "down";
                  const tone = isDown ? "bad" : gw.status === "degraded" ? "warn" : "ok";
                  return (
                    <button
                      key={`${gw.source}-${gw.name}`}
                      type="button"
                      onClick={onOpenGateways}
                      className="flex items-center justify-between gap-3 py-2 text-left transition-colors hover:bg-[var(--u5-hover)]/60 cursor-pointer"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <GatewayVendorIcon name={gw.name} source={gw.source} size={15} />
                        <div className="min-w-0">
                          <div className="truncate text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink)]">
                            {gw.name}
                          </div>
                          <div className="u5-mono truncate text-[10px] text-[var(--u5-ink-3)]">
                            {gw.source === "dpinger"
                              ? "dpinger"
                              : gw.target ?? "TCP probe"}
                          </div>
                        </div>
                      </div>

                      <div className="u5-mono flex shrink-0 items-center gap-2.5 whitespace-nowrap text-right">
                        <span
                          className="inline-block min-w-[56px] text-right text-[length:var(--u5-fs-sm)] font-medium"
                          style={{
                            color: isDown
                              ? "var(--u5-bad)"
                              : gw.status === "degraded"
                                ? "var(--u5-warn)"
                                : "var(--u5-ink)",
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
                  <div className="flex items-center gap-2 py-3 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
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
