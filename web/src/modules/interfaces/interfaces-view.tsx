import { useMemo } from "react";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { formatBps, formatBytes, formatCount, formatGb, formatPps } from "@/lib/format";
import type { HistoryPoint, HistoryRange, InterfaceRate } from "@/lib/types";
import {
  DualBarChart,
  MiniSparkline,
  RANGE_WINDOW_MS,
  SYSTEM_RANGE_MAX_GAP_MS,
} from "@/components/ui/charts";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusDot } from "@/components/ui/status-dot";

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
            <h1 className="text-[14px] font-semibold text-ink">Interfaces</h1>
            <span className="text-[11px] text-ink-3 tabular-nums">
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
      </div>

      <Tabs
        value={activeIface}
        onValueChange={(value) => {
          if (typeof value === "string") onSelectIface(value);
        }}
        className="gap-6"
      >
        {interfaces.length > 0 && (
          <TabsList
            className="w-full flex-wrap justify-start gap-1.5 bg-transparent p-0 group-data-horizontal/tabs:h-auto"
            aria-label="Network interfaces"
          >
            {interfaces.map((iface) => (
              <TabsTrigger
                key={iface.iface}
                value={iface.iface}
                className="h-auto flex-none gap-2 rounded-md border-0 bg-subtle px-2.5 py-1.5 text-ink hover:bg-hover data-active:bg-selected data-active:text-blue dark:data-active:bg-selected dark:data-active:text-blue"
              >
                <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                <span>{iface.label}</span>
                <span className="inline-block w-[72px] text-right text-[11px] tabular-nums opacity-70">
                  {formatBps(iface.rx_bps + iface.tx_bps)}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        )}

        <TabsContent value={activeIface} className="flex flex-col gap-2 border-t border-hairline pt-4">
          <div className="flex items-center justify-between gap-3 whitespace-nowrap">
            <div className="flex min-w-0 items-center gap-2.5">
              <StatusDot tone={activeMeta?.link_up ? "ok" : "bad"} size="xs" />
              <h2 className="text-[14px] font-semibold text-ink">
                {activeMeta ? activeMeta.label : activeIface}
              </h2>
              {activeMeta && (
                <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                  {activeMeta.iface}
                </span>
              )}
            </div>
            {activeMeta && (
              <span className="text-[12px] text-ink-2 tabular-nums">
                Total{" "}
                <strong className="inline-block min-w-[54px] text-right font-medium text-ink">
                  {formatGb(activeMeta.rx_bytes_total + activeMeta.tx_bytes_total)}
                </strong>
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 whitespace-nowrap tabular-nums">
            <div className="inline-grid grid-cols-[96px_96px] gap-2 text-[12px] font-medium">
              <span className="text-rate-up">
                ↑ {activeMeta ? formatBps(activeMeta.tx_bps) : "—"}
              </span>
              <span className="text-rate-down">
                ↓ {activeMeta ? formatBps(activeMeta.rx_bps) : "—"}
              </span>
            </div>

            <span className="hidden text-[11px] text-ink-3 sm:inline-flex sm:items-center sm:gap-1">
              <span>Peak</span>
              <span className="inline-block w-[88px] text-right text-rate-up">
                ↑ {formatBps(peaks.tx)}
              </span>
              <span>/</span>
              <span className="inline-block w-[88px] text-right text-rate-down">
                ↓ {formatBps(peaks.rx)}
              </span>
            </span>
          </div>

          <div className="transition-opacity duration-120 ease-out aria-busy:opacity-55 aria-busy:delay-160 motion-reduce:transition-none h-[256px] shrink-0" aria-busy={historyLoading}>
            <DualBarChart
              data={chartSeries}
              windowMs={RANGE_WINDOW_MS[range]}
              maxGapMs={SYSTEM_RANGE_MAX_GAP_MS[range]}
              height={256}
              includeSeconds={range === "2m"}
            />
          </div>

          {activeMeta && (
            <div className="grid grid-cols-2 gap-4 border-t border-hairline pt-3.5 sm:grid-cols-4">
              <div>
                <div className="text-[11px] text-ink-3">Live throughput</div>
                <div className="mt-1 flex flex-col gap-0.5 text-[12px] font-medium tabular-nums">
                  <span className="text-rate-up">↑ {formatBps(activeMeta.tx_bps)}</span>
                  <span className="text-rate-down">↓ {formatBps(activeMeta.rx_bps)}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-ink-3">Packet rate</div>
                <div className="mt-1 flex flex-col gap-0.5 text-[12px] font-medium text-ink tabular-nums">
                  <span className="text-rate-up">↑ {formatPps(activeMeta.tx_pps)}</span>
                  <span className="text-rate-down">↓ {formatPps(activeMeta.rx_pps)}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-ink-3">Cumulative bytes</div>
                <div className="mt-1 flex flex-col gap-0.5 text-[12px] font-medium text-ink tabular-nums">
                  <span className="text-rate-up">↑ {formatBytes(activeMeta.tx_bytes_total)}</span>
                  <span className="text-rate-down">↓ {formatBytes(activeMeta.rx_bytes_total)}</span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-ink-3">Errors / drops</div>
                <div className="mt-1 flex flex-col gap-0.5 text-[12px] font-medium tabular-nums">
                  <span
                    className={
                      activeMeta.rx_errors + activeMeta.tx_errors > 0
                        ? "text-bad"
                        : "text-ink"
                    }
                  >
                    Err {formatCount(activeMeta.rx_errors)} / {formatCount(activeMeta.tx_errors)}
                  </span>
                  <span className={totalErrDrop > 0 ? "text-warn" : "text-ink-3"}>
                    Drop {formatCount(activeMeta.rx_drops)} / {formatCount(activeMeta.tx_drops)}
                  </span>
                </div>
              </div>
            </div>
          )}
        </TabsContent>
      </Tabs>

      {/* Whisper Borderless Interfaces Table (Desktop) */}
      <section className="hidden border-t border-hairline pt-4 md:block">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[13px] font-semibold text-ink">All interfaces</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full table-fixed border-collapse tabular-nums">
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
              <tr className="border-b border-hairline text-left text-[11px] font-medium text-ink-3">
                <th className="py-[7px] pr-2.5 pl-2.5 font-medium whitespace-nowrap">Interface</th>
                <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Link</th>
                <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Activity</th>
                <th className="px-2.5 py-[7px] text-right font-medium whitespace-nowrap text-rate-up">Upload (TX)</th>
                <th className="px-2.5 py-[7px] text-right font-medium whitespace-nowrap text-rate-down">Download (RX)</th>
                <th className="px-2.5 py-[7px] text-right font-medium whitespace-nowrap">Packets/s</th>
                <th className="px-2.5 py-[7px] text-right font-medium whitespace-nowrap">Cumulative</th>
                <th className="py-[7px] pr-2.5 pl-2.5 text-right font-medium whitespace-nowrap">Err / Drop</th>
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
                    className={cn(
                      "group cursor-pointer border-b border-hairline/75 text-[12px] transition-colors last:border-b-0",
                      selected ? "bg-selected" : "hover:bg-hover",
                    )}
                  >
                    <td className={cn("p-2.5 align-middle", selected ? "rounded-l-md" : "group-hover:rounded-l-md")}>
                      <div className="flex items-center gap-2.5">
                        <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                        <span className="font-medium text-ink">{iface.label}</span>
                        <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                          {iface.iface}
                        </span>
                      </div>
                    </td>
                    <td className="p-2.5 align-middle">
                      <span
                        className={cn(
                          "text-[11px] font-medium tabular-nums",
                          iface.link_up ? "text-ok" : "text-bad",
                        )}
                      >
                        {iface.link_up ? "Up" : "Down"}
                      </span>
                    </td>
                    <td className="p-2.5 align-middle">
                      <MiniSparkline
                        values={spark?.rx ?? []}
                        upValues={spark?.tx ?? []}
                        width={76}
                        height={22}
                      />
                    </td>
                    <td className="p-2.5 text-right align-middle font-medium whitespace-nowrap text-rate-up tabular-nums">
                      ↑ {formatBps(iface.tx_bps)}
                    </td>
                    <td className="p-2.5 text-right align-middle font-medium whitespace-nowrap text-rate-down tabular-nums">
                      ↓ {formatBps(iface.rx_bps)}
                    </td>
                    <td className="p-2.5 text-right align-middle whitespace-nowrap text-ink-2 tabular-nums">
                      {formatPps(iface.rx_pps + iface.tx_pps)}
                    </td>
                    <td className="p-2.5 text-right align-middle whitespace-nowrap text-ink-2 tabular-nums">
                      {formatGb(iface.rx_bytes_total + iface.tx_bytes_total)}
                    </td>
                    <td
                      className={cn(
                        "p-2.5 text-right align-middle whitespace-nowrap tabular-nums",
                        selected ? "rounded-r-md" : "group-hover:rounded-r-md",
                      )}
                    >
                      <span
                        className={
                          errs > 0
                            ? "text-bad"
                            : drops > 0
                              ? "text-warn"
                              : "text-ink-3"
                        }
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

      {/* Mobile Grouped Card */}
      <Card className="gap-0 divide-y divide-hairline rounded-[var(--o5-r-panel)] border border-hairline bg-surface py-0 ring-0 md:hidden">
        {interfaces.map((iface) => {
          const selected = iface.iface === activeIface;
          return (
            <button
              key={iface.iface}
              type="button"
              onClick={() => onSelectIface(iface.iface)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left",
                selected && "bg-selected",
              )}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <StatusDot tone={iface.link_up ? "ok" : "bad"} size="xs" />
                <div className="min-w-0">
                  <div className="font-medium text-ink">{iface.label}</div>
                  <div className="font-mono text-[11px] text-ink-3 tabular-nums">{iface.iface}</div>
                </div>
              </div>
              <div className="text-right text-[12px] tabular-nums">
                <div className="text-rate-up">↑ {formatBps(iface.tx_bps)}</div>
                <div className="text-rate-down">↓ {formatBps(iface.rx_bps)}</div>
              </div>
            </button>
          );
        })}
      </Card>
    </div>
  );
}
