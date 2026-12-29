import { Cpu, Gauge, MemoryStick } from "lucide-react";
import { formatBytes } from "../format";
import type { HelloPayload, SystemSnapshot } from "../types";

interface SystemStripProps {
  system: SystemSnapshot | null;
  hello: HelloPayload | null;
}

export function SystemStrip({ system, hello }: SystemStripProps) {
  const cores = hello?.cpu_cores ?? 4;
  const cpuTotal = system?.cpu_total_pct ?? 0;
  const cpuUser = system?.cpu_user_pct ?? 0;
  const cpuSys = system?.cpu_sys_pct ?? 0;
  const cpuIntr = system?.cpu_intr_pct ?? 0;
  const cpuNice = system?.cpu_nice_pct ?? 0;

  const memTotal = system?.mem_total_bytes ?? hello?.total_mem_bytes ?? 1;
  const memUsed = system?.mem_used_bytes ?? 0;
  const memActive = system?.mem_active_bytes ?? 0;
  const memWired = system?.mem_wired_bytes ?? 0;
  const memInactive = system?.mem_inactive_bytes ?? 0;
  const memFree = system?.mem_free_bytes ?? 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;

  const activePct = memTotal > 0 ? (memActive / memTotal) * 100 : 0;
  const wiredPct = memTotal > 0 ? (memWired / memTotal) * 100 : 0;
  const inactivePct = memTotal > 0 ? (memInactive / memTotal) * 100 : 0;

  const load1 = system?.load_1m ?? 0;
  const load5 = system?.load_5m ?? 0;
  const load15 = system?.load_15m ?? 0;
  const loadRatio = Math.min((load1 / Math.max(cores, 1)) * 100, 100);
  const loadStatus =
    load1 / Math.max(cores, 1) > 0.85
      ? { label: "High", cls: "text-rose-500 bg-rose-500/10" }
      : load1 / Math.max(cores, 1) > 0.5
        ? { label: "Moderate", cls: "text-amber-500 bg-amber-500/10" }
        : { label: "Nominal", cls: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10" };

  return (
    <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
      {/* CPU Card */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Cpu className="h-4 w-4 text-emerald-500" />
            CPU Usage
          </div>
          <span className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-white">
            {cpuTotal.toFixed(1)}%
          </span>
        </div>

        <div className="mt-3 flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <div
            style={{ width: `${Math.min(cpuUser, 100)}%` }}
            className="bg-emerald-500 transition-all duration-300"
            title={`User: ${cpuUser.toFixed(1)}%`}
          />
          <div
            style={{ width: `${Math.min(cpuSys, 100)}%` }}
            className="bg-amber-500 transition-all duration-300"
            title={`Sys: ${cpuSys.toFixed(1)}%`}
          />
          <div
            style={{ width: `${Math.min(cpuIntr, 100)}%` }}
            className="bg-rose-500 transition-all duration-300"
            title={`Intr: ${cpuIntr.toFixed(1)}%`}
          />
          <div
            style={{ width: `${Math.min(cpuNice, 100)}%` }}
            className="bg-violet-500 transition-all duration-300"
            title={`Nice: ${cpuNice.toFixed(1)}%`}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 tabular-nums dark:text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            User {cpuUser.toFixed(1)}%
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-500" />
            Sys {cpuSys.toFixed(1)}%
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-rose-500" />
            Intr {cpuIntr.toFixed(1)}%
          </span>
        </div>
      </div>

      {/* Load Average Card */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <Gauge className="h-4 w-4 text-sky-500" />
            Load Average
          </div>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${loadStatus.cls}`}>
            {loadStatus.label}
          </span>
        </div>

        <div className="mt-2.5 grid grid-cols-3 gap-2 tabular-nums">
          {[
            { label: "1 min", value: load1 },
            { label: "5 min", value: load5 },
            { label: "15 min", value: load15 },
          ].map((item) => (
            <div
              key={item.label}
              className="rounded-xl bg-slate-50 px-2.5 py-2 dark:bg-slate-800/60"
            >
              <div className="text-[11px] text-slate-500 dark:text-slate-400">{item.label}</div>
              <div className="text-lg font-semibold text-slate-900 dark:text-white">
                {item.value.toFixed(2)}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-2.5 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              style={{ width: `${loadRatio}%` }}
              className="h-full rounded-full bg-sky-500 transition-all duration-300"
            />
          </div>
          <span className="tabular-nums">{cores} cores</span>
        </div>
      </div>

      {/* Memory Card */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <MemoryStick className="h-4 w-4 text-cyan-500" />
            Memory
          </div>
          <div className="text-right tabular-nums">
            <span className="text-2xl font-semibold text-slate-900 dark:text-white">
              {memPct.toFixed(0)}%
            </span>
            <span className="ml-1.5 text-xs text-slate-500 dark:text-slate-400">
              {formatBytes(memUsed)} / {formatBytes(memTotal)}
            </span>
          </div>
        </div>

        <div className="mt-3 flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <div
            style={{ width: `${Math.min(activePct, 100)}%` }}
            className="bg-cyan-500 transition-all duration-300"
            title={`Active: ${formatBytes(memActive)}`}
          />
          <div
            style={{ width: `${Math.min(wiredPct, 100)}%` }}
            className="bg-indigo-500 transition-all duration-300"
            title={`Wired: ${formatBytes(memWired)}`}
          />
          <div
            style={{ width: `${Math.min(inactivePct, 100)}%` }}
            className="bg-slate-400/70 transition-all duration-300 dark:bg-slate-600"
            title={`Inactive: ${formatBytes(memInactive)}`}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 tabular-nums dark:text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-cyan-500" />
            Active {formatBytes(memActive)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-indigo-500" />
            Wired {formatBytes(memWired)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-slate-400 dark:bg-slate-600" />
            Inact {formatBytes(memInactive)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-slate-200 dark:bg-slate-800" />
            Free {formatBytes(memFree)}
          </span>
        </div>
      </div>
    </section>
  );
}
