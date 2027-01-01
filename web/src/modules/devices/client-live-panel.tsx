import { TooltipHint } from "@/components/ui/tooltip";
import { cardScrollbar } from "@/lib/scroll-styles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Pause, Play, Search, Trash2, X } from "@/components/ui/icons";
import { Badge, type badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatClientRateCompact, formatTrafficBytes } from "@/lib/format";
import type {
  ActiveConnection,
  ClientDnsResponse,
  ClientFlowsResponse,
  DeviceInfo,
  DnsQueryEvent,
  DnsResult,
} from "@/lib/types";
import { DomainGlyph } from "./domain-glyph";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { VariantProps } from "class-variance-authority";

const MAX_UI_DNS_ROWS = 250;
const MAX_UI_FLOWS = 80;

type FlowSortKey = "bandwidth" | "total" | "recent";

const FLOW_SORT_OPTIONS: ReadonlyArray<{
  id: FlowSortKey;
  label: string;
}> = [
  { id: "bandwidth", label: "Bandwidth" },
  { id: "total", label: "Total" },
  { id: "recent", label: "Recent" },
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
  variant: VariantProps<typeof badgeVariants>["variant"];
} {
  switch (result.toLowerCase()) {
    case "cached":
      return { label: "Cached", dotColor: "#22c55e", variant: "ok" };
    case "local":
      return { label: "Local", dotColor: "#38bdf8", variant: "cyan" };
    case "blocked":
      return { label: "Blocked", dotColor: "#ef4444", variant: "bad" };
    case "forwarded":
    default:
      return { label: "Forwarded", dotColor: "#3b82f6", variant: "blue" };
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
      <Card className="flex max-h-[65dvh] min-h-0 flex-col gap-0 rounded-[var(--o5-r-panel)] border border-hairline bg-surface py-0 ring-0 lg:col-span-5 lg:h-full lg:max-h-none">
        <div className="flex h-[calc(var(--o5-ctrl-h)+21px)] shrink-0 items-center justify-between gap-2 border-b border-hairline pr-2.5 pl-4">
          <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-ink">
            <Activity size={14} className="shrink-0 text-blue" />
            <span className="truncate">Active connections</span>
            <span className="shrink-0 text-[12px] font-normal text-ink-3 tabular-nums">
              {sortedFlows.length}
            </span>
          </div>

          <SegmentedControl
            ariaLabel="Sort active connections"
            value={flowSort}
            onChange={setFlowSort}
            options={FLOW_SORT_OPTIONS}
            className="shrink-0"
          />
        </div>

        <div className={`${cardScrollbar} min-h-0 flex-1 overflow-y-auto overscroll-contain`}>
          {sortedFlows.length === 0 ? (
            <div className="px-4 py-10 text-center text-[12px] text-ink-3">
              {flowsReady ? "No active connections right now" : "Loading connections…"}
            </div>
          ) : (
            <div className="divide-y divide-hairline">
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
                  f.action === "vpn" ? "text-blue" : "text-ok";
                const lastActiveLabel = fmtLastActive(f.last_active_unix_ms, nowMs);
                const lastActiveExact =
                  f.last_active_unix_ms && f.last_active_unix_ms > 0
                    ? `Last active ${fmtDnsTime(f.last_active_unix_ms)}`
                    : undefined;

                return (
                  <div
                    key={f.id}
                    className="flex items-center justify-between gap-2.5 px-4 py-2.5 text-[12px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="flex size-[18px] shrink-0 items-center justify-center">
                        <DomainGlyph host={f.destination} action={f.action} size={18} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <TooltipHint content={fullTitle} passive>
                          <div
                            className="truncate font-medium text-ink tabular-nums"
                          >
                            {destLabel}
                          </div>
                        </TooltipHint>
                        <div className="mt-0.5 flex flex-nowrap items-center gap-2 overflow-hidden text-[11px] text-ink-3">
                          <span className="shrink-0">{f.protocol}</span>
                          <span className={`shrink-0 font-medium whitespace-nowrap ${egressColor}`}>
                            {f.egress || (f.action === "vpn" ? "VPN" : "WAN")}
                          </span>
                          {showState && (
                            <span className="min-w-0 truncate">{f.state}</span>
                          )}
                          {lastActiveLabel && (
                            <TooltipHint content={lastActiveExact} passive>
                              <span
                                className={`shrink-0 whitespace-nowrap tabular-nums ${
                                  flowSort === "recent" && lastActiveLabel === "now"
                                    ? "text-ink-2"
                                    : "text-ink-3"
                                }`}
                              >
                                {lastActiveLabel}
                              </span>
                            </TooltipHint>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="min-w-[74px] shrink-0 text-right whitespace-nowrap tabular-nums">
                      <div className="font-semibold text-ink">
                        {formatClientRateCompact(f.rate_bps)}
                      </div>
                      <div className="text-[11px] text-ink-3">
                        {formatTrafficBytes(f.total_bytes)}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      {/* Right Column: Live DNS (7 cols on desktop) */}
      <Card className="flex max-h-[65dvh] min-h-0 flex-col gap-0 rounded-[var(--o5-r-panel)] border border-hairline bg-surface py-0 ring-0 lg:col-span-7 lg:h-full lg:max-h-none">
        <div className="flex h-[calc(var(--o5-ctrl-h)+21px)] shrink-0 items-center justify-between gap-2 border-b border-hairline pr-2.5 pl-4">
          <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-ink">
            <span
              className={`size-2 shrink-0 rounded-full ${
                dnsPaused ? "bg-ink-3" : "animate-pulse bg-ok"
              }`}
            />
            <span className="truncate">Live DNS</span>
            <span className="shrink-0 text-[12px] font-normal text-ink-3 tabular-nums">
              {filteredDnsRows.length}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="default"
              onClick={handleTogglePaused}
              className="h-[var(--o5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
            >
              {dnsPaused ? <Play className="size-3" /> : <Pause className="size-3" />}
              <span>{dnsPaused ? "Resume" : "Pause"}</span>
            </Button>
            {dnsRows.length > 0 && (
              <TooltipHint content="Clear DNS list">
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => setDnsRows([])}
                  aria-label="Clear DNS list"
                  className="size-[var(--o5-ctrl-h)] border-border bg-surface text-ink-2 hover:bg-hover hover:text-ink"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </TooltipHint>
            )}
          </div>
        </div>

        {/* Search filter row */}
        <div className="shrink-0 border-b border-hairline px-4 py-1.5">
          <div className="relative flex items-center gap-2 text-[12px]">
            <Search size={14} className="shrink-0 text-ink-3" />
            <Input
              type="text"
              value={dnsFilter}
              onChange={(e) => setDnsFilter(e.target.value)}
              placeholder="Filter DNS domains..."
              aria-label="Filter DNS domains"
              className="h-7 border-0 bg-transparent px-0 text-[12px] shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
            {dnsFilter && (
              <button
                type="button"
                onClick={() => setDnsFilter("")}
                aria-label="Clear DNS filter"
                className="shrink-0 cursor-pointer text-ink-3 hover:text-ink"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className={`${cardScrollbar} min-h-0 flex-1 overflow-y-auto overscroll-contain`}>
          {filteredDnsRows.length === 0 ? (
            <div className="px-4 py-10 text-center text-[12px] text-ink-3">
              {dnsReady
                ? dnsFilter.trim()
                  ? "No matching DNS queries"
                  : `Waiting for DNS queries from ${primaryIp}…`
                : "Connecting…"}
            </div>
          ) : (
            <div className="divide-y divide-hairline">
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
                    className="flex items-center justify-between gap-2.5 px-4 py-2 text-[12px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 text-[11px] whitespace-nowrap text-ink-3 tabular-nums">
                        {fmtDnsTime(row.ts_unix)}
                      </span>
                      <span className="w-[40px] shrink-0 text-[11px] text-ink-3 tabular-nums">
                        {row.query_type || "A"}
                      </span>
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: meta.dotColor }}
                      />
                      <TooltipHint content={row.domain} passive>
                        <span
                          className="truncate font-medium text-ink tabular-nums"
                        >
                          {row.domain}
                        </span>
                      </TooltipHint>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {row.answer && (
                        <TooltipHint content={row.answer} passive>
                          <span
                            className="hidden max-w-[152px] truncate text-[11px] text-ink-3 tabular-nums sm:inline"
                          >
                            {row.answer}
                          </span>
                        </TooltipHint>
                      )}
                      <TooltipHint content={badgeTitle} passive>
                        <Badge
                          variant={meta.variant}
                          className="rounded px-1.5"
                        >
                          {meta.label}
                        </Badge>
                      </TooltipHint>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
