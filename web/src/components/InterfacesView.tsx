import { useMemo } from "react";
import { formatBps, formatBytes, formatCount, formatGb, formatPps } from "../format";
import type { HistoryPoint, HistoryRange, InterfaceRate } from "../types";
import {
  DualBarChart,
  MiniSparkline,
  RANGE_WINDOW_MS,
  SYSTEM_RANGE_MAX_GAP_MS,
} from "./ui/Charts";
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
    const q = selectedIface.toLowerCase();
    const match = interfaces.find(
      (i) => i.iface.toLowerCase() === q || i.label.toLowerCase() === q,
    );
    if (match) return match.iface;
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
    <div className="flex flex-col gap-6">
      {/* Header & Range Control */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3 whitespace-nowrap">
            <h1 className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              Interfaces
            </h1>
            <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
              {interfaces.filter((i) => i.link_up).length}/{interfaces.length} links up
            </span>
          </div>

          <SegmentedControl
            ariaLabel="Throughput time range"
            options={RANGE_OPTIONS}
            value={range}
            onChange={onChangeRange}
          />
        </div>

        {/* Flat Interface Switcher Pills (fixed-width rate slots prevent pill reflow on 1s ticks) */}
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
                className="inline-flex items-center gap-2 whitespace-nowrap rounded-[var(--u5-r-sm)] px-2.5 py-1.5 text-[12px] font-medium transition cursor-pointer"
                style={{
                  backgroundColor: selected ? "var(--u5-selected)" : "var(--u5-subtle)",
                  color: selected ? "var(--u5-blue)" : "var(--u5-ink-2)",
                }}
              >
                <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                <span className={selected ? "font-semibold" : "text-[var(--u5-ink)]"}>
                  {iface.label}
                </span>
                <span className="u5-mono inline-block w-[72px] text-right text-[11px] opacity-70">
                  {formatBps(iface.rx_bps + iface.tx_bps)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Hero Mirrored Vertical Bar Histogram (Flat, No Heavy Card Box) */}
      <section className="flex flex-col gap-2 border-t border-[var(--u5-hairline)] pt-4">
        {/* Row 1: Stable Interface Identity & Total */}
        <div className="flex items-center justify-between gap-3 whitespace-nowrap">
          <div className="flex min-w-0 items-center gap-2.5">
            <StatusDot tone={activeMeta?.link_up ? "ok" : "bad"} size="xs" />
            <h2 className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
              {activeMeta ? activeMeta.label : activeIface}
            </h2>
            {activeMeta && (
              <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                {activeMeta.iface}
              </span>
            )}
          </div>
          {activeMeta && (
            <span className="u5-mono text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
              Total{" "}
              <strong className="inline-block min-w-[54px] text-right font-medium text-[var(--u5-ink)]">
                {formatGb(activeMeta.rx_bytes_total + activeMeta.tx_bytes_total)}
              </strong>
            </span>
          )}
        </div>

        {/* Row 2: Fixed-Width Live Rates & Peak Summary */}
        <div className="u5-mono flex items-center justify-between gap-3 whitespace-nowrap">
          <div className="inline-grid grid-cols-[96px_96px] gap-2 text-[length:var(--u5-fs-sm)] font-medium">
            <span className="text-[var(--rate-up)]">
              ↑ {activeMeta ? formatBps(activeMeta.tx_bps) : "—"}
            </span>
            <span className="text-[var(--rate-down)]">
              ↓ {activeMeta ? formatBps(activeMeta.rx_bps) : "—"}
            </span>
          </div>

          <span className="hidden text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)] sm:inline-flex sm:items-center sm:gap-1">
            <span>Peak</span>
            <span className="inline-block w-[88px] text-right">
              ↑ {formatBps(peaks.tx)}
            </span>
            <span>/</span>
            <span className="inline-block w-[88px] text-right">
              ↓ {formatBps(peaks.rx)}
            </span>
          </span>
        </div>

        <div className="u5-swap h-[256px] shrink-0" aria-busy={historyLoading}>
          <DualBarChart
            data={chartSeries}
            windowMs={RANGE_WINDOW_MS[range]}
            maxGapMs={SYSTEM_RANGE_MAX_GAP_MS[range]}
            height={256}
            includeSeconds={range === "2m"}
          />
        </div>

        {/* Borderless 4-Column Flat Metrics Row */}
        {activeMeta && (
          <div className="grid grid-cols-2 gap-4 border-t border-[var(--u5-hairline)] pt-3.5 sm:grid-cols-4">
            <div>
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Live throughput
              </div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[length:var(--u5-fs-sm)] font-medium">
                <span className="text-[var(--rate-up)]">↑ {formatBps(activeMeta.tx_bps)}</span>
                <span className="text-[var(--rate-down)]">↓ {formatBps(activeMeta.rx_bps)}</span>
              </div>
            </div>
            <div>
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Packet rate
              </div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink)]">
                <span>↑ {formatPps(activeMeta.tx_pps)}</span>
                <span>↓ {formatPps(activeMeta.rx_pps)}</span>
              </div>
            </div>
            <div>
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Cumulative bytes
              </div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink)]">
                <span>↑ {formatBytes(activeMeta.tx_bytes_total)}</span>
                <span>↓ {formatBytes(activeMeta.rx_bytes_total)}</span>
              </div>
            </div>
            <div>
              <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                Errors / drops
              </div>
              <div className="u5-mono mt-1 flex flex-col gap-0.5 text-[length:var(--u5-fs-sm)] font-medium">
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
                    color: totalErrDrop > 0 ? "var(--u5-warn)" : "var(--u5-ink-3)",
                  }}
                >
                  Drop {formatCount(activeMeta.rx_drops)} / {formatCount(activeMeta.tx_drops)}
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Whisper Borderless Interfaces Table (Desktop) */}
      <section className="hidden border-t border-[var(--u5-hairline)] pt-4 md:block">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[length:var(--u5-fs-base)] font-semibold text-[var(--u5-ink)]">
            All interfaces
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="u5-table table-fixed">
            <colgroup>
              <col style={{ width: "22%" }} />
              <col style={{ width: "8%" }} />
              <col style={{ width: "12%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "11%" }} />
              <col style={{ width: "11%" }} />
              <col style={{ width: "10%" }} />
            </colgroup>
            <thead>
              <tr>
                <th>Interface</th>
                <th>Link</th>
                <th>Activity</th>
                <th className="text-right">Upload (TX)</th>
                <th className="text-right">Download (RX)</th>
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
                        <span className="font-medium text-[var(--u5-ink)]">{iface.label}</span>
                        <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                          {iface.iface}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span
                        className="u5-mono text-[length:var(--u5-fs-xs)] font-medium"
                        style={{ color: iface.link_up ? "var(--u5-ok)" : "var(--u5-bad)" }}
                      >
                        {iface.link_up ? "Up" : "Down"}
                      </span>
                    </td>
                    <td>
                      <MiniSparkline
                        values={spark?.rx ?? []}
                        upValues={spark?.tx ?? []}
                        width={76}
                        height={22}
                      />
                    </td>
                    <td className="u5-mono whitespace-nowrap text-right font-medium text-[var(--rate-up)]">
                      ↑ {formatBps(iface.tx_bps)}
                    </td>
                    <td className="u5-mono whitespace-nowrap text-right font-medium text-[var(--rate-down)]">
                      ↓ {formatBps(iface.rx_bps)}
                    </td>
                    <td className="u5-mono whitespace-nowrap text-right text-[var(--u5-ink-2)]">
                      {formatPps(iface.rx_pps + iface.tx_pps)}
                    </td>
                    <td className="u5-mono whitespace-nowrap text-right text-[var(--u5-ink-2)]">
                      {formatGb(iface.rx_bytes_total + iface.tx_bytes_total)}
                    </td>
                    <td className="u5-mono whitespace-nowrap text-right">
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

      {/* Mobile Grouped List */}
      <section className="u5-m-card divide-y divide-[var(--u5-hairline)] md:hidden">
        {interfaces.map((iface) => {
          const selected = iface.iface === activeIface;
          return (
            <button
              key={iface.iface}
              type="button"
              onClick={() => onSelectIface(iface.iface)}
              className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left ${
                selected ? "bg-[var(--u5-selected)]" : ""
              }`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                <div className="min-w-0">
                  <div className="font-medium text-[var(--u5-ink)]">{iface.label}</div>
                  <div className="u5-mono text-[11px] text-[var(--u5-ink-3)]">{iface.iface}</div>
                </div>
              </div>
              <div className="u5-mono text-right text-[12px]">
                <div className="text-[var(--rate-up)]">↑ {formatBps(iface.tx_bps)}</div>
                <div className="text-[var(--rate-down)]">↓ {formatBps(iface.rx_bps)}</div>
              </div>
            </button>
          );
        })}
      </section>
    </div>
  );
}
