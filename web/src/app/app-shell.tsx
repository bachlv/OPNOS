import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  History,
  Globe,
  Home,
  Laptop,
  Lock,
  LogOut,
  Network,
  Pause,
  Play,
  Settings,
  Share2,
  ShieldCheck,
  type InterfaceIcon,
} from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipHint,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatMemGbPair } from "@/lib/format";
import type { HelloPayload, SystemSnapshot, TransportStatus } from "@/lib/types";
import { BrandMark } from "@/components/ui/brand-mark";
import { HalfMoonIcon } from "@/components/ui/half-moon-icon";
import { StatusDot } from "@/components/ui/status-dot";

export type NavSection =
  | "overview"
  | "topology"
  | "interfaces"
  | "gateways"
  | "clients"
  | "timeline"
  | "settings";

interface NavItem {
  id: NavSection;
  label: string;
  icon: InterfaceIcon;
}

const PRIMARY_NAV_ITEMS: NavItem[] = [
  { id: "overview", label: "Overview", icon: Home },
  { id: "topology", label: "Topology", icon: Share2 },
  { id: "interfaces", label: "Interfaces", icon: Network },
  { id: "gateways", label: "Gateways", icon: Globe },
  { id: "clients", label: "Clients", icon: Laptop },
  { id: "timeline", label: "Timeline", icon: History },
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
  onSignOut: () => Promise<void>;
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
  onSignOut,
  fullBleed = false,
  children,
}: AppShellProps) {
  const mainRef = useRef<HTMLElement>(null);
  const [adoptingKey, setAdoptingKey] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  const pendingAgents = transport?.pending_agents ?? [];

  const handleSignOut = async () => {
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      await onSignOut();
    } catch {
      setSignOutFailed(true);
      setSigningOut(false);
    }
  };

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
    <div className="flex min-h-dvh w-full flex-col bg-m-bg text-ink md:h-dvh md:overflow-hidden md:bg-canvas">
      {/* ==================== TOP BAR (44px, Crisp HomeLab OS Chrome) ==================== */}
      <header className="sticky top-0 z-40 flex h-[44px] shrink-0 items-center justify-between border-b border-hairline bg-surface">
        <div className="flex min-w-0 items-center">
          <TooltipHint content="OPNOS — Overview">
            <button
              type="button"
              onClick={() => onSelectSection("overview")}
              className="flex h-[44px] w-[50px] shrink-0 cursor-pointer items-center justify-center transition-[background-color,transform] duration-150 hover:bg-hover active:scale-92"
              aria-label="OPNOS Overview"
            >
              <BrandMark size={22} />
            </button>
          </TooltipHint>

          <nav className="flex items-center gap-5 pl-3 md:pl-4" aria-label="Active section">
            <span
              className="relative inline-flex h-[44px] items-center px-0.5 text-[13px] font-medium whitespace-nowrap text-blue after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:rounded-t-[2px] after:bg-blue"
              aria-current="page"
            >
              {activeItem.label}
            </span>
          </nav>
        </div>

        {/* Centered Subtle Hostname / Brand */}
        <div className="pointer-events-none absolute left-1/2 hidden -translate-x-1/2 items-center gap-2 text-[13px] font-medium tracking-tight text-ink-3 lg:flex">
          <span>
            {hello?.hostname ? hello.hostname.replace(/\.(home\.arpa|local|lan)$/i, "") : "OPNsense"}
          </span>
        </div>

        {/* Right Controls: Live CPU · Mem, Status badge (if offline), Pause, Theme */}
        <div className="flex shrink-0 items-center gap-1 pr-2.5 md:pr-3">
          {!isLive && (
            <Badge variant={wsConnected ? "warn" : "bad"} className="mr-1">
              <StatusDot tone={wsConnected ? "warn" : "bad"} size="xs" />
              <span className="hidden sm:inline">
                {wsConnected ? "Agent offline" : "Reconnecting"}
              </span>
            </Badge>
          )}

          {(cpuStr || memStr) && (
            <TooltipHint content={
                isLive && transport?.encrypted
                  ? `Encrypted via ${transport.protocol}${transport.active_agent_fingerprint ? ` · Agent ${transport.active_agent_fingerprint}` : ""}`
                  : "Live CPU and memory"
              }>
              <button
                type="button"
                onClick={() => onSelectSection("overview")}
                className="mr-2 hidden cursor-pointer items-center gap-1.5 text-[12px] whitespace-nowrap text-ink-3 tabular-nums transition-colors hover:text-ink sm:inline-flex"
              >
                {isLive && !paused && <StatusDot tone="ok" size="xs" />}
                {isLive && transport?.encrypted && (
                  <Lock size={11} strokeWidth={2.2} className="text-ok" />
                )}
                {cpuStr && <span>CPU {cpuStr}</span>}
                {cpuStr && memStr && <span className="opacity-50">·</span>}
                {memStr && <span>{memStr}</span>}
              </button>
            </TooltipHint>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-lg"
                  onClick={onTogglePaused}
                  aria-label={paused ? "Resume live updates" : "Pause live updates"}
                  className={cn(
                    "size-8 rounded-full",
                    paused
                      ? "bg-warn-soft text-warn hover:bg-warn-soft/80 hover:text-warn"
                      : "text-ink-2 hover:bg-hover hover:text-ink",
                  )}
                />
              }
            >
              {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {paused ? "Resume live updates" : "Pause live updates"}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-lg"
                  onClick={onToggleTheme}
                  aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
                  className="size-8 rounded-full text-ink-2 hover:bg-hover hover:text-ink"
                />
              }
            >
              <HalfMoonIcon size={15.5} />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {dark ? "Switch to light theme" : "Switch to dark theme"}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger render={
              <Button type="button" variant="ghost" size="icon-lg" onClick={handleSignOut} aria-label="Sign out" disabled={signingOut} className="size-8" />
            }>
              <LogOut />
            </TooltipTrigger>
            <TooltipContent side="bottom">Sign out</TooltipContent>
          </Tooltip>
        </div>
      </header>

      {signOutFailed && (
        <p role="alert" className="bg-bad-soft px-4 py-1 text-center text-xs text-bad">
          Could not sign out. Try again.
        </p>
      )}

      {/* Paused / Disconnected Thin Banners */}
      {paused && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2.5 border-b border-hairline bg-warn-soft px-4 py-1 text-[12px] font-medium text-warn"
        >
          <span>Live telemetry paused — showing frozen snapshot</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onTogglePaused}
            className="h-5 rounded-full border-border bg-surface px-2.5 text-[11px] font-semibold text-ink shadow-xs hover:bg-hover"
          >
            <Play className="size-2.5" />
            <span>Resume</span>
          </Button>
        </div>
      )}

      {!wsConnected && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-hairline bg-bad-soft px-4 py-1 text-[12px] font-medium text-bad"
        >
          <Activity size={13} />
          <span>Connection to opnos-server lost — reconnecting automatically…</span>
        </div>
      )}

      {pendingAgents.length > 0 && activeSection !== "settings" && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-hairline bg-blue-soft px-4 py-1.5 text-[12px] text-ink"
        >
          {pendingAgents.map((agent) => (
            <div key={agent.pubkey} className="flex items-center gap-2">
              <ShieldCheck size={14} className="shrink-0 text-blue" />
              <span className="font-medium">Ready to adopt</span>
              <span className="text-[11px] text-ink-2 tabular-nums">
                {agent.hostname ?? "opnos-agent"} · {agent.fingerprint}
              </span>
              <Button
                type="button"
                size="xs"
                disabled={adoptingKey === agent.pubkey}
                onClick={() => void handleAdopt(agent.pubkey, agent.hostname)}
                className="h-5 rounded-full px-2.5 text-[11px] font-semibold"
              >
                {adoptingKey === agent.pubkey ? "Adopting…" : "Adopt"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void onDismissPendingAgent(agent.pubkey)}
                className="h-5 px-1.5 text-[11px] font-medium text-ink-3 hover:text-ink"
              >
                Dismiss
              </Button>
              <Button
                type="button"
                variant="link"
                size="xs"
                onClick={() => onSelectSection("settings")}
                className="h-5 px-1 text-[11px] font-medium text-blue"
              >
                Manage
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* ==================== SHELL BODY (50px Slim Left Rail + Main Workspace) ==================== */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          className="z-30 hidden h-full w-[50px] shrink-0 flex-col items-center gap-1 overflow-y-auto overscroll-y-contain border-r border-hairline bg-surface pt-2.5 pb-3 md:flex"
          aria-label="Primary navigation"
        >
          {PRIMARY_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <Tooltip key={item.id}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => onSelectSection(item.id)}
                      aria-label={item.label}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "inline-flex size-[34px] cursor-pointer items-center justify-center rounded-md transition-colors duration-150",
                        active
                          ? "bg-selected text-blue"
                          : "text-[#788292] hover:bg-hover hover:text-ink",
                      )}
                    />
                  }
                >
                  <Icon size={18} strokeWidth={active ? 2 : 1.7} />
                </TooltipTrigger>
                <TooltipContent side="right">{item.label}</TooltipContent>
              </Tooltip>
            );
          })}

          <div className="flex-1" />

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => onSelectSection("settings")}
                  aria-label="Settings"
                  aria-current={activeSection === "settings" ? "page" : undefined}
                  className={cn(
                    "relative inline-flex size-[34px] cursor-pointer items-center justify-center rounded-md transition-colors duration-150",
                    activeSection === "settings"
                      ? "bg-selected text-blue"
                      : "text-[#788292] hover:bg-hover hover:text-ink",
                  )}
                />
              }
            >
              <Settings size={18} strokeWidth={activeSection === "settings" ? 2 : 1.7} />
              {pendingAgents.length > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-blue"
                />
              )}
            </TooltipTrigger>
            <TooltipContent side="right">
              {pendingAgents.length > 0
                ? `Settings (${pendingAgents.length} pending adoption)`
                : "Settings"}
            </TooltipContent>
          </Tooltip>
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
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain pb-[calc(84px+env(safe-area-inset-bottom))] md:pb-0"
          >
            <div className="mx-auto flex min-h-full w-full max-w-[1440px] flex-col gap-5 bg-m-bg p-4 md:bg-canvas lg:gap-6 lg:px-8 lg:py-6">
              {children}
            </div>
          </main>
        )}
      </div>

      {/* ==================== MOBILE FLOATING BOTTOM DOCK ==================== */}
      <nav
        aria-label="Mobile navigation"
        className="pointer-events-none fixed inset-x-0 bottom-0 z-45 flex items-center justify-center px-4 pb-[calc(14px+env(safe-area-inset-bottom))] md:hidden"
      >
        <div
          className="pointer-events-auto flex h-14 w-[min(370px,calc(100vw-32px))] items-center justify-between rounded-full border border-border/65 bg-surface/76 p-[5px_6px] shadow-[0_12px_34px_rgba(15,23,42,0.14),0_1px_3px_rgba(15,23,42,0.05)] backdrop-blur-md backdrop-saturate-[180%] dark:border-white/10 dark:bg-[#20232b]/76 dark:shadow-[0_14px_36px_rgba(0,0,0,0.48)]"
        >
          {ALL_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            const showPendingDot = item.id === "settings" && pendingAgents.length > 0;
            return (
              <TooltipHint key={item.id} content={item.label}>
                <Button
                  variant="ghost"
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onSelectSection(item.id)}
                  aria-label={item.label}
                  className={cn(
                    "relative flex h-11 min-w-0 flex-1 items-center justify-center gap-1 rounded-full text-[11px] font-medium transition-colors duration-150",
                    active ? "bg-selected text-blue" : "text-ink-2",
                  )}
                >
                  <Icon className="size-[19px]" strokeWidth={active ? 2.1 : 1.75} />
                  {showPendingDot && (
                    <span
                      aria-hidden="true"
                      className="absolute top-[9px] right-[calc(50%-14px)] size-[7px] rounded-full border-[1.5px] border-surface bg-blue"
                    />
                  )}
                </Button>
              </TooltipHint>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
