import { Activity, Clock, Cpu, Moon, Shield, Sun, Wifi, WifiOff } from "lucide-react";
import { formatUptime } from "../format";
import type { HelloPayload, SystemSnapshot } from "../types";

interface HeaderProps {
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  wsConnected: boolean;
  agentConnected: boolean;
  dark: boolean;
  onToggleTheme: () => void;
}

export function Header({
  hello,
  system,
  wsConnected,
  agentConnected,
  dark,
  onToggleTheme,
}: HeaderProps) {
  const isLive = wsConnected && agentConnected;

  return (
    <header className="sticky top-0 z-20 border-b border-slate-200/80 bg-white/85 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0b1120]/85">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-500 text-white shadow-sm shadow-emerald-500/20">
            <Shield className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-slate-900 dark:text-white">
                {hello?.hostname ?? "opnsense-os"}
              </h1>
              {hello?.os_version && (
                <span className="hidden rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 sm:inline-block dark:bg-slate-800 dark:text-slate-300">
                  {hello.os_version}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1">
                <Cpu className="h-3.5 w-3.5" />
                {hello ? `${hello.cpu_model} · ${hello.cpu_cores} cores` : "Waiting for agent..."}
              </span>
              {system && (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Clock className="h-3.5 w-3.5" />
                  Uptime {formatUptime(system.uptime_secs)}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <div
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${
              isLive
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : wsConnected
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
            }`}
          >
            {isLive ? (
              <>
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                </span>
                <Activity className="h-3.5 w-3.5" />
                <span>Live · Agent Online</span>
              </>
            ) : wsConnected ? (
              <>
                <Wifi className="h-3.5 w-3.5" />
                <span>Server OK · Agent Offline</span>
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5" />
                <span>Reconnecting…</span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="Toggle color theme"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </div>
    </header>
  );
}
