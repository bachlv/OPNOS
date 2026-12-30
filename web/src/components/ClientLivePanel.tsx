import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Pause, Play, Search, Trash2, X } from "lucide-react";
import { formatClientRateCompact, formatTrafficBytes } from "../format";
import type {
  ActiveConnection,
  ClientDnsResponse,
  ClientFlowsResponse,
  DeviceInfo,
  DnsQueryEvent,
  DnsResult,
} from "../types";
import { DomainGlyph } from "./DomainGlyph";

const MAX_UI_DNS_ROWS = 250;
const MAX_UI_FLOWS = 80;

type FlowSortKey = "bandwidth" | "total" | "recent";

const FLOW_SORT_OPTIONS: ReadonlyArray<{
  id: FlowSortKey;
  label: string;
  title: string;
}> = [
  { id: "bandwidth", label: "Bandwidth", title: "Sort by live bandwidth" },
  { id: "total", label: "Total", title: "Sort by total traffic" },
  { id: "recent", label: "Recent", title: "Sort by last activity" },
];

interface ClientLivePanelProps {
  device: DeviceInfo;
  subscribeClientFlows: (cb: (flows: ActiveConnection[]) => void) => () => void;
  subscribeDnsEvents: (cb: (events: DnsQueryEvent[]) => void) => () => void;
}

function fmtDnsTime(tsUnix: number): string {
  if (!tsUnix || !Number.isFinite(tsUnix)) return "--:--:--";
  const ms = tsUnix > 1e12 ? tsUnix : tsUnix * 1000;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function dnsResultMeta(result: DnsResult): {
  label: string;
  dotColor: string;
  badgeCls: string;
} {
  switch (result.toLowerCase()) {
    case "cached":
      return {
        label: "Cached",
        dotColor: "#22c55e",
        badgeCls: "bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]",
      };
    case "local":
      return {
        label: "Local",
        dotColor: "#38bdf8",
        badgeCls: "bg-[var(--u5-cyan-soft)] text-[var(--u5-cyan)]",
      };
    case "blocked":
      return {
        label: "Blocked",
        dotColor: "#ef4444",
        badgeCls: "bg-[var(--u5-bad-soft)] text-[var(--u5-bad)]",
      };
    case "forwarded":
    default:
      return {
        label: "Forwarded",
        dotColor: "#3b82f6",
        badgeCls: "bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]",
      };
  }
}

function fmtLastActive(tsMs: number | undefined, nowMs: number): string | null {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  const diffSecs = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSecs < 4) return "now";
  if (diffSecs < 60) return `${diffSecs}s`;
  const mins = Math.floor(diffSecs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function sortFlows(flows: ActiveConnection[], sortKey: FlowSortKey): ActiveConnection[] {
  return [...flows]
    .sort((a, b) => {
      const aLast = a.last_active_unix_ms ?? 0;
      const bLast = b.last_active_unix_ms ?? 0;
      switch (sortKey) {
        case "total":
          return (
            b.total_bytes - a.total_bytes ||
            b.rate_bps - a.rate_bps ||
            bLast - aLast ||
            a.id.localeCompare(b.id)
          );
        case "recent":
          return (
            bLast - aLast ||
            b.rate_bps - a.rate_bps ||
            b.total_bytes - a.total_bytes ||
            a.id.localeCompare(b.id)
          );
        case "bandwidth":
        default:
          return (
            b.rate_bps - a.rate_bps ||
            b.total_bytes - a.total_bytes ||
            bLast - aLast ||
            a.id.localeCompare(b.id)
          );
      }
    })
    .slice(0, MAX_UI_FLOWS);
}

function mergeDnsEvents(
  incoming: DnsQueryEvent[],
  existing: DnsQueryEvent[],
): DnsQueryEvent[] {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((r) => r.seq));
  const fresh = incoming
    .filter((ev) => !seen.has(ev.seq))
    .sort((a, b) => b.seq - a.seq);
  if (fresh.length === 0) return existing;
  return [...fresh, ...existing].slice(0, MAX_UI_DNS_ROWS);
}

export function ClientLivePanel({
  device,
  subscribeClientFlows,
  subscribeDnsEvents,
}: ClientLivePanelProps) {
  const [flows, setFlows] = useState<ActiveConnection[]>([]);
  const [flowsReady, setFlowsReady] = useState(false);
  const [flowSort, setFlowSort] = useState<FlowSortKey>("bandwidth");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [dnsRows, setDnsRows] = useState<DnsQueryEvent[]>([]);
  const [dnsReady, setDnsReady] = useState(false);
  const [dnsPaused, setDnsPaused] = useState(false);
  const [dnsFilter, setDnsFilter] = useState("");

  // Keep relative last-active labels ticking cleanly without layout shift
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 2_000);
    return () => window.clearInterval(id);
  }, []);

  const targetMac = device.mac.toLowerCase();
  const deviceIpSet = useMemo(() => {
    const set = new Set<string>();
    for (const ip of device.ipv4s) {
      if (ip) set.add(ip.trim().toLowerCase());
    }
    for (const ip of device.ipv6s) {
      if (ip) set.add(ip.split("%")[0].trim().toLowerCase());
    }
    return set;
  }, [device.ipv4s, device.ipv6s]);

  const dnsPausedRef = useRef(dnsPaused);
  dnsPausedRef.current = dnsPaused;
  const targetMacRef = useRef(targetMac);
  targetMacRef.current = targetMac;
  const deviceIpSetRef = useRef(deviceIpSet);
  deviceIpSetRef.current = deviceIpSet;

  const fetchInitialDns = useCallback(async (mac: string, signal?: AbortSignal) => {
    try {
      const res = await fetch(
        `/api/devices/${encodeURIComponent(mac)}/dns?limit=200`,
        { signal },
      );
      if (!res.ok) return;
      const data: ClientDnsResponse = await res.json();
      if (targetMacRef.current !== mac.toLowerCase()) return;
      const sorted = [...data.events].sort((a, b) => b.seq - a.seq);
      setDnsRows(sorted.slice(0, MAX_UI_DNS_ROWS));
      setDnsReady(true);
    } catch {
      if (!signal?.aborted && targetMacRef.current === mac.toLowerCase()) {
        setDnsReady(true);
      }
    }
  }, []);

  // Load initial active flows + recent DNS buffer when switching clients
  useEffect(() => {
    const ctrl = new AbortController();
    setFlows([]);
    setFlowsReady(false);
    setDnsRows([]);
    setDnsReady(false);
    setDnsPaused(false);
    setDnsFilter("");

    const loadFlows = async () => {
      try {
        const res = await fetch(
          `/api/devices/${encodeURIComponent(targetMac)}/flows`,
          { signal: ctrl.signal },
        );
        if (!res.ok) return;
        const data: ClientFlowsResponse = await res.json();
        if (targetMacRef.current === targetMac) {
          setFlows(data.flows);
          setNowMs(Date.now());
          setFlowsReady(true);
        }
      } catch {
        if (!ctrl.signal.aborted && targetMacRef.current === targetMac) {
          setFlowsReady(true);
        }
      }
    };

    void loadFlows();
    void fetchInitialDns(targetMac, ctrl.signal);

    return () => ctrl.abort();
  }, [targetMac, fetchInitialDns]);

  // Subscribe to live WS client_flows updates
  useEffect(() => {
    return subscribeClientFlows((allFlows) => {
      const mac = targetMacRef.current;
      const ips = deviceIpSetRef.current;
      const mine = allFlows.filter(
        (f) =>
          f.client_mac.toLowerCase() === mac ||
          ips.has(f.client_ip.trim().toLowerCase()),
      );
      setFlows(mine);
      setNowMs(Date.now());
      setFlowsReady(true);
    });
  }, [subscribeClientFlows]);

  // Subscribe to live WS dns_events updates
  useEffect(() => {
    return subscribeDnsEvents((events) => {
      if (dnsPausedRef.current) return;
      const mac = targetMacRef.current;
      const ips = deviceIpSetRef.current;
      const matched = events.filter((ev) => {
        if (ev.client_mac && ev.client_mac.toLowerCase() === mac) return true;
        if (ev.client_ip && ips.has(ev.client_ip.split("%")[0].trim().toLowerCase())) {
          return true;
        }
        return false;
      });
      if (matched.length > 0) {
        setDnsReady(true);
        setDnsRows((prev) => mergeDnsEvents(matched, prev));
      }
    });
  }, [subscribeDnsEvents]);

  const handleTogglePaused = useCallback(() => {
    setDnsPaused((prev) => {
      const next = !prev;
      dnsPausedRef.current = next;
      if (!next) {
        void fetchInitialDns(targetMacRef.current);
      }
      return next;
    });
  }, [fetchInitialDns]);

  const sortedFlows = useMemo(
    () => sortFlows(flows, flowSort),
    [flows, flowSort],
  );

  const filteredDnsRows = useMemo(() => {
    const q = dnsFilter.trim().toLowerCase();
    if (!q) return dnsRows;
    return dnsRows.filter(
      (r) =>
        r.domain.toLowerCase().includes(q) ||
        (r.answer ?? "").toLowerCase().includes(q) ||
        r.query_type.toLowerCase().includes(q) ||
        r.result.toLowerCase().includes(q) ||
        (r.blocklist ?? "").toLowerCase().includes(q),
    );
  }, [dnsRows, dnsFilter]);

  const primaryIp = device.ipv4s[0] ?? device.ipv6s[0] ?? device.mac;

  return (
    <div className="grid grid-cols-1 gap-3 lg:h-[calc(100dvh-268px)] lg:min-h-[420px] lg:grid-cols-12 lg:grid-rows-1 lg:gap-4">
      {/* Left Column: Active connections (5 cols on desktop) */}
      <section className="u5-m-card flex min-h-0 max-h-[65dvh] flex-col md:border md:border-[var(--u5-hairline)] md:shadow-none lg:col-span-5 lg:h-full lg:max-h-none">
        <div className="flex h-[calc(var(--u5-ctrl-h)+21px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--u5-hairline)] pl-4 pr-2.5">
          <div className="flex min-w-0 items-center gap-2 text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
            <Activity size={14} className="shrink-0 text-[var(--u5-blue)]" />
            <span className="truncate">Active connections</span>
            <span className="u5-mono shrink-0 text-[length:var(--u5-fs-sm)] font-normal text-[var(--u5-ink-3)]">
              {sortedFlows.length}
            </span>
          </div>

          <div
            role="radiogroup"
            aria-label="Sort active connections"
            className="inline-flex h-[var(--u5-ctrl-h)] shrink-0 items-center gap-[2px] whitespace-nowrap rounded-[var(--u5-r-ctrl)] border border-[var(--u5-ctrl-line)] bg-[var(--u5-pill-track)] p-[2px]"
          >
            {FLOW_SORT_OPTIONS.map((opt) => {
              const active = flowSort === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={opt.title}
                  onClick={() => setFlowSort(opt.id)}
                  className={`inline-flex h-full cursor-pointer items-center justify-center rounded-[var(--u5-r-seg-thumb)] px-2 text-[11px] font-medium leading-none whitespace-nowrap transition ${
                    active
                      ? "bg-[var(--u5-surface)] text-[var(--u5-ink)] shadow-[var(--u5-shadow-seg)]"
                      : "text-[var(--u5-ink-2)] hover:text-[var(--u5-ink)]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="u5-card-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {sortedFlows.length === 0 ? (
            <div className="px-4 py-10 text-center text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
              {flowsReady ? "No active connections right now" : "Loading connections…"}
            </div>
          ) : (
            <div className="divide-y divide-[var(--u5-hairline)]">
            {sortedFlows.map((f) => {
              const destLabel =
                f.remote_port > 0
                  ? `${f.destination}:${f.remote_port}`
                  : f.destination;
              const fullTitle =
                f.destination !== f.remote_ip
                  ? `${destLabel} (${f.remote_ip})`
                  : destLabel;
              const showState =
                f.state &&
                f.state !== "ESTABLISHED" &&
                f.state !== "ACTIVE" &&
                f.state !== "MULTIPLE";
              const egressColor =
                f.action === "vpn"
                  ? "text-[var(--u5-blue)]"
                  : "text-[var(--u5-ok)]";
              const lastActiveLabel = fmtLastActive(f.last_active_unix_ms, nowMs);
              const lastActiveExact =
                f.last_active_unix_ms && f.last_active_unix_ms > 0
                  ? `Last active ${fmtDnsTime(f.last_active_unix_ms)}`
                  : undefined;

              return (
                <div
                  key={f.id}
                  className="flex items-center justify-between gap-2.5 px-4 py-2.5 text-[length:var(--u5-fs-sm)]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                      <DomainGlyph host={f.destination} action={f.action} size={18} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        className="u5-mono truncate font-medium text-[var(--u5-ink)]"
                        title={fullTitle}
                      >
                        {destLabel}
                      </div>
                      <div className="mt-0.5 flex flex-nowrap items-center gap-2 overflow-hidden text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                        <span className="shrink-0">{f.protocol}</span>
                        <span className={`shrink-0 whitespace-nowrap font-medium ${egressColor}`}>
                          {f.egress || (f.action === "vpn" ? "VPN" : "WAN")}
                        </span>
                        {showState && (
                          <span className="min-w-0 truncate">{f.state}</span>
                        )}
                        {lastActiveLabel && (
                          <span
                            title={lastActiveExact}
                            className={`u5-mono shrink-0 whitespace-nowrap ${
                              flowSort === "recent" && lastActiveLabel === "now"
                                ? "text-[var(--u5-ink-2)]"
                                : "text-[var(--u5-ink-3)]"
                            }`}
                          >
                            {lastActiveLabel}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="u5-mono min-w-[74px] shrink-0 whitespace-nowrap text-right">
                    <div className="font-semibold text-[var(--u5-ink)]">
                      {formatClientRateCompact(f.rate_bps)}
                    </div>
                    <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                      {formatTrafficBytes(f.total_bytes)}
                    </div>
                  </div>
                </div>
              );
            })}
            </div>
          )}
        </div>
      </section>

      {/* Right Column: Live DNS (7 cols on desktop) */}
      <section className="u5-m-card flex min-h-0 max-h-[65dvh] flex-col md:border md:border-[var(--u5-hairline)] md:shadow-none lg:col-span-7 lg:h-full lg:max-h-none">
        <div className="flex h-[calc(var(--u5-ctrl-h)+21px)] shrink-0 items-center justify-between gap-2 border-b border-[var(--u5-hairline)] pl-4 pr-2.5">
          <div className="flex min-w-0 items-center gap-2 text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                dnsPaused
                  ? "bg-[var(--u5-ink-3)]"
                  : "animate-pulse bg-[var(--u5-ok)]"
              }`}
            />
            <span className="truncate">Live DNS</span>
            <span className="u5-mono shrink-0 text-[length:var(--u5-fs-sm)] font-normal text-[var(--u5-ink-3)]">
              {filteredDnsRows.length}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={handleTogglePaused}
              className="u5-btn u5-btn-secondary"
            >
              {dnsPaused ? <Play size={11.5} /> : <Pause size={11.5} />}
              <span>{dnsPaused ? "Resume" : "Pause"}</span>
            </button>
            {dnsRows.length > 0 && (
              <button
                type="button"
                onClick={() => setDnsRows([])}
                title="Clear DNS list"
                aria-label="Clear DNS list"
                className="u5-btn u5-btn-secondary u5-btn-icon"
              >
                <Trash2 size={12.5} />
              </button>
            )}
          </div>
        </div>

        {/* Search filter row */}
        <div className="shrink-0 border-b border-[var(--u5-hairline)] px-4 py-2">
          <div className="flex items-center gap-2 text-[length:var(--u5-fs-sm)]">
            <Search size={14} className="shrink-0 text-[var(--u5-ink-3)]" />
            <input
              type="text"
              value={dnsFilter}
              onChange={(e) => setDnsFilter(e.target.value)}
              placeholder="Filter DNS domains..."
              aria-label="Filter DNS domains"
              className="w-full min-w-0 bg-transparent text-[var(--u5-ink)] outline-none placeholder:text-[var(--u5-ink-3)]"
            />
            {dnsFilter && (
              <button
                type="button"
                onClick={() => setDnsFilter("")}
                aria-label="Clear DNS filter"
                className="shrink-0 text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)] cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="u5-card-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {filteredDnsRows.length === 0 ? (
            <div className="px-4 py-10 text-center text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
              {dnsReady
                ? dnsFilter.trim()
                  ? "No matching DNS queries"
                  : `Waiting for DNS queries from ${primaryIp}…`
                : "Connecting…"}
            </div>
          ) : (
            <div className="divide-y divide-[var(--u5-hairline)]">
            {filteredDnsRows.map((row) => {
              const meta = dnsResultMeta(row.result);
              const badgeTitle =
                row.result === "blocked" && row.blocklist
                  ? `Blocked by ${row.blocklist}`
                  : row.resolve_ms > 0
                    ? `${meta.label} (${row.resolve_ms} ms)`
                    : meta.label;

              return (
                <div
                  key={row.seq}
                  className="flex items-center justify-between gap-2.5 px-4 py-2 text-[length:var(--u5-fs-sm)]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="u5-mono shrink-0 whitespace-nowrap text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                      {fmtDnsTime(row.ts_unix)}
                    </span>
                    <span className="u5-mono w-[40px] shrink-0 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                      {row.query_type || "A"}
                    </span>
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: meta.dotColor }}
                    />
                    <span
                      className="u5-mono truncate font-medium text-[var(--u5-ink)]"
                      title={row.domain}
                    >
                      {row.domain}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {row.answer && (
                      <span
                        className="u5-mono hidden max-w-[152px] truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)] sm:inline"
                        title={row.answer}
                      >
                        {row.answer}
                      </span>
                    )}
                    <span
                      title={badgeTitle}
                      className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[length:var(--u5-fs-xs)] font-medium ${meta.badgeCls}`}
                    >
                      {meta.label}
                    </span>
                  </div>
                </div>
              );
            })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
