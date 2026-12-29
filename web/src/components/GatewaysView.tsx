import { useMemo, useState } from "react";
import { Radio } from "lucide-react";
import { formatRtt } from "../format";
import type { GatewayStatus, HistoryPoint } from "../types";
import { LatencySparkline } from "./ui/Charts";
import { GatewayVendorIcon, SegmentedControl, StatusDot } from "./ui/Primitives";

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
    <div className="flex flex-col gap-5">
      {/* Header & Source Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-[length:var(--u5-fs-lg)] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
            Gateways &amp; WAN Probes
          </h1>
          <span className="u5-badge u5-mono bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]">
            {summary.up} / {summary.total} up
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

      {/* 4-Column Summary Strip */}
      <div
        className="ui-summary-strip"
        style={{ "--strip-cols": 4 } as React.CSSProperties}
      >
        <div className="ui-summary-cell">
          <span className="text-[11px] text-[var(--u5-ink-3)]">Healthy Gateways</span>
          <span className="u5-mono text-[16px] font-semibold text-[var(--u5-ink)]">
            {summary.up} / {summary.total}
          </span>
        </div>
        <div className="ui-summary-cell">
          <span className="text-[11px] text-[var(--u5-ink-3)]">Avg Latency</span>
          <span className="u5-mono text-[16px] font-semibold text-[var(--u5-ink)]">
            {summary.avgRtt !== null ? formatRtt(summary.avgRtt) : "—"}
          </span>
        </div>
        <div className="ui-summary-cell">
          <span className="text-[11px] text-[var(--u5-ink-3)]">Peak Jitter</span>
          <span className="u5-mono text-[16px] font-semibold text-[var(--u5-ink)]">
            {summary.maxJitter !== null ? formatRtt(summary.maxJitter) : "—"}
          </span>
        </div>
        <div className="ui-summary-cell">
          <span className="text-[11px] text-[var(--u5-ink-3)]">Max Loss</span>
          <span
            className="u5-mono text-[16px] font-semibold"
            style={{
              color:
                summary.maxLoss > 5
                  ? "var(--u5-bad)"
                  : summary.maxLoss > 0
                    ? "var(--u5-warn)"
                    : "var(--u5-ok)",
            }}
          >
            {summary.maxLoss.toFixed(1)}%
          </span>
        </div>
      </div>

      {/* Gateway Cards Grid */}
      {filtered.length === 0 ? (
        <div className="ui-panel p-10 text-center text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
          No gateways or WAN probes reported for this filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((gw) => {
            const tone =
              gw.status === "up" ? "ok" : gw.status === "degraded" ? "warn" : "bad";
            const series = rttSeriesByName.get(gw.name);
            const vals = series?.values ?? [];
            const minRtt = vals.length > 0 ? Math.min(...vals) : null;
            const maxRtt = vals.length > 0 ? Math.max(...vals) : null;
            const avgRtt =
              vals.length > 0
                ? vals.reduce((a, b) => a + b, 0) / vals.length
                : null;

            return (
              <article
                key={`${gw.source}-${gw.name}`}
                className="ui-panel ui-panel-glass flex flex-col gap-4 p-4 sm:p-5"
              >
                {/* Card Header */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)]">
                      <GatewayVendorIcon name={gw.name} source={gw.source} size={18} />
                    </div>
                    <div className="min-w-0">
                      <h2 className="truncate text-[14px] font-semibold text-[var(--u5-ink)]">
                        {gw.name}
                      </h2>
                      <div className="u5-mono mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-[var(--u5-ink-3)]">
                        <Radio size={11} className="shrink-0" />
                        <span className="truncate">
                          {gw.source === "dpinger"
                            ? "dpinger gateway monitor"
                            : gw.target ?? "TCP WAN probe"}
                        </span>
                      </div>
                    </div>
                  </div>

                  <span
                    className="u5-badge uppercase tracking-wide"
                    style={{
                      backgroundColor:
                        tone === "ok"
                          ? "var(--u5-ok-soft)"
                          : tone === "warn"
                            ? "var(--u5-warn-soft)"
                            : "var(--u5-bad-soft)",
                      color:
                        tone === "ok"
                          ? "var(--u5-ok)"
                          : tone === "warn"
                            ? "var(--u5-warn)"
                            : "var(--u5-bad)",
                    }}
                  >
                    <StatusDot tone={tone} size="xs" />
                    {gw.status}
                  </span>
                </div>

                {/* RTT / Jitter / Loss Metrics */}
                <div className="u5-mono grid grid-cols-3 gap-2">
                  <div className="rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)]/75 px-3 py-2">
                    <div className="font-sans text-[11px] text-[var(--u5-ink-3)]">RTT</div>
                    <div className="mt-0.5 text-[16px] font-semibold text-[var(--u5-ink)]">
                      {gw.status === "down" ? "—" : gw.rtt_ms.toFixed(1)}
                      {gw.status !== "down" && (
                        <span className="ml-0.5 text-[11px] font-normal text-[var(--u5-ink-3)]">
                          ms
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)]/75 px-3 py-2">
                    <div className="font-sans text-[11px] text-[var(--u5-ink-3)]">Jitter</div>
                    <div className="mt-0.5 text-[16px] font-semibold text-[var(--u5-ink)]">
                      {gw.status === "down" ? "—" : gw.stddev_ms.toFixed(2)}
                      {gw.status !== "down" && (
                        <span className="ml-0.5 text-[11px] font-normal text-[var(--u5-ink-3)]">
                          ms
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)]/75 px-3 py-2">
                    <div className="font-sans text-[11px] text-[var(--u5-ink-3)]">Loss</div>
                    <div
                      className="mt-0.5 text-[16px] font-semibold"
                      style={{
                        color:
                          gw.loss_pct > 5
                            ? "var(--u5-bad)"
                            : gw.loss_pct > 0
                              ? "var(--u5-warn)"
                              : "var(--u5-ok)",
                      }}
                    >
                      {gw.loss_pct.toFixed(1)}%
                    </div>
                  </div>
                </div>

                {/* Live RTT Trend Sparkline */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-[11px] text-[var(--u5-ink-3)]">
                    <span>RTT Trend (2m live)</span>
                    {minRtt !== null && avgRtt !== null && maxRtt !== null && (
                      <span className="u5-mono">
                        {minRtt.toFixed(1)} / {avgRtt.toFixed(1)} / {maxRtt.toFixed(1)} ms
                      </span>
                    )}
                  </div>
                  <LatencySparkline
                    values={vals}
                    timestamps={series?.timestamps}
                    tone={tone}
                    height={56}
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
