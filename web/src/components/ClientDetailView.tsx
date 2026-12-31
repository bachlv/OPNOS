import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import {
  formatClientRateCompact,
  formatLeaseExact,
  formatLeaseExpiry,
  formatRelativeTime,
  formatTimestampExact,
  formatTrafficBytes,
  friendlyHostname,
} from "../format";
import type {
  ActiveConnection,
  ClientDetailTab,
  ClientHistoryRange,
  ClientHistoryResponse,
  DeviceInfo,
  DnsQueryEvent,
} from "../types";
import { ClientLivePanel } from "./ClientLivePanel";
import { HardwareGlyph, inferDeviceKind } from "./HardwareGlyph";
import {
  CLIENT_RANGE_MAX_GAP_MS,
  DualBarChart,
  RANGE_WINDOW_MS,
  type ThroughputPoint,
} from "./ui/Charts";
import {
  CopyButton,
  SegmentedControl,
  StatusDot,
  VlanPill,
} from "./ui/Primitives";

const CLIENT_RANGE_OPTIONS: ReadonlyArray<{
  id: ClientHistoryRange;
  label: string;
}> = [
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

interface ClientDetailViewProps {
  device: DeviceInfo;
  tab: ClientDetailTab;
  onChangeTab: (tab: ClientDetailTab) => void;
  paused: boolean;
  onBack: () => void;
  subscribeClientFlows: (cb: (flows: ActiveConnection[]) => void) => () => void;
  subscribeDnsEvents: (cb: (events: DnsQueryEvent[]) => void) => () => void;
}

export function ClientDetailView({
  device,
  tab,
  onChangeTab,
  paused,
  onBack,
  subscribeClientFlows,
  subscribeDnsEvents,
}: ClientDetailViewProps) {
  const [range, setRange] = useState<ClientHistoryRange>("15m");
  const [loading, setLoading] = useState(false);
  const [historyMap, setHistoryMap] = useState<
    Partial<Record<ClientHistoryRange, ClientHistoryResponse>>
  >({});

  const macRef = useRef(device.mac);
  macRef.current = device.mac;
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  // Reset cached per-client series when switching to a different client
  useEffect(() => {
    setHistoryMap({});
  }, [device.mac]);

  // Escape key returns to /clients list (matching HomeLab OS)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  const fetchHistory = useCallback(
    async (targetMac: string, targetRange: ClientHistoryRange, showBusy: boolean) => {
      if (showBusy) setLoading(true);
      try {
        const res = await fetch(
          `/api/devices/${encodeURIComponent(targetMac)}/history?range=${targetRange}`,
        );
        if (!res.ok) return;
        const data: ClientHistoryResponse = await res.json();
        if (macRef.current.toLowerCase() === targetMac.toLowerCase()) {
          setHistoryMap((prev) => ({ ...prev, [targetRange]: data }));
        }
      } catch {
        // transient fetch failure
      } finally {
        if (
          macRef.current.toLowerCase() === targetMac.toLowerCase() &&
          rangeRef.current === targetRange
        ) {
          setLoading(false);
        }
      }
    },
    [],
  );

  // Fetch immediately on mac / range change (when on Overview tab), then poll gently
  useEffect(() => {
    if (tab !== "overview") return;
    const hasCached = Boolean(historyMap[range]);
    void fetchHistory(device.mac, range, !hasCached);

    const periodMs = range === "15m" ? 2_500 : range === "1h" ? 10_000 : 20_000;
    const id = window.setInterval(() => {
      if (!pausedRef.current) {
        void fetchHistory(device.mac, range, false);
      }
    }, periodMs);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.mac, range, tab, fetchHistory]);

  const activeHistory = historyMap[range] ?? null;

  // Convert client history (bytes/sec) -> bits/sec for DualBarChart
  const chartData: ThroughputPoint[] = useMemo(() => {
    if (activeHistory && activeHistory.points.length > 0) {
      return activeHistory.points.map((pt) => ({
        ts: pt.ts,
        rx: Math.max(0, pt.rx_bps) * 8,
        tx: Math.max(0, pt.tx_bps) * 8,
      }));
    }
    // Fallback to live sparkline ring while initial history loads
    if (range === "15m" && (device.history_rx?.length || device.history_tx?.length)) {
      const rxArr = device.history_rx ?? [];
      const txArr = device.history_tx ?? [];
      const len = Math.max(rxArr.length, txArr.length);
      const now = Date.now();
      return Array.from({ length: len }, (_, i) => ({
        ts: now - (len - 1 - i) * 2_000,
        rx: Math.max(0, rxArr[i] ?? 0) * 8,
        tx: Math.max(0, txArr[i] ?? 0) * 8,
      }));
    }
    return [];
  }, [activeHistory, range, device.history_rx, device.history_tx]);

  const windowUpBytes =
    activeHistory?.total_tx_bytes ?? (range === "24h" ? device.total_tx_bytes : 0);
  const windowDownBytes =
    activeHistory?.total_rx_bytes ?? (range === "24h" ? device.total_rx_bytes : 0);

  const isOnline = device.status === "online";
  const displayName = device.hostname
    ? friendlyHostname(device.hostname)
    : device.ipv4s[0] ?? device.mac;

  return (
    <div className="flex flex-col gap-5">
      {/* Back link + Hero Header (matching HomeLab OS ClientDetailDesktopShell) */}
      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 inline-flex items-center gap-1.5 self-start rounded-[var(--u5-r-sm)] px-2 py-1 text-[length:var(--u5-fs-base)] font-medium text-[var(--u5-ink-2)] transition hover:bg-[var(--u5-hover)] hover:text-[var(--u5-ink)] cursor-pointer"
        >
          <ArrowLeft size={15} />
          <span>Back to clients</span>
        </button>

        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-center gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--u5-r-panel)] bg-[var(--u5-subtle)]">
              <HardwareGlyph
                kind={inferDeviceKind(device)}
                size="md"
                dim={!isOnline}
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-[length:var(--u5-fs-lg)] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
                  {displayName}
                </h1>
                <span
                  className="u5-badge"
                  style={{
                    backgroundColor: isOnline
                      ? "var(--u5-ok-soft)"
                      : "var(--u5-subtle)",
                    color: isOnline ? "var(--u5-ok)" : "var(--u5-ink-3)",
                  }}
                >
                  <StatusDot tone={isOnline ? "ok" : "offline"} size="xs" />
                  {isOnline ? "Online" : "Offline"}
                </span>
                <VlanPill label={device.iface_label} />
              </div>

              <div className="u5-mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                <span className="text-[var(--u5-blue)]">
                  {device.ipv4s[0] ?? device.ipv6s[0] ?? "—"}
                </span>
                <span>{device.mac}</span>
                {device.vendor && <span className="font-sans">{device.vendor}</span>}
                <span>{device.iface}</span>
              </div>
            </div>
          </div>

          {/* Desktop Fixed-Width Summary Stats (Zero Layout Shift) */}
          <div className="hidden shrink-0 items-center gap-5 lg:flex">
            <div className="text-right">
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Live Rate
              </div>
              <div className="u5-mono mt-0.5 inline-grid grid-cols-[68px_68px] gap-1.5 whitespace-nowrap text-[length:var(--u5-fs-base)] font-semibold">
                <span className="text-[var(--rate-up)]">
                  ↑ {formatClientRateCompact(device.tx_bps)}
                </span>
                <span className="text-[var(--rate-down)]">
                  ↓ {formatClientRateCompact(device.rx_bps)}
                </span>
              </div>
            </div>
            <div className="h-7 w-px bg-[var(--u5-hairline)]" />
            <div className="text-right">
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                24h Traffic
              </div>
              <div className="u5-mono mt-0.5 whitespace-nowrap text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
                <span className="text-[var(--u5-ink-2)]">
                  ↑ {formatTrafficBytes(device.total_tx_bytes)}
                </span>
                <span className="mx-1.5 text-[var(--u5-ink-3)]">/</span>
                <span>↓ {formatTrafficBytes(device.total_rx_bytes)}</span>
              </div>
            </div>
            <div className="h-7 w-px bg-[var(--u5-hairline)]" />
            <div className="min-w-[60px] text-right">
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                PF Flows
              </div>
              <div className="u5-mono mt-0.5 text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
                {device.active_flows}
              </div>
            </div>
          </div>
        </div>

        {/* Mobile Compact Stats Strip */}
        <div className="u5-m-card grid grid-cols-3 divide-x divide-[var(--u5-hairline)] py-2.5 text-center lg:hidden">
          <div className="px-2">
            <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">Live</div>
            <div className="u5-mono mt-0.5 flex flex-col text-[length:var(--u5-fs-xs)] font-medium leading-[1.3]">
              <span className="text-[var(--rate-up)]">
                ↑ {formatClientRateCompact(device.tx_bps)}
              </span>
              <span className="text-[var(--rate-down)]">
                ↓ {formatClientRateCompact(device.rx_bps)}
              </span>
            </div>
          </div>
          <div className="px-2">
            <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">24h Total</div>
            <div className="u5-mono mt-0.5 flex flex-col text-[length:var(--u5-fs-xs)] font-medium leading-[1.3] text-[var(--u5-ink)]">
              <span className="text-[var(--u5-ink-2)]">
                ↑ {formatTrafficBytes(device.total_tx_bytes)}
              </span>
              <span>↓ {formatTrafficBytes(device.total_rx_bytes)}</span>
            </div>
          </div>
          <div className="px-2">
            <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">PF Flows</div>
            <div className="u5-mono mt-1 text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              {device.active_flows}
            </div>
          </div>
        </div>
      </div>

      {/* Underline Tab Bar (Overview | Activity) — exact HomeLab OS style */}
      <div className="border-b border-[var(--u5-hairline)]">
        <div
          role="tablist"
          aria-label="Client detail view tabs"
          className="flex items-center gap-2"
        >
          {(
            [
              { id: "overview" as const, label: "Overview" },
              { id: "activity" as const, label: "Activity" },
            ] as const
          ).map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onChangeTab(t.id)}
                className={`relative inline-flex min-h-10 items-center gap-2 whitespace-nowrap px-3.5 py-2.5 text-[length:var(--u5-fs-base)] font-medium transition cursor-pointer ${
                  active
                    ? "text-[var(--u5-blue)]"
                    : "text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)]"
                }`}
              >
                {t.id === "activity" && (
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ${
                      isOnline ? "bg-[var(--u5-ok)]" : "bg-[var(--u5-offline)]"
                    }`}
                  />
                )}
                <span>{t.label}</span>
                {t.id === "activity" && device.active_flows > 0 && (
                  <span className="u5-mono rounded bg-[var(--u5-subtle)] px-1.5 py-0.5 text-[length:var(--u5-fs-xs)] font-normal text-[var(--u5-ink-3)]">
                    {device.active_flows}
                  </span>
                )}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-1.5 bottom-0 h-[2px] rounded-full bg-[var(--u5-blue)]"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {tab === "activity" ? (
        <ClientLivePanel
          device={device}
          subscribeClientFlows={subscribeClientFlows}
          subscribeDnsEvents={subscribeDnsEvents}
        />
      ) : (
        <>
          {/* Client Throughput Chart Card (Fixed Height, Zero Layout Shift) */}
      <section className="u5-m-card p-4 md:border md:border-[var(--u5-hairline)]">
        <div className="mb-3 flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              Throughput
            </span>
            <div className="u5-mono flex flex-wrap items-center gap-x-4 gap-y-1 whitespace-nowrap text-[length:var(--u5-fs-sm)]">
              <span className="text-[var(--rate-up)]">
                ↑{" "}
                <span className="inline-block min-w-[66px]">
                  {formatTrafficBytes(windowUpBytes)}
                </span>{" "}
                <span className="inline-block min-w-[56px] text-[var(--u5-ink-3)]">
                  ({formatClientRateCompact(device.tx_bps)})
                </span>
              </span>
              <span className="text-[var(--rate-down)]">
                ↓{" "}
                <span className="inline-block min-w-[66px]">
                  {formatTrafficBytes(windowDownBytes)}
                </span>{" "}
                <span className="inline-block min-w-[56px] text-[var(--u5-ink-3)]">
                  ({formatClientRateCompact(device.rx_bps)})
                </span>
              </span>
            </div>
          </div>

          <SegmentedControl
            ariaLabel="Client throughput time range"
            options={CLIENT_RANGE_OPTIONS}
            value={range}
            onChange={setRange}
          />
        </div>

        <div className="u5-swap h-[200px] shrink-0" aria-busy={loading}>
          <DualBarChart
            data={chartData}
            windowMs={RANGE_WINDOW_MS[range]}
            maxGapMs={CLIENT_RANGE_MAX_GAP_MS[range]}
            height={200}
            minScale={1_000}
            includeSeconds={range === "15m"}
            emptyText="No traffic recorded for this window yet"
          />
        </div>
      </section>

      {/* Client Details Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Identity & Network */}
        <section className="u5-m-card flex flex-col p-4 md:border md:border-[var(--u5-hairline)] lg:col-span-7">
          <h2 className="mb-2 text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
            Client Details
          </h2>
          <div className="divide-y divide-[var(--u5-hairline)]">
            <DetailRow
              label="Hostname"
              value={device.hostname ?? "Unknown"}
              copyValue={device.hostname}
            />
            <DetailRow label="Vendor (OUI)" value={device.vendor ?? "Unknown"} />
            <DetailRow
              label="MAC Address"
              value={device.mac}
              copyValue={device.mac}
              mono
            />
            <DetailRow
              label="Zone & Interface"
              value={
                <span className="inline-flex items-center gap-2">
                  <VlanPill label={device.iface_label} />
                  <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                    {device.iface}
                  </span>
                </span>
              }
            />
            <DetailRow
              label="DHCP Lease"
              value={
                device.lease_expiry_unix
                  ? `${formatLeaseExpiry(device.lease_expiry_unix)} (${formatLeaseExact(device.lease_expiry_unix)})`
                  : "Static / ARP"
              }
              mono
            />
            <DetailRow
              label="Active PF Flows"
              value={String(device.active_flows)}
              mono
            />
            <DetailRow
              label="First Seen"
              value={formatRelativeTime(device.first_seen_unix_ms)}
              title={formatTimestampExact(device.first_seen_unix_ms)}
              mono
            />
            <DetailRow
              label="Last Seen"
              value={formatRelativeTime(device.last_seen_unix_ms)}
              title={formatTimestampExact(device.last_seen_unix_ms)}
              mono
            />
          </div>
        </section>

        {/* IPv4 & IPv6 Addresses */}
        <section className="u5-m-card flex flex-col gap-4 p-4 md:border md:border-[var(--u5-hairline)] lg:col-span-5">
          <div>
            <h2 className="mb-2 text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              IPv4 Addresses ({device.ipv4s.length})
            </h2>
            <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
              {device.ipv4s.length === 0 ? (
                <div className="py-3 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                  No IPv4 address recorded
                </div>
              ) : (
                device.ipv4s.map((ip, idx) => (
                  <div
                    key={ip}
                    className="flex items-center justify-between gap-2 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="u5-mono text-[length:var(--u5-fs-base)] font-medium text-[var(--u5-blue)]">
                        {ip}
                      </span>
                      {idx === 0 && (
                        <span className="u5-badge bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]">
                          Primary
                        </span>
                      )}
                    </div>
                    <CopyButton value={ip} label={`Copy ${ip}`} />
                  </div>
                ))
              )}
            </div>
          </div>

          <div>
            <h2 className="mb-2 text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              IPv6 Addresses ({device.ipv6s.length})
            </h2>
            <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
              {device.ipv6s.length === 0 ? (
                <div className="py-3 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                  No IPv6 address recorded
                </div>
              ) : (
                device.ipv6s.map((ip) => {
                  const isLinkLocal = ip.toLowerCase().startsWith("fe80:");
                  return (
                    <div
                      key={ip}
                      className="flex items-center justify-between gap-2 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="u5-mono break-all text-[length:var(--u5-fs-sm)] text-[var(--u5-ink)]">
                          {ip}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--u5-ink-3)]">
                          {isLinkLocal ? "Link-Local" : "Global Unicast"}
                        </div>
                      </div>
                      <CopyButton value={ip} label={`Copy ${ip}`} />
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </section>
      </div>
        </>
      )}
    </div>
  );
}

function DetailRow({
  label,
  value,
  copyValue,
  title,
  mono = false,
}: {
  label: string;
  value: ReactNode;
  copyValue?: string;
  title?: string;
  mono?: boolean;
}) {
  return (
    <div className="flex min-h-[38px] items-center justify-between gap-3 py-2 text-[length:var(--u5-fs-sm)]">
      <span className="shrink-0 text-[var(--u5-ink-2)]">{label}</span>
      <div className="flex min-w-0 items-center justify-end gap-1.5">
        <span
          className={`truncate text-right font-medium text-[var(--u5-ink)] ${mono ? "u5-mono" : ""}`}
          title={title}
        >
          {value}
        </span>
        {copyValue && <CopyButton value={copyValue} label={`Copy ${label}`} />}
      </div>
    </div>
  );
}
