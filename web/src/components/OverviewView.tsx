import { useMemo } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Clock,
  Cpu,
  Gauge,
  MemoryStick,
} from "lucide-react";
import {
  formatBps,
  formatBpsParts,
  formatBytes,
  formatPps,
  formatRtt,
  formatUptime,
} from "../format";
import type {
  DeviceInfo,
  GatewayStatus,
  HelloPayload,
  HistoryPoint,
  InterfaceRate,
  SystemSnapshot,
} from "../types";
import { MiniSparkline, ThroughputChart } from "./ui/Charts";
import {
  DeviceVendorBadge,
  GatewayChassisIcon,
  GatewayVendorIcon,
  StatusDot,
  VlanPill,
} from "./ui/Primitives";

interface OverviewViewProps {
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  interfaces: InterfaceRate[];
  gateways: GatewayStatus[];
  devices: DeviceInfo[];
  liveHistory: HistoryPoint[];
  onOpenInterface: (iface: string) => void;
  onOpenGateways: () => void;
  onOpenDevices: () => void;
  onSelectDevice: (device: DeviceInfo) => void;
}

export function OverviewView({
  hello,
  system,
  interfaces,
  gateways,
  devices,
  liveHistory,
  onOpenInterface,
  onOpenGateways,
  onOpenDevices,
  onSelectDevice,
}: OverviewViewProps) {
  const wanIface = useMemo(() => {
    return (
      interfaces.find((i) => i.label.toUpperCase() === "WAN") ??
      interfaces.find((i) => i.iface === "pppoe0") ??
      interfaces[0] ??
      null
    );
  }, [interfaces]);

  const wanSeries = useMemo(() => {
    if (!wanIface) return [];
    return liveHistory.map((pt) => {
      const hit = pt.interfaces.find((i) => i.iface === wanIface.iface);
      return {
        ts: pt.ts_unix_ms,
        rx: hit?.rx_bps ?? 0,
        tx: hit?.tx_bps ?? 0,
      };
    });
  }, [liveHistory, wanIface]);

  const wanPeaks = useMemo(() => {
    let rx = 0;
    let tx = 0;
    for (const p of wanSeries) {
      if (p.rx > rx) rx = p.rx;
      if (p.tx > tx) tx = p.tx;
    }
    return { rx, tx };
  }, [wanSeries]);

  const ifaceSparklines = useMemo(() => {
    const map = new Map<string, { rx: number[]; tx: number[] }>();
    for (const iface of interfaces) {
      map.set(iface.iface, { rx: [], tx: [] });
    }
    const recent = liveHistory.slice(-36);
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

  const deviceSummary = useMemo(() => {
    const online = devices.filter((d) => d.status === "online");
    const stale = devices.length - online.length;
    const byVlan = new Map<string, number>();
    for (const d of devices) {
      byVlan.set(d.iface_label, (byVlan.get(d.iface_label) ?? 0) + 1);
    }
    const vlanCounts = Array.from(byVlan.entries()).sort((a, b) => b[1] - a[1]);
    return {
      onlineCount: online.length,
      staleCount: stale,
      vlanCounts,
      preview: [...online, ...devices.filter((d) => d.status !== "online")].slice(0, 6),
    };
  }, [devices]);

  const rxParts = formatBpsParts(wanIface?.rx_bps ?? 0);
  const txParts = formatBpsParts(wanIface?.tx_bps ?? 0);

  // System metrics
  const cores = hello?.cpu_cores ?? 4;
  const cpuTotal = system?.cpu_total_pct ?? 0;
  const cpuUser = system?.cpu_user_pct ?? 0;
  const cpuSys = system?.cpu_sys_pct ?? 0;
  const cpuIntr = system?.cpu_intr_pct ?? 0;
  const cpuNice = system?.cpu_nice_pct ?? 0;

  const memTotal = system?.mem_total_bytes ?? hello?.total_mem_bytes ?? 0;
  const memUsed = system?.mem_used_bytes ?? 0;
  const memActive = system?.mem_active_bytes ?? 0;
  const memWired = system?.mem_wired_bytes ?? 0;
  const memInactive = system?.mem_inactive_bytes ?? 0;
  const memFree = system?.mem_free_bytes ?? 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;

  const load1 = system?.load_1m ?? 0;
  const load5 = system?.load_5m ?? 0;
  const load15 = system?.load_15m ?? 0;
  const loadPerCore = load1 / Math.max(cores, 1);
  const loadRatio = Math.min(loadPerCore * 100, 100);
  const loadTone = loadPerCore > 0.85 ? "bad" : loadPerCore > 0.5 ? "warn" : "ok";
  const loadLabel = loadPerCore > 0.85 ? "High" : loadPerCore > 0.5 ? "Moderate" : "Nominal";

  const cpuModelShort = hello?.cpu_model
    ? hello.cpu_model.replace(/\(R\)|\(TM\)|CPU/gi, "").replace(/\s+/g, " ").trim()
    : "OPNsense Gateway";

  return (
    <div className="flex flex-col gap-5">
      {/* ==================== UNIFI GATEWAY / WAN HERO CARD ==================== */}
      <section className="ui-panel ui-panel-glass overflow-hidden">
        <div className="grid grid-cols-1 divide-y divide-[var(--u5-hairline)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left Gateway Identity & Live WAN Readout */}
          <div className="flex flex-col justify-between gap-4 p-4 sm:p-5 lg:col-span-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <GatewayChassisIcon />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
                      OPNsense
                    </h1>
                    <span className="u5-badge u5-mono bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]">
                      {cpuModelShort}
                    </span>
                  </div>
                  <div className="u5-mono mt-0.5 truncate text-[11px] text-[var(--u5-ink-3)]">
                    {hello ? `${hello.hostname} · ${hello.os_version}` : "Waiting for agent…"}
                  </div>
                </div>
              </div>
            </div>

            {/* Live WAN Speeds */}
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-[var(--u5-r-sm)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/55 px-3 py-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--u5-ink-2)]">
                  <ArrowDown size={13} className="text-[var(--rate-down)]" />
                  <span>WAN Download</span>
                </div>
                <div className="u5-mono mt-1 flex items-baseline gap-1">
                  <span className="text-[22px] font-semibold leading-none tracking-tight text-[var(--u5-ink)]">
                    {rxParts.value}
                  </span>
                  <span className="text-[11px] font-medium text-[var(--u5-ink-3)]">
                    {rxParts.unit}
                  </span>
                </div>
                {wanIface && (
                  <div className="u5-mono mt-1 text-[10px] text-[var(--u5-ink-3)]">
                    {formatPps(wanIface.rx_pps)} · {formatBytes(wanIface.rx_bytes_total)}
                  </div>
                )}
              </div>

              <div className="rounded-[var(--u5-r-sm)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/55 px-3 py-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--u5-ink-2)]">
                  <ArrowUp size={13} className="text-[var(--rate-up)]" />
                  <span>WAN Upload</span>
                </div>
                <div className="u5-mono mt-1 flex items-baseline gap-1">
                  <span className="text-[22px] font-semibold leading-none tracking-tight text-[var(--u5-ink)]">
                    {txParts.value}
                  </span>
                  <span className="text-[11px] font-medium text-[var(--u5-ink-3)]">
                    {txParts.unit}
                  </span>
                </div>
                {wanIface && (
                  <div className="u5-mono mt-1 text-[10px] text-[var(--u5-ink-3)]">
                    {formatPps(wanIface.tx_pps)} · {formatBytes(wanIface.tx_bytes_total)}
                  </div>
                )}
              </div>
            </div>

            {/* WAN Link Metadata Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--u5-hairline)] pt-3 text-[12px]">
              <div className="flex items-center gap-2">
                <StatusDot tone={wanIface?.link_up ? "ok" : "bad"} size="xs" />
                <span className="font-medium text-[var(--u5-ink)]">
                  {wanIface ? `${wanIface.label} (${wanIface.iface})` : "WAN"}
                </span>
              </div>
              <span className="u5-mono inline-flex items-center gap-1 text-[11px] text-[var(--u5-ink-3)]">
                <Clock size={12} />
                Uptime {formatUptime(system?.uptime_secs ?? 0)}
              </span>
            </div>
          </div>

          {/* Right Live Dual-Area WAN Chart */}
          <div className="flex flex-col justify-between p-4 sm:p-5 lg:col-span-8">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <span className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
                  WAN Live Throughput
                </span>
                <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">2m live</span>
              </div>
              <div className="u5-mono flex flex-wrap items-center gap-3 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-[var(--u5-ink-2)]">
                  <span className="h-2 w-2 rounded-full bg-[var(--rate-down)]" />
                  Peak ↓ <strong className="font-medium text-[var(--u5-ink)]">{formatBps(wanPeaks.rx)}</strong>
                </span>
                <span className="inline-flex items-center gap-1.5 text-[var(--u5-ink-2)]">
                  <span className="h-2 w-2 rounded-full bg-[var(--rate-up)]" />
                  Peak ↑ <strong className="font-medium text-[var(--u5-ink)]">{formatBps(wanPeaks.tx)}</strong>
                </span>
                {wanIface && (
                  <button
                    type="button"
                    onClick={() => onOpenInterface(wanIface.iface)}
                    className="font-sans text-[12px] font-medium text-[var(--u5-blue)] hover:underline"
                  >
                    History →
                  </button>
                )}
              </div>
            </div>

            <ThroughputChart data={wanSeries} height={192} includeSeconds />
          </div>
        </div>

        {/* Gateway Health Pills Strip */}
        {gateways.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/45 px-4 py-2.5 sm:px-5">
            <div className="flex flex-wrap items-center gap-2">
              {gateways.map((gw) => {
                const tone =
                  gw.status === "up" ? "ok" : gw.status === "degraded" ? "warn" : "bad";
                return (
                  <button
                    key={`${gw.source}-${gw.name}`}
                    type="button"
                    onClick={onOpenGateways}
                    className="inline-flex items-center gap-2 rounded-[var(--u5-r-sm)] border border-[var(--u5-hairline)] bg-[var(--u5-surface)] px-2.5 py-1.5 text-[12px] transition hover:border-[var(--u5-border-strong)] hover:bg-[var(--u5-hover)]"
                  >
                    <GatewayVendorIcon name={gw.name} source={gw.source} size={14} />
                    <span className="font-medium text-[var(--u5-ink)]">{gw.name}</span>
                    <StatusDot tone={tone} size="xs" />
                    <span
                      className="u5-mono text-[11px] font-medium"
                      style={{
                        color:
                          gw.status === "down"
                            ? "var(--u5-bad)"
                            : gw.status === "degraded"
                              ? "var(--u5-warn)"
                              : "var(--u5-ink-2)",
                      }}
                    >
                      {gw.status === "down" ? "Down" : formatRtt(gw.rtt_ms)}
                    </span>
                    {gw.loss_pct > 0 && (
                      <span className="u5-mono text-[10px] font-semibold text-[var(--u5-warn)]">
                        {gw.loss_pct.toFixed(0)}% loss
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={onOpenGateways}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--u5-blue)] hover:underline"
            >
              <span>Gateways</span>
              <ArrowRight size={13} />
            </button>
          </div>
        )}
      </section>

      {/* ==================== SYSTEM HEALTH STRIP ==================== */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* CPU Usage */}
        <div className="ui-panel flex flex-col justify-between gap-3 p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--u5-ink-2)]">
              <Cpu size={14} className="text-[var(--u5-blue)]" />
              <span>CPU</span>
            </div>
            <div className="u5-mono flex items-baseline gap-1.5">
              <span className="text-[20px] font-semibold leading-none text-[var(--u5-ink)]">
                {cpuTotal.toFixed(1)}%
              </span>
              <span className="text-[11px] text-[var(--u5-ink-3)]">{cores}c</span>
            </div>
          </div>

          <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--u5-subtle)]">
            <div
              style={{ width: `${Math.min(cpuUser, 100)}%`, backgroundColor: "var(--u5-blue)" }}
              className="transition-all duration-300"
              title={`User: ${cpuUser.toFixed(1)}%`}
            />
            <div
              style={{ width: `${Math.min(cpuSys, 100)}%`, backgroundColor: "var(--u5-warn)" }}
              className="transition-all duration-300"
              title={`Sys: ${cpuSys.toFixed(1)}%`}
            />
            <div
              style={{ width: `${Math.min(cpuIntr, 100)}%`, backgroundColor: "var(--u5-bad)" }}
              className="transition-all duration-300"
              title={`Intr: ${cpuIntr.toFixed(1)}%`}
            />
            <div
              style={{ width: `${Math.min(cpuNice, 100)}%`, backgroundColor: "var(--u5-purple)" }}
              className="transition-all duration-300"
              title={`Nice: ${cpuNice.toFixed(1)}%`}
            />
          </div>

          <div className="u5-mono flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--u5-ink-2)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-blue)]" />
              User {cpuUser.toFixed(1)}%
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-warn)]" />
              Sys {cpuSys.toFixed(1)}%
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-bad)]" />
              Intr {cpuIntr.toFixed(1)}%
            </span>
          </div>
        </div>

        {/* Load Average & Uptime */}
        <div className="ui-panel flex flex-col justify-between gap-3 p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--u5-ink-2)]">
              <Gauge size={14} className="text-[var(--u5-ok)]" />
              <span>Load Average</span>
            </div>
            <span
              className="u5-badge"
              style={{
                backgroundColor:
                  loadTone === "ok"
                    ? "var(--u5-ok-soft)"
                    : loadTone === "warn"
                      ? "var(--u5-warn-soft)"
                      : "var(--u5-bad-soft)",
                color:
                  loadTone === "ok"
                    ? "var(--u5-ok)"
                    : loadTone === "warn"
                      ? "var(--u5-warn)"
                      : "var(--u5-bad)",
              }}
            >
              {loadLabel}
            </span>
          </div>

          <div className="u5-mono grid grid-cols-3 gap-2">
            {[
              { label: "1m", val: load1 },
              { label: "5m", val: load5 },
              { label: "15m", val: load15 },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-[var(--u5-r-xs)] bg-[var(--u5-subtle)] px-2.5 py-1.5"
              >
                <div className="text-[10px] text-[var(--u5-ink-3)]">{item.label}</div>
                <div className="text-[15px] font-semibold text-[var(--u5-ink)]">
                  {item.val.toFixed(2)}
                </div>
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2.5 text-[11px] text-[var(--u5-ink-3)]">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--u5-subtle)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${loadRatio}%`,
                  backgroundColor:
                    loadTone === "ok"
                      ? "var(--u5-ok)"
                      : loadTone === "warn"
                        ? "var(--u5-warn)"
                        : "var(--u5-bad)",
                }}
              />
            </div>
            <span className="u5-mono shrink-0">Up {formatUptime(system?.uptime_secs ?? 0)}</span>
          </div>
        </div>

        {/* Memory */}
        <div className="ui-panel flex flex-col justify-between gap-3 p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--u5-ink-2)]">
              <MemoryStick size={14} className="text-[var(--u5-cyan)]" />
              <span>Memory</span>
            </div>
            <div className="u5-mono flex items-baseline gap-1.5">
              <span className="text-[20px] font-semibold leading-none text-[var(--u5-ink)]">
                {memPct.toFixed(0)}%
              </span>
              <span className="text-[11px] text-[var(--u5-ink-3)]">
                {formatBytes(memUsed)} / {formatBytes(memTotal)}
              </span>
            </div>
          </div>

          <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--u5-subtle)]">
            <div
              style={{
                width: `${memTotal > 0 ? Math.min((memActive / memTotal) * 100, 100) : 0}%`,
                backgroundColor: "var(--u5-cyan)",
              }}
              className="transition-all duration-300"
              title={`Active: ${formatBytes(memActive)}`}
            />
            <div
              style={{
                width: `${memTotal > 0 ? Math.min((memWired / memTotal) * 100, 100) : 0}%`,
                backgroundColor: "var(--u5-blue)",
              }}
              className="transition-all duration-300"
              title={`Wired: ${formatBytes(memWired)}`}
            />
            <div
              style={{
                width: `${memTotal > 0 ? Math.min((memInactive / memTotal) * 100, 100) : 0}%`,
                backgroundColor: "var(--u5-offline)",
              }}
              className="opacity-65 transition-all duration-300"
              title={`Inactive: ${formatBytes(memInactive)}`}
            />
          </div>

          <div className="u5-mono flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--u5-ink-2)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-cyan)]" />
              Act {formatBytes(memActive)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-blue)]" />
              Wir {formatBytes(memWired)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--u5-offline)] opacity-65" />
              Inact {formatBytes(memInactive)}
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--u5-ink-3)]">
              Free {formatBytes(memFree)}
            </span>
          </div>
        </div>
      </section>

      {/* ==================== INTERFACES GRID + ACTIVE DEVICES ==================== */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Interface Throughput Tiles */}
        <section className="flex flex-col gap-3 xl:col-span-8">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
                Interfaces
              </h2>
              <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                {interfaces.filter((i) => i.link_up).length}/{interfaces.length} up
              </span>
            </div>
            <button
              type="button"
              onClick={() => onOpenInterface(wanIface?.iface ?? "pppoe0")}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--u5-blue)] hover:underline"
            >
              <span>All interfaces</span>
              <ArrowRight size={13} />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {interfaces.map((iface) => {
              const spark = ifaceSparklines.get(iface.iface);
              return (
                <button
                  key={iface.iface}
                  type="button"
                  onClick={() => onOpenInterface(iface.iface)}
                  className="ui-panel flex flex-col gap-2.5 p-3.5 text-left transition hover:border-[var(--u5-border-strong)] hover:bg-[var(--u5-hover)]/60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                      <span className="truncate text-[13px] font-semibold text-[var(--u5-ink)]">
                        {iface.label}
                      </span>
                    </div>
                    <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                      {iface.iface}
                    </span>
                  </div>

                  <div className="flex items-end justify-between gap-2">
                    <div className="u5-mono flex flex-col gap-0.5 text-[12px]">
                      <span className="font-medium text-[var(--rate-down)]">
                        ↓ {formatBps(iface.rx_bps)}
                      </span>
                      <span className="font-medium text-[var(--rate-up)]">
                        ↑ {formatBps(iface.tx_bps)}
                      </span>
                    </div>
                    <MiniSparkline
                      values={spark?.rx ?? []}
                      upValues={spark?.tx ?? []}
                      width={76}
                      height={26}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Active Devices Quick Summary */}
        <section className="flex flex-col gap-3 xl:col-span-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
                Client Devices
              </h2>
              <span className="u5-badge u5-mono bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]">
                {deviceSummary.onlineCount} online
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenDevices}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--u5-blue)] hover:underline"
            >
              <span>View all</span>
              <ArrowRight size={13} />
            </button>
          </div>

          <div className="ui-panel flex flex-1 flex-col overflow-hidden">
            {/* VLAN Distribution Strip */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/40 px-3.5 py-2.5">
              {deviceSummary.vlanCounts.length === 0 ? (
                <span className="text-[12px] text-[var(--u5-ink-3)]">No devices discovered yet</span>
              ) : (
                deviceSummary.vlanCounts.map(([label, count]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={onOpenDevices}
                    className="inline-flex items-center gap-1.5 rounded-[var(--u5-r-xs)] border border-[var(--u5-hairline)] bg-[var(--u5-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--u5-ink-2)] transition hover:border-[var(--u5-border-strong)] hover:text-[var(--u5-ink)]"
                  >
                    <span>{label}</span>
                    <span className="u5-mono font-semibold text-[var(--u5-ink)]">{count}</span>
                  </button>
                ))
              )}
              {deviceSummary.staleCount > 0 && (
                <span className="u5-mono ml-auto text-[11px] text-[var(--u5-ink-3)]">
                  {deviceSummary.staleCount} stale
                </span>
              )}
            </div>

            {/* Preview Device Rows */}
            <div className="divide-y divide-[var(--u5-hairline)]">
              {deviceSummary.preview.map((dev) => (
                <button
                  key={dev.mac}
                  type="button"
                  onClick={() => onSelectDevice(dev)}
                  className="flex w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition hover:bg-[var(--u5-hover)]"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <DeviceVendorBadge
                      hostname={dev.hostname}
                      vendor={dev.vendor}
                      ifaceLabel={dev.iface_label}
                      online={dev.status === "online"}
                      size="sm"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px] font-medium text-[var(--u5-ink)]">
                          {dev.hostname ?? "Unknown host"}
                        </span>
                        <StatusDot tone={dev.status === "online" ? "ok" : "offline"} size="xs" />
                      </div>
                      <div className="u5-mono truncate text-[11px] text-[var(--u5-ink-3)]">
                        {dev.ipv4s[0] ?? dev.mac}
                      </div>
                    </div>
                  </div>
                  <VlanPill label={dev.iface_label} />
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
