import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Globe,
  Laptop,
  LayoutDashboard,
  Moon,
  Network,
  Pause,
  Play,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { formatUptime } from "../format";
import type { HelloPayload, SystemSnapshot } from "../types";
import { BrandMark, StatusDot } from "./ui/Primitives";

export type NavSection = "overview" | "interfaces" | "gateways" | "devices";

interface NavItem {
  id: NavSection;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
  badge?: string;
}

interface AppShellProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  wsConnected: boolean;
  agentConnected: boolean;
  paused: boolean;
  onTogglePaused: () => void;
  dark: boolean;
  onToggleTheme: () => void;
  counts: {
    interfaces: number;
    gatewaysUp: number;
    gatewaysTotal: number;
    devicesOnline: number;
  };
  children: React.ReactNode;
}

export function AppShell({
  activeSection,
  onSelectSection,
  hello,
  system,
  wsConnected,
  agentConnected,
  paused,
  onTogglePaused,
  dark,
  onToggleTheme,
  counts,
  children,
}: AppShellProps) {
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("opnsense-os-rail-collapsed") === "1";
    } catch {
      return false;
    }
  });

  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }, [activeSection]);

  const toggleRail = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("opnsense-os-rail-collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const navItems: NavItem[] = [
    { id: "overview", label: "Overview", shortLabel: "Overview", icon: LayoutDashboard },
    {
      id: "interfaces",
      label: "Interfaces",
      shortLabel: "Interfaces",
      icon: Network,
      badge: counts.interfaces > 0 ? String(counts.interfaces) : undefined,
    },
    {
      id: "gateways",
      label: "Gateways",
      shortLabel: "Gateways",
      icon: Globe,
      badge:
        counts.gatewaysTotal > 0
          ? `${counts.gatewaysUp}/${counts.gatewaysTotal}`
          : undefined,
    },
    {
      id: "devices",
      label: "Devices",
      shortLabel: "Devices",
      icon: Laptop,
      badge: counts.devicesOnline > 0 ? String(counts.devicesOnline) : undefined,
    },
  ];

  const isLive = wsConnected && agentConnected;
  const connTone = isLive ? "ok" : wsConnected ? "warn" : "bad";
  const connLabel = isLive
    ? "Live"
    : wsConnected
      ? "Agent Offline"
      : "Reconnecting";

  const memPct =
    system && system.mem_total_bytes > 0
      ? Math.round((system.mem_used_bytes / system.mem_total_bytes) * 100)
      : null;

  return (
    <div className="flex min-h-dvh w-full flex-col bg-[var(--u5-m-bg)] text-[var(--u5-ink)] md:h-dvh md:overflow-hidden md:bg-[var(--u5-canvas)]">
      {/* ==================== TOP HEADER BAR (Desktop + Mobile) ==================== */}
      <header className="u5-topbar sticky top-0 px-3 md:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={() => onSelectSection("overview")}
            className="flex items-center gap-2 rounded-[var(--u5-r-sm)] py-1 pr-1.5 transition hover:opacity-85"
            aria-label="OPNsense OS Home"
          >
            <BrandMark size={24} />
            <span className="text-[length:var(--u5-fs-md)] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
              OPNsense OS
            </span>
          </button>

          {hello?.hostname && (
            <>
              <span className="hidden text-[var(--u5-border-strong)] sm:inline">/</span>
              <span className="u5-mono hidden truncate text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)] sm:inline">
                {hello.hostname}
              </span>
            </>
          )}
        </div>

        {/* Right Controls */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* Compact Live System Stats on Desktop */}
          {system && (
            <div className="u5-mono mr-1 hidden items-center gap-3 rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)] px-2.5 py-1 text-[11px] text-[var(--u5-ink-2)] lg:inline-flex">
              <span>
                CPU <strong className="font-semibold text-[var(--u5-ink)]">{system.cpu_total_pct.toFixed(1)}%</strong>
              </span>
              {memPct !== null && (
                <span>
                  MEM <strong className="font-semibold text-[var(--u5-ink)]">{memPct}%</strong>
                </span>
              )}
              <span>
                UP <strong className="font-semibold text-[var(--u5-ink)]">{formatUptime(system.uptime_secs)}</strong>
              </span>
            </div>
          )}

          {/* Live WebSocket / Agent Status Pill */}
          <div
            className="u5-badge border"
            style={{
              backgroundColor:
                connTone === "ok"
                  ? "var(--u5-ok-soft)"
                  : connTone === "warn"
                    ? "var(--u5-warn-soft)"
                    : "var(--u5-bad-soft)",
              color:
                connTone === "ok"
                  ? "var(--u5-ok)"
                  : connTone === "warn"
                    ? "var(--u5-warn)"
                    : "var(--u5-bad)",
              borderColor:
                connTone === "ok"
                  ? "color-mix(in srgb, var(--u5-ok) 25%, transparent)"
                  : connTone === "warn"
                    ? "color-mix(in srgb, var(--u5-warn) 25%, transparent)"
                    : "color-mix(in srgb, var(--u5-bad) 25%, transparent)",
            }}
            title={
              isLive
                ? "WebSocket connected & OPNsense agent streaming"
                : wsConnected
                  ? "Server connected; waiting for OPNsense agent"
                  : "WebSocket disconnected; reconnecting automatically"
            }
          >
            <StatusDot tone={connTone} pulse={isLive && !paused} size="xs" />
            <span className="hidden xs:inline sm:inline">{connLabel}</span>
          </div>

          {/* Pause / Resume Live Updates */}
          <button
            type="button"
            onClick={onTogglePaused}
            aria-label={paused ? "Resume live updates" : "Pause live updates"}
            title={paused ? "Resume live updates" : "Pause live updates"}
            className={`u5-btn u5-btn-icon u5-btn-ghost ${paused ? "!bg-[var(--u5-warn-soft)] !text-[var(--u5-warn)]" : ""}`}
          >
            {paused ? <Play size={14} /> : <Pause size={14} />}
          </button>

          {/* Theme Toggle */}
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
            title={dark ? "Switch to light mode" : "Switch to dark mode"}
            className="u5-btn u5-btn-icon u5-btn-ghost"
          >
            {dark ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      {/* Subtle status banners when paused or disconnected */}
      {paused && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2.5 border-b border-[var(--u5-hairline)] bg-[var(--u5-warn-soft)] px-4 py-1.5 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-warn)]"
        >
          <span>Live telemetry paused — showing frozen snapshot</span>
          <button
            type="button"
            onClick={onTogglePaused}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--u5-surface)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--u5-ink)] shadow-xs transition hover:bg-[var(--u5-hover)]"
          >
            <Play size={10} />
            <span>Resume</span>
          </button>
        </div>
      )}

      {!wsConnected && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--u5-hairline)] bg-[var(--u5-bad-soft)] px-4 py-1.5 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-bad)]"
        >
          <Activity size={13} />
          <span>Connection to opnsense-server lost — reconnecting automatically…</span>
        </div>
      )}

      {/* ==================== SHELL BODY ==================== */}
      <div className="flex min-h-0 flex-1">
        {/* Desktop Left Navigation Rail */}
        <aside
          aria-label="Primary Navigation"
          className="u5-rail hidden md:flex"
          style={{ width: railCollapsed ? 56 : 196 }}
        >
          <div className="flex flex-col gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  aria-current={active ? "page" : undefined}
                  title={railCollapsed ? item.label : undefined}
                  className={`u5-rail-item ${active ? "on" : ""} ${railCollapsed ? "collapsed" : ""}`}
                >
                  <Icon size={17} strokeWidth={active ? 2.1 : 1.75} />
                  {!railCollapsed && (
                    <>
                      <span className="flex-1 text-left">{item.label}</span>
                      {item.badge && (
                        <span
                          className="u5-mono rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: active
                              ? "color-mix(in srgb, var(--u5-blue) 14%, transparent)"
                              : "var(--u5-subtle)",
                            color: active ? "var(--u5-blue)" : "var(--u5-ink-3)",
                          }}
                        >
                          {item.badge}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex-1" />

          {/* Hardware Summary Chip when expanded */}
          {!railCollapsed && hello && (
            <div className="mb-2 rounded-[var(--u5-r-sm)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)]/70 px-2.5 py-2">
              <div className="truncate text-[11px] font-semibold text-[var(--u5-ink)]">
                {hello.cpu_model}
              </div>
              <div className="u5-mono mt-0.5 truncate text-[10px] text-[var(--u5-ink-3)]">
                {hello.os_version}
              </div>
              <div className="u5-mono mt-1 flex items-center justify-between text-[10px] text-[var(--u5-ink-3)]">
                <span>{hello.cpu_cores} cores</span>
                <span>v{hello.agent_version}</span>
              </div>
            </div>
          )}

          {/* Collapse / Expand Rail Button */}
          <button
            type="button"
            onClick={toggleRail}
            aria-label={railCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={railCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            className={`u5-rail-item text-[var(--u5-ink-3)] ${railCollapsed ? "collapsed" : ""}`}
          >
            {railCollapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
            {!railCollapsed && <span className="text-[12px]">Collapse</span>}
          </button>
        </aside>

        {/* Main Scrollable Content Area */}
        <main
          ref={mainRef}
          className="u5-main-scroll flex-1 pb-[calc(84px+env(safe-area-inset-bottom))] md:pb-0"
        >
          <div className="u5-page">{children}</div>
        </main>
      </div>

      {/* ==================== MOBILE FLOATING LIQUID-GLASS BOTTOM DOCK ==================== */}
      <nav aria-label="Mobile Navigation" className="u5-m-dock-wrap md:hidden">
        <div role="tablist" className="u5-m-dock-pill">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectSection(item.id)}
                className={`u5-m-dock-btn ${active ? "on" : ""}`}
              >
                <Icon size={19} strokeWidth={active ? 2.1 : 1.75} />
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
