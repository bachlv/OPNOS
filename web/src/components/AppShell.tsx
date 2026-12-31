import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  Globe,
  Home,
  Laptop,
  Lock,
  Network,
  Pause,
  Play,
  Settings,
  Share2,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { formatMemGbPair } from "../format";
import type { HelloPayload, SystemSnapshot, TransportStatus } from "../types";
import { BrandMark, HalfMoonIcon, StatusDot } from "./ui/Primitives";

export type NavSection =
  | "overview"
  | "topology"
  | "interfaces"
  | "gateways"
  | "clients"
  | "settings";

interface NavItem {
  id: NavSection;
  label: string;
  icon: LucideIcon;
}

const PRIMARY_NAV_ITEMS: NavItem[] = [
  { id: "overview", label: "Overview", icon: Home },
  { id: "topology", label: "Topology", icon: Share2 },
  { id: "interfaces", label: "Interfaces", icon: Network },
  { id: "gateways", label: "Gateways", icon: Globe },
  { id: "clients", label: "Clients", icon: Laptop },
];

const SETTINGS_NAV_ITEM: NavItem = {
  id: "settings",
  label: "Settings",
  icon: Settings,
};

const ALL_NAV_ITEMS: NavItem[] = [...PRIMARY_NAV_ITEMS, SETTINGS_NAV_ITEM];

interface AppShellProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  transport: TransportStatus | null;
  onAdoptAgent: (pubkey: string, hostname?: string) => Promise<boolean>;
  onDismissPendingAgent: (pubkey: string) => Promise<boolean>;
  wsConnected: boolean;
  agentConnected: boolean;
  paused: boolean;
  onTogglePaused: () => void;
  dark: boolean;
  onToggleTheme: () => void;
  fullBleed?: boolean;
  children: ReactNode;
}

export function AppShell({
  activeSection,
  onSelectSection,
  hello,
  system,
  transport,
  onAdoptAgent,
  onDismissPendingAgent,
  wsConnected,
  agentConnected,
  paused,
  onTogglePaused,
  dark,
  onToggleTheme,
  fullBleed = false,
  children,
}: AppShellProps) {
  const mainRef = useRef<HTMLElement>(null);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);

  const pendingAgents = transport?.pending_agents ?? [];

  const handleAdopt = async (pubkey: string, hostname?: string) => {
    setAdoptingKey(pubkey);
    try {
      await onAdoptAgent(pubkey, hostname);
    } finally {
      setAdoptingKey(null);
    }
  };

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }, [activeSection]);

  const isLive = wsConnected && agentConnected;
  const activeItem = ALL_NAV_ITEMS.find((item) => item.id === activeSection) ?? PRIMARY_NAV_ITEMS[0];
  const cpuStr = system ? `${system.cpu_total_pct.toFixed(1)}%` : "";
  const memStr =
    system && system.mem_total_bytes > 0
      ? formatMemGbPair(system.mem_used_bytes, system.mem_total_bytes)
      : "";

  return (
    <div className="flex min-h-dvh w-full flex-col bg-[var(--u5-m-bg)] text-[var(--u5-ink)] md:h-dvh md:overflow-hidden md:bg-[var(--u5-canvas)]">
      {/* ==================== TOP BAR (44px, Exact HomeLab OS Chrome) ==================== */}
      <header className="u5-topbar sticky top-0">
        <div className="flex min-w-0 items-center">
          <button
            type="button"
            onClick={() => onSelectSection("overview")}
            className="u5-brand-cell"
            title="OPNsense OS — Overview"
            aria-label="OPNsense OS Overview"
          >
            <BrandMark size={22} />
          </button>

          <nav className="flex items-center gap-5 pl-3 md:pl-4" aria-label="Active section">
            <span className="u5-top-tab on !cursor-default" aria-current="page">
              {activeItem.label}
            </span>
          </nav>
        </div>

        {/* Centered Subtle Hostname / Brand */}
        <div className="pointer-events-none absolute left-1/2 hidden -translate-x-1/2 items-center gap-2 text-[length:var(--u5-fs-base)] font-medium tracking-tight text-[var(--u5-ink-3)] lg:flex">
          <span>{hello?.hostname ? hello.hostname.replace(/\.(home\.arpa|local|lan)$/i, "") : "OPNsense"}</span>
        </div>

        {/* Right Controls: Live CPU · Mem, Status dot (if offline), Pause, Theme */}
        <div className="flex shrink-0 items-center gap-1 pr-2.5 md:pr-3">
          {!isLive && (
            <span
              className="u5-badge mr-1"
              style={{
                backgroundColor: wsConnected ? "var(--u5-warn-soft)" : "var(--u5-bad-soft)",
                color: wsConnected ? "var(--u5-warn)" : "var(--u5-bad)",
              }}
            >
              <StatusDot tone={wsConnected ? "warn" : "bad"} size="xs" />
              <span className="hidden sm:inline">{wsConnected ? "Agent offline" : "Reconnecting"}</span>
            </span>
          )}

          {(cpuStr || memStr) && (
            <button
              type="button"
              onClick={() => onSelectSection("overview")}
              className="u5-mono mr-2 hidden items-center gap-1.5 whitespace-nowrap text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)] transition-colors hover:text-[var(--u5-ink)] sm:inline-flex"
              title={
                isLive && transport?.encrypted
                  ? `Encrypted via ${transport.protocol}${transport.active_agent_fingerprint ? ` · Agent ${transport.active_agent_fingerprint}` : ""}`
                  : "Live CPU and memory"
              }
            >
              {isLive && !paused && <StatusDot tone="ok" size="xs" />}
              {isLive && transport?.encrypted && (
                <Lock size={11} strokeWidth={2.2} className="text-[var(--u5-ok)]" />
              )}
              {cpuStr && <span>CPU {cpuStr}</span>}
              {cpuStr && memStr && <span className="opacity-50">·</span>}
              {memStr && <span>{memStr}</span>}
            </button>
          )}

          <button
            type="button"
            onClick={onTogglePaused}
            title={paused ? "Resume live updates" : "Pause live updates"}
            aria-label={paused ? "Resume live updates" : "Pause live updates"}
            className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer ${
              paused
                ? "bg-[var(--u5-warn-soft)] text-[var(--u5-warn)]"
                : "text-[var(--u5-ink-2)] hover:bg-[var(--u5-hover)] hover:text-[var(--u5-ink)]"
            }`}
          >
            {paused ? <Play size={14} /> : <Pause size={14} />}
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            title={dark ? "Switch to light theme" : "Switch to dark theme"}
            aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--u5-ink-2)] transition-colors hover:bg-[var(--u5-hover)] hover:text-[var(--u5-ink)] cursor-pointer"
          >
            <HalfMoonIcon size={15.5} />
          </button>
        </div>
      </header>

      {/* Paused / Disconnected Thin Banners */}
      {paused && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2.5 border-b border-[var(--u5-hairline)] bg-[var(--u5-warn-soft)] px-4 py-1 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-warn)]"
        >
          <span>Live telemetry paused — showing frozen snapshot</span>
          <button
            type="button"
            onClick={onTogglePaused}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--u5-surface)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--u5-ink)] shadow-xs transition hover:bg-[var(--u5-hover)] cursor-pointer"
          >
            <Play size={10} />
            <span>Resume</span>
          </button>
        </div>
      )}

      {!wsConnected && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--u5-hairline)] bg-[var(--u5-bad-soft)] px-4 py-1 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-bad)]"
        >
          <Activity size={13} />
          <span>Connection to opnsense-server lost — reconnecting automatically…</span>
        </div>
      )}

      {pendingAgents.length > 0 && activeSection !== "settings" && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-[var(--u5-hairline)] bg-[var(--u5-blue-soft)] px-4 py-1.5 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink)]"
        >
          {pendingAgents.map((agent) => (
            <div key={agent.pubkey} className="flex items-center gap-2">
              <ShieldCheck size={14} className="shrink-0 text-[var(--u5-blue)]" />
              <span className="font-medium">Ready to adopt</span>
              <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                {agent.hostname ?? "opnsense-agent"} · {agent.fingerprint}
              </span>
              <button
                type="button"
                disabled={adoptingKey === agent.pubkey}
                onClick={() => void handleAdopt(agent.pubkey, agent.hostname)}
                className="inline-flex items-center rounded-full bg-[var(--u5-blue)] px-2.5 py-0.5 text-[11px] font-semibold text-white transition hover:bg-[var(--u5-blue-hover)] disabled:opacity-60 cursor-pointer"
              >
                {adoptingKey === agent.pubkey ? "Adopting…" : "Adopt"}
              </button>
              <button
                type="button"
                onClick={() => void onDismissPendingAgent(agent.pubkey)}
                className="text-[11px] font-medium text-[var(--u5-ink-3)] transition hover:text-[var(--u5-ink)] cursor-pointer"
              >
                Dismiss
              </button>
              <button
                type="button"
                onClick={() => onSelectSection("settings")}
                className="text-[11px] font-medium text-[var(--u5-blue)] transition hover:underline cursor-pointer"
              >
                Manage
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ==================== SHELL BODY (50px Slim Left Rail + Main Workspace) ==================== */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="u5-rail hidden md:flex" aria-label="Primary navigation">
          {PRIMARY_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={`u5-rail-btn ${active ? "on" : ""}`}
              >
                <Icon size={18} strokeWidth={active ? 2 : 1.7} />
              </button>
            );
          })}

          <div className="flex-1" />

          <button
            type="button"
            onClick={() => onSelectSection("settings")}
            title={
              pendingAgents.length > 0
                ? `Settings (${pendingAgents.length} pending adoption)`
                : "Settings"
            }
            aria-label="Settings"
            aria-current={activeSection === "settings" ? "page" : undefined}
            className={`u5-rail-btn relative ${activeSection === "settings" ? "on" : ""}`}
          >
            <Settings size={18} strokeWidth={activeSection === "settings" ? 2 : 1.7} />
            {pendingAgents.length > 0 && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--u5-blue)]"
              />
            )}
          </button>
        </aside>

        {/* Main Scroll Container */}
        {fullBleed ? (
          <main
            ref={mainRef}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[calc(84px+env(safe-area-inset-bottom))] md:overflow-hidden md:pb-0"
          >
            {children}
          </main>
        ) : (
          <main
            ref={mainRef}
            className="u5-main-scroll flex-1 pb-[calc(84px+env(safe-area-inset-bottom))] md:pb-0"
          >
            <div className="u5-page">{children}</div>
          </main>
        )}
      </div>

      {/* ==================== MOBILE FLOATING BOTTOM DOCK ==================== */}
      <nav aria-label="Mobile navigation" className="u5-m-dock-wrap md:hidden">
        <div role="tablist" className="u5-m-dock-pill">
          {ALL_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            const showPendingDot = item.id === "settings" && pendingAgents.length > 0;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectSection(item.id)}
                className={`u5-m-dock-btn ${active ? "on" : ""}`}
                aria-label={item.label}
                title={item.label}
              >
                <Icon size={19} strokeWidth={active ? 2.1 : 1.75} />
                {showPendingDot && <span aria-hidden="true" className="u5-m-dock-badge" />}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
