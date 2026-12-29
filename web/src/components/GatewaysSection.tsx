import { Globe, Radio } from "lucide-react";
import type { GatewayStatus } from "../types";

interface GatewaysSectionProps {
  gateways: GatewayStatus[];
}

export function GatewaysSection({ gateways }: GatewaysSectionProps) {
  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2">
        <Globe className="h-4 w-4 text-sky-500" />
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
          Gateways & WAN Latency
        </h2>
        <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
          {gateways.length}
        </span>
      </div>

      {gateways.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 p-6 text-center text-sm text-slate-400 dark:border-slate-800">
          No gateways or WAN probes reported yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {gateways.map((gw) => {
            const badge =
              gw.status === "up"
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                : gw.status === "degraded"
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                  : "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30";

            return (
              <div
                key={`${gw.source}-${gw.name}`}
                className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                      {gw.name}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400 dark:text-slate-500">
                      <Radio className="h-3 w-3" />
                      <span>{gw.source === "dpinger" ? "dpinger" : gw.target ?? "TCP probe"}</span>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${badge}`}
                  >
                    {gw.status}
                  </span>
                </div>

                <div className="mt-4 grid grid-cols-3 gap-2 tabular-nums">
                  <div>
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">RTT</div>
                    <div className="text-base font-semibold text-slate-900 dark:text-white">
                      {gw.status === "down" ? "—" : `${gw.rtt_ms.toFixed(1)}`}
                      {gw.status !== "down" && (
                        <span className="ml-0.5 text-[10px] font-normal text-slate-400">ms</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">Jitter</div>
                    <div className="text-base font-semibold text-slate-700 dark:text-slate-200">
                      {gw.status === "down" ? "—" : `${gw.stddev_ms.toFixed(1)}`}
                      {gw.status !== "down" && (
                        <span className="ml-0.5 text-[10px] font-normal text-slate-400">ms</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">Loss</div>
                    <div
                      className={`text-base font-semibold ${
                        gw.loss_pct > 0
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-slate-700 dark:text-slate-200"
                      }`}
                    >
                      {gw.loss_pct.toFixed(0)}%
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
