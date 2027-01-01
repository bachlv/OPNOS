import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { formatRtt } from "@/lib/format";
import type { GatewayStatus, HistoryPoint } from "@/lib/types";
import { LatencySparkline } from "@/components/ui/charts";
import { GatewayVendorIcon } from "@/components/ui/gateway-vendor-icon";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusDot } from "@/components/ui/status-dot";

type SourceFilter = "all" | "dpinger" | "tcp_probe";

interface GatewaysViewProps {
  gateways: GatewayStatus[];
  liveHistory: HistoryPoint[];
}

export function GatewaysView({ gateways, liveHistory }: GatewaysViewProps) {
  const [filter, setFilter] = useState<SourceFilter>("all");

  const counts = useMemo(() => {
    const dpinger = gateways.filter((g) => g.source === "dpinger").length;
    const tcp = gateways.filter((g) => g.source === "tcp_probe").length;
    return { all: gateways.length, dpinger, tcp };
  }, [gateways]);

  const filtered = useMemo(() => {
    if (filter === "all") return gateways;
    return gateways.filter((g) => g.source === filter);
  }, [gateways, filter]);

  const summary = useMemo(() => {
    const up = gateways.filter((g) => g.status === "up").length;
    const active = gateways.filter((g) => g.status !== "down");
    const avgRtt =
      active.length > 0
        ? active.reduce((acc, g) => acc + g.rtt_ms, 0) / active.length
        : null;
    const maxJitter =
      active.length > 0 ? Math.max(...active.map((g) => g.stddev_ms)) : null;
    const maxLoss = gateways.length > 0 ? Math.max(...gateways.map((g) => g.loss_pct)) : 0;
    return { up, total: gateways.length, avgRtt, maxJitter, maxLoss };
  }, [gateways]);

  const rttSeriesByName = useMemo(() => {
    const map = new Map<string, { values: number[]; timestamps: number[] }>();
    for (const gw of gateways) {
      map.set(gw.name, { values: [], timestamps: [] });
    }
    for (const pt of liveHistory) {
      for (const g of pt.gateways) {
        const entry = map.get(g.name);
        if (entry && Number.isFinite(g.rtt_ms) && g.rtt_ms >= 0) {
          entry.values.push(g.rtt_ms);
          entry.timestamps.push(pt.ts_unix_ms);
        }
      }
    }
    return map;
  }, [gateways, liveHistory]);

  return (
    <div className="flex flex-col gap-6">
      {/* Header & Source Filter */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3 whitespace-nowrap">
          <h1 className="text-[14px] font-semibold text-ink">
            Gateways &amp; WAN Probes
          </h1>
          <span className="text-[11px] text-ok tabular-nums">
            {summary.up}/{summary.total} up
          </span>
        </div>

        <SegmentedControl
          ariaLabel="Filter gateway source"
          value={filter}
          onChange={setFilter}
          options={[
            { id: "all", label: "All", count: counts.all },
            { id: "dpinger", label: "dpinger", count: counts.dpinger },
            { id: "tcp_probe", label: "TCP Probes", count: counts.tcp },
          ]}
        />
      </div>

      {/* Flat Hairline 4-Column Summary */}
      <div className="grid grid-cols-2 gap-6 border-y border-hairline py-4 sm:grid-cols-4">
        <div className="whitespace-nowrap">
          <div className="text-[11px] text-ink-3">Healthy gateways</div>
          <div className="mt-0.5 text-[20px] font-semibold text-ink tabular-nums">
            {summary.up}
            <span className="text-[12px] font-normal text-ink-3">/{summary.total}</span>
          </div>
        </div>
        <div className="whitespace-nowrap">
          <div className="text-[11px] text-ink-3">Average RTT</div>
          <div className="mt-0.5 text-[20px] font-semibold text-ink tabular-nums">
            {summary.avgRtt !== null ? formatRtt(summary.avgRtt) : "—"}
          </div>
        </div>
        <div className="whitespace-nowrap">
          <div className="text-[11px] text-ink-3">Peak jitter</div>
          <div className="mt-0.5 text-[20px] font-semibold text-ink tabular-nums">
            {summary.maxJitter !== null ? formatRtt(summary.maxJitter) : "—"}
          </div>
        </div>
        <div className="whitespace-nowrap">
          <div className="text-[11px] text-ink-3">Max packet loss</div>
          <div
            className={`mt-0.5 text-[20px] font-semibold tabular-nums ${
              summary.maxLoss > 5
                ? "text-bad"
                : summary.maxLoss > 0
                  ? "text-warn"
                  : "text-ok"
            }`}
          >
            {summary.maxLoss.toFixed(1)}%
          </div>
        </div>
      </div>

      {/* Flat Hairline Gateway List + RTT Sparklines */}
      {filtered.length === 0 ? (
        <div className="py-10 text-center text-[12px] text-ink-3">
          No gateways or WAN probes reported for this filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-x-8 gap-y-6 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((gw) => {
            const tone =
              gw.status === "up" ? "ok" : gw.status === "degraded" ? "warn" : "bad";
            const series = rttSeriesByName.get(gw.name);
            const vals = series?.values ?? [];
            const minRtt = vals.length > 0 ? Math.min(...vals) : null;
            const maxRtt = vals.length > 0 ? Math.max(...vals) : null;
            const avgRtt =
              vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;

            return (
              <article
                key={`${gw.source}-${gw.name}`}
                className="flex flex-col gap-3 border-b border-hairline pb-5"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-subtle">
                      <GatewayVendorIcon name={gw.name} source={gw.source} size={17} />
                    </div>
                    <div className="min-w-0">
                      <h2 className="truncate text-[13px] font-semibold text-ink">
                        {gw.name}
                      </h2>
                      <div className="truncate text-[11px] text-ink-3 tabular-nums">
                        {gw.source === "dpinger"
                          ? "dpinger gateway monitor"
                          : gw.target ?? "TCP WAN probe"}
                      </div>
                    </div>
                  </div>

                  <Badge variant={tone} className="tracking-wide uppercase">
                    <StatusDot tone={tone} size="xs" />
                    {gw.status}
                  </Badge>
                </div>

                {/* Flat Key-Value Metrics Row */}
                <div className="grid grid-cols-3 gap-3 whitespace-nowrap tabular-nums">
                  <div>
                    <div className="text-[11px] text-ink-3">RTT</div>
                    <div className="mt-0.5 text-[16px] font-semibold text-ink">
                      {gw.status === "down" ? "—" : formatRtt(gw.rtt_ms)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-3">Jitter</div>
                    <div className="mt-0.5 text-[16px] font-semibold text-ink">
                      {gw.status === "down" ? "—" : `${gw.stddev_ms.toFixed(2)} ms`}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-3">Loss</div>
                    <div
                      className={`mt-0.5 text-[16px] font-semibold ${
                        gw.loss_pct > 5
                          ? "text-bad"
                          : gw.loss_pct > 0
                            ? "text-warn"
                            : "text-ok"
                      }`}
                    >
                      {gw.loss_pct.toFixed(1)}%
                    </div>
                  </div>
                </div>

                {/* Live RTT Sparkline */}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[11px] whitespace-nowrap text-ink-3">
                    <span>2m live RTT</span>
                    {minRtt !== null && avgRtt !== null && maxRtt !== null && (
                      <span className="tabular-nums">
                        {minRtt.toFixed(1)} / {avgRtt.toFixed(1)} / {maxRtt.toFixed(1)} ms
                      </span>
                    )}
                  </div>
                  <LatencySparkline
                    values={vals}
                    timestamps={series?.timestamps}
                    tone={tone}
                    height={54}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
