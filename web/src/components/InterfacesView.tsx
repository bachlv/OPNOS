import { useMemo } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatBps, formatBytes, formatCount, formatPps } from "../format";
import type { HistoryPoint, HistoryRange, InterfaceRate } from "../types";
import { MiniSparkline, ThroughputChart } from "./ui/Charts";
import { SegmentedControl, StatusDot } from "./ui/Primitives";

const RANGE_OPTIONS: ReadonlyArray<{ id: HistoryRange; label: string }> = [
  { id: "2m", label: "2m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

interface InterfacesViewProps {
  interfaces: InterfaceRate[];
  history: HistoryPoint[];
  liveHistory: HistoryPoint[];
  selectedIface: string;
  onSelectIface: (iface: string) => void;
  range: HistoryRange;
  onChangeRange: (range: HistoryRange) => void;
  historyLoading: boolean;
}

export function InterfacesView({
  interfaces,
  history,
  liveHistory,
  selectedIface,
  onSelectIface,
  range,
  onChangeRange,
  historyLoading,
}: InterfacesViewProps) {
  const activeIface = useMemo(() => {
    if (interfaces.some((i) => i.iface === selectedIface)) return selectedIface;
    return interfaces[0]?.iface ?? "pppoe0";
  }, [interfaces, selectedIface]);

  const activeMeta = interfaces.find((i) => i.iface === activeIface) ?? null;

  const chartSeries = useMemo(() => {
    return history.map((pt) => {
      const hit = pt.interfaces.find((i) => i.iface === activeIface);
      return {
        ts: pt.ts_unix_ms,
        rx: hit?.rx_bps ?? 0,
        tx: hit?.tx_bps ?? 0,
      };
    });
  }, [history, activeIface]);

  const peaks = useMemo(() => {
    let rx = 0;
    let tx = 0;
    for (const p of chartSeries) {
      if (p.rx > rx) rx = p.rx;
      if (p.tx > tx) tx = p.tx;
    }
    return { rx, tx };
  }, [chartSeries]);

  const sparklines = useMemo(() => {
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

  const totalErrDrop = activeMeta
    ? activeMeta.rx_errors + activeMeta.tx_errors + activeMeta.rx_drops + activeMeta.tx_drops
    : 0;

  return (
    <div className="flex flex-col gap-5">
      {/* Page Title & Interface Switcher Pills */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h1 className="text-[length:var(--u5-fs-lg)] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
              Interfaces
            </h1>
            <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
              {interfaces.filter((i) => i.link_up).length} / {interfaces.length} up
            </span>
          </div>

          <SegmentedControl
            ariaLabel="Throughput time range"
            options={RANGE_OPTIONS}
            value={range}
            onChange={onChangeRange}
          />
        </div>

        {/* Interface Switcher Pills */}
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Network interfaces">
          {interfaces.map((iface) => {
            const selected = iface.iface === activeIface;
            return (
              <button
                key={iface.iface}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelectIface(iface.iface)}
                className="inline-flex items-center gap-2 rounded-[var(--u5-r-sm)] border px-2.5 py-1.5 text-[12px] font-medium transition cursor-pointer"
                style={{
                  backgroundColor: selected ? "var(--u5-selected)" : "var(--u5-surface)",
                  borderColor: selected
                    ? "color-mix(in srgb, var(--u5-blue) 45%, transparent)"
                    : "var(--u5-hairline)",
                  color: selected ? "var(--u5-blue)" : "var(--u5-ink)",
                }}
              >
                <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                <span>{iface.label}</span>
                <span className="u5-mono text-[11px] opacity-65">
                  {formatBps(iface.rx_bps + iface.tx_bps)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Full-Width Interactive Throughput Card */}
      <section className="ui-panel ui-panel-glass overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--u5-hairline)] px-4 py-3.5 sm:px-5">
          <div className="flex flex-wrap items-center gap-2.5">
            <StatusDot tone={activeMeta?.link_up ? "ok" : "bad"} size="sm" />
            <h2 className="text-[14px] font-semibold text-[var(--u5-ink)]">
              {activeMeta ? activeMeta.label : activeIface}
            </h2>
            {activeMeta && (
              <span className="u5-mono rounded-[5px] bg-[var(--u5-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--u5-ink-3)]">
                {activeMeta.iface}
              </span>
            )}
            <span
              className="u5-badge"
              style={{
                backgroundColor: activeMeta?.link_up ? "var(--u5-ok-soft)" : "var(--u5-bad-soft)",
                color: activeMeta?.link_up ? "var(--u5-ok)" : "var(--u5-bad)",
              }}
            >
              {activeMeta?.link_up ? "Link Up" : "Link Down"}
            </span>
          </div>

          <div className="u5-mono flex flex-wrap items-center gap-4 text-[12px]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--rate-down)]">
              <ArrowDown size={13} />
              {activeMeta ? formatBps(activeMeta.rx_bps) : "—"}
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--rate-up)]">
              <ArrowUp size={13} />
              {activeMeta ? formatBps(activeMeta.tx_bps) : "—"}
            </span>
            <span className="hidden text-[11px] text-[var(--u5-ink-3)] sm:inline">
              Peak ↓ {formatBps(peaks.rx)} / ↑ {formatBps(peaks.tx)}
            </span>
          </div>
        </div>

        <div className="u5-swap px-3 pt-4 pb-3 sm:px-5" aria-busy={historyLoading}>
          <ThroughputChart
            data={chartSeries}
            height={264}
            includeSeconds={range === "2m" || range === "15m"}
          />
        </div>

        {/* Selected Interface Summary Strip */}
        {activeMeta && (
          <div
            className="grid grid-cols-2 border-t border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/35 sm:grid-cols-4"
          >
            <div className="border-b border-r border-[var(--u5-hairline)] px-4 py-3 sm:border-b-0">
              <div className="text-[11px] text-[var(--u5-ink-3)]">Live Throughput</div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[12px] font-semibold">
                <span className="text-[var(--rate-down)]">↓ {formatBps(activeMeta.rx_bps)}</span>
                <span className="text-[var(--rate-up)]">↑ {formatBps(activeMeta.tx_bps)}</span>
              </div>
            </div>
            <div className="border-b border-[var(--u5-hairline)] px-4 py-3 sm:border-b-0 sm:border-r">
              <div className="text-[11px] text-[var(--u5-ink-3)]">Packet Rate</div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[12px] font-medium text-[var(--u5-ink)]">
                <span>↓ {formatPps(activeMeta.rx_pps)}</span>
                <span>↑ {formatPps(activeMeta.tx_pps)}</span>
              </div>
            </div>
            <div className="border-r border-[var(--u5-hairline)] px-4 py-3">
              <div className="text-[11px] text-[var(--u5-ink-3)]">Cumulative Bytes</div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[12px] font-medium text-[var(--u5-ink)]">
                <span>↓ {formatBytes(activeMeta.rx_bytes_total)}</span>
                <span>↑ {formatBytes(activeMeta.tx_bytes_total)}</span>
              </div>
            </div>
            <div className="px-4 py-3">
              <div className="text-[11px] text-[var(--u5-ink-3)]">Errors / Drops</div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[12px] font-medium">
                <span
                  style={{
                    color:
                      activeMeta.rx_errors + activeMeta.tx_errors > 0
                        ? "var(--u5-bad)"
                        : "var(--u5-ink)",
                  }}
                >
                  Err {formatCount(activeMeta.rx_errors)} / {formatCount(activeMeta.tx_errors)}
                </span>
                <span
                  style={{
                    color:
                      totalErrDrop > 0 ? "var(--u5-warn)" : "var(--u5-ink-3)",
                  }}
                >
                  Drop {formatCount(activeMeta.rx_drops)} / {formatCount(activeMeta.tx_drops)}
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Detailed Interfaces Table (Desktop) */}
      <section className="ui-panel hidden overflow-hidden md:block">
        <div className="overflow-x-auto">
          <table className="u5-table">
            <thead>
              <tr>
                <th>Interface</th>
                <th>Link</th>
                <th>Activity</th>
                <th className="text-right">Download (RX)</th>
                <th className="text-right">Upload (TX)</th>
                <th className="text-right">Packets/s</th>
                <th className="text-right">Cumulative</th>
                <th className="text-right">Err / Drop</th>
              </tr>
            </thead>
            <tbody>
              {interfaces.map((iface) => {
                const selected = iface.iface === activeIface;
                const spark = sparklines.get(iface.iface);
                const errs = iface.rx_errors + iface.tx_errors;
                const drops = iface.rx_drops + iface.tx_drops;
                return (
                  <tr
                    key={iface.iface}
                    onClick={() => onSelectIface(iface.iface)}
                    className={`clickable ${selected ? "selected" : ""}`}
                  >
                    <td>
                      <div className="flex items-center gap-2.5">
                        <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                        <div>
                          <div className="font-semibold text-[var(--u5-ink)]">{iface.label}</div>
                          <div className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                            {iface.iface}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span
                        className="u5-badge"
                        style={{
                          backgroundColor: iface.link_up ? "var(--u5-ok-soft)" : "var(--u5-bad-soft)",
                          color: iface.link_up ? "var(--u5-ok)" : "var(--u5-bad)",
                        }}
                      >
                        {iface.link_up ? "Up" : "Down"}
                      </span>
                    </td>
                    <td>
                      <MiniSparkline
                        values={spark?.rx ?? []}
                        upValues={spark?.tx ?? []}
                        width={76}
                        height={24}
                      />
                    </td>
                    <td className="u5-mono text-right font-semibold text-[var(--rate-down)]">
                      ↓ {formatBps(iface.rx_bps)}
                    </td>
                    <td className="u5-mono text-right font-semibold text-[var(--rate-up)]">
                      ↑ {formatBps(iface.tx_bps)}
                    </td>
                    <td className="u5-mono text-right text-[var(--u5-ink-2)]">
                      <div>{formatPps(iface.rx_pps)}</div>
                      <div className="text-[11px] text-[var(--u5-ink-3)]">
                        {formatPps(iface.tx_pps)}
                      </div>
                    </td>
                    <td className="u5-mono text-right text-[var(--u5-ink-2)]">
                      <div>↓ {formatBytes(iface.rx_bytes_total)}</div>
                      <div className="text-[11px] text-[var(--u5-ink-3)]">
                        ↑ {formatBytes(iface.tx_bytes_total)}
                      </div>
                    </td>
                    <td className="u5-mono text-right">
                      <span
                        style={{
                          color:
                            errs > 0
                              ? "var(--u5-bad)"
                              : drops > 0
                                ? "var(--u5-warn)"
                                : "var(--u5-ink-3)",
                        }}
                      >
                        {formatCount(errs)} / {formatCount(drops)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Detailed Interfaces Cards (Mobile) */}
      <section className="flex flex-col gap-2.5 md:hidden">
        {interfaces.map((iface) => {
          const selected = iface.iface === activeIface;
          const errs = iface.rx_errors + iface.tx_errors;
          const drops = iface.rx_drops + iface.tx_drops;
          return (
            <button
              key={iface.iface}
              type="button"
              onClick={() => onSelectIface(iface.iface)}
              className="ui-panel flex flex-col gap-2.5 p-3.5 text-left"
              style={{
                borderColor: selected ? "var(--u5-blue)" : undefined,
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                  <span className="font-semibold text-[var(--u5-ink)]">{iface.label}</span>
                  <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">{iface.iface}</span>
                </div>
                <span
                  className="u5-badge"
                  style={{
                    backgroundColor: iface.link_up ? "var(--u5-ok-soft)" : "var(--u5-bad-soft)",
                    color: iface.link_up ? "var(--u5-ok)" : "var(--u5-bad)",
                  }}
                >
                  {iface.link_up ? "Up" : "Down"}
                </span>
              </div>

              <div className="u5-mono grid grid-cols-2 gap-2 text-[12px]">
                <div className="text-[var(--rate-down)] font-semibold">↓ {formatBps(iface.rx_bps)}</div>
                <div className="text-[var(--rate-up)] font-semibold">↑ {formatBps(iface.tx_bps)}</div>
                <div className="text-[11px] text-[var(--u5-ink-3)]">
                  {formatPps(iface.rx_pps + iface.tx_pps)}
                </div>
                <div className="text-[11px] text-[var(--u5-ink-3)]">
                  {formatBytes(iface.rx_bytes_total)} / {formatBytes(iface.tx_bytes_total)}
                </div>
              </div>

              {(errs > 0 || drops > 0) && (
                <div className="u5-mono text-[11px] text-[var(--u5-warn)]">
                  Errors: {formatCount(errs)} · Drops: {formatCount(drops)}
                </div>
              )}
            </button>
          );
        })}
      </section>
    </div>
  );
}
