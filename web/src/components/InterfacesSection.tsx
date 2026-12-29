import { useMemo } from "react";
import { ArrowDown, ArrowUp, Network } from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatBps, formatBytes, formatPps, formatTimeShort } from "../format";
import type { HistoryPoint, HistoryRange, InterfaceRate } from "../types";

const RANGES: HistoryRange[] = ["2m", "15m", "1h", "6h", "24h"];

interface InterfacesSectionProps {
  interfaces: InterfaceRate[];
  history: HistoryPoint[];
  selectedIface: string;
  onSelectIface: (iface: string) => void;
  range: HistoryRange;
  onChangeRange: (range: HistoryRange) => void;
  historyLoading: boolean;
  dark: boolean;
}

export function InterfacesSection({
  interfaces,
  history,
  selectedIface,
  onSelectIface,
  range,
  onChangeRange,
  historyLoading,
  dark,
}: InterfacesSectionProps) {
  const activeIface = useMemo(() => {
    if (interfaces.some((i) => i.iface === selectedIface)) return selectedIface;
    return interfaces[0]?.iface ?? "pppoe0";
  }, [interfaces, selectedIface]);

  const activeMeta = interfaces.find((i) => i.iface === activeIface);

  const chartData = useMemo(() => {
    const includeSeconds = range === "2m" || range === "15m";
    return history.map((pt) => {
      const found = pt.interfaces.find((i) => i.iface === activeIface);
      return {
        ts: pt.ts_unix_ms,
        time: formatTimeShort(pt.ts_unix_ms, includeSeconds),
        rx: found?.rx_bps ?? 0,
        tx: found?.tx_bps ?? 0,
      };
    });
  }, [history, activeIface, range]);

  const axisColor = dark ? "#94a3b8" : "#64748b";
  const gridColor = dark ? "rgba(148, 163, 184, 0.12)" : "rgba(100, 116, 139, 0.14)";

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-emerald-500" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            Live Interfaces
          </h2>
          <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
            {interfaces.length}
          </span>
        </div>
      </div>

      {/* Interface Cards Grid */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {interfaces.map((iface) => {
          const isSelected = iface.iface === activeIface;
          return (
            <button
              key={iface.iface}
              type="button"
              onClick={() => onSelectIface(iface.iface)}
              className={`group rounded-2xl border p-3.5 text-left transition ${
                isSelected
                  ? "border-emerald-500/70 bg-emerald-500/[0.06] ring-1 ring-emerald-500/30 dark:border-emerald-500/60 dark:bg-emerald-500/10"
                  : "border-slate-200/80 bg-white hover:border-slate-300 dark:border-slate-800/80 dark:bg-slate-900/70 dark:hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      iface.link_up ? "bg-emerald-500" : "bg-rose-500"
                    }`}
                  />
                  <span className="text-sm font-semibold text-slate-900 dark:text-white">
                    {iface.label}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
                  {iface.iface}
                </span>
              </div>

              <div className="mt-3 space-y-1.5 tabular-nums">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                    <ArrowDown className="h-3.5 w-3.5" />
                    RX
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {formatBps(iface.rx_bps)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1 font-medium text-sky-600 dark:text-sky-400">
                    <ArrowUp className="h-3.5 w-3.5" />
                    TX
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {formatBps(iface.tx_bps)}
                  </span>
                </div>
              </div>

              <div className="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2 text-[11px] text-slate-400 tabular-nums dark:border-slate-800/80 dark:text-slate-500">
                <span>{formatPps(iface.rx_pps + iface.tx_pps)}</span>
                <span>
                  {formatBytes(iface.rx_bytes_total)} / {formatBytes(iface.tx_bytes_total)}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {/* Interactive Time-Series Chart */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                {activeMeta ? `${activeMeta.label} (${activeMeta.iface})` : activeIface} Throughput
              </h3>
              {historyLoading && (
                <span className="text-xs text-slate-400">Loading…</span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-4 text-xs tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                RX {activeMeta ? formatBps(activeMeta.rx_bps) : "—"}
              </span>
              <span className="inline-flex items-center gap-1.5 text-sky-600 dark:text-sky-400">
                <span className="h-2 w-2 rounded-full bg-sky-500" />
                TX {activeMeta ? formatBps(activeMeta.tx_bps) : "—"}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-xl bg-slate-100 p-0.5 dark:bg-slate-800/80">
              {RANGES.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => onChangeRange(r)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                    range === r
                      ? "bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white"
                      : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="h-64 w-full">
          {chartData.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-slate-400">
              Waiting for telemetry samples…
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
                <defs>
                  <linearGradient id="rxGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="txGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                <XAxis
                  dataKey="time"
                  stroke={axisColor}
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={36}
                />
                <YAxis
                  stroke={axisColor}
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  width={76}
                  tickFormatter={(v: number) => formatBps(v)}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: dark ? "#0f172a" : "#ffffff",
                    borderColor: dark ? "#334155" : "#e2e8f0",
                    borderRadius: "0.75rem",
                    fontSize: "12px",
                  }}
                  formatter={(value: number, name: string) => [
                    formatBps(value),
                    name === "rx" ? "RX Download" : "TX Upload",
                  ]}
                  labelFormatter={(label) => `Time: ${label}`}
                />
                <Area
                  type="monotone"
                  dataKey="rx"
                  stroke="#10b981"
                  strokeWidth={2}
                  fill="url(#rxGrad)"
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="tx"
                  stroke="#0ea5e9"
                  strokeWidth={2}
                  fill="url(#txGrad)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </section>
  );
}
