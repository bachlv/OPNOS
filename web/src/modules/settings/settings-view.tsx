import { TooltipHint } from "@/components/ui/tooltip";
import { paneScrollbar } from "@/lib/scroll-styles";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Lock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  type InterfaceIcon,
} from "@/components/ui/icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import {
  formatBytes,
  formatRelativeTime,
  formatTimestampExact,
  formatUptime,
  middleEllipsis,
} from "@/lib/format";
import type {
  AccessPointView,
  AdoptedAgentInfo,
  CreateApPayload,
  HelloPayload,
  PendingAgentInfo,
  SettingsTab,
  SystemSnapshot,
  TestApPayload,
  TestApResult,
  ThemePreference,
  TransportStatus,
  UpdateApPayload,
} from "@/lib/types";
import { AccessPointsSettings } from "./access-points-settings";
import { AuthenticationSettings } from "./authentication-settings";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusDot } from "@/components/ui/status-dot";

interface SettingsTabDef {
  id: SettingsTab;
  label: string;
  shortLabel: string;
  icon: InterfaceIcon;
  keywords: string;
}

const SETTINGS_TABS: ReadonlyArray<SettingsTabDef> = [
  {
    id: "paired-devices",
    label: "Paired Devices",
    shortLabel: "Paired Devices",
    icon: ShieldCheck,
    keywords: "paired devices noise ik agent pubkey key adopt revoke security transport",
  },
  {
    id: "access-points",
    label: "Access Points",
    shortLabel: "Access Points",
    icon: Radio,
    keywords: "openwrt access points ap wifi ubus mesh radios wireless ssid",
  },
  {
    id: "authentication",
    label: "Authentication",
    shortLabel: "Auth",
    icon: Lock,
    keywords: "authentication administrator account username email password session sign in security",
  },
  {
    id: "general",
    label: "Appearance & System",
    shortLabel: "System",
    icon: SlidersHorizontal,
    keywords: "appearance theme dark light system router firmware telemetry version",
  },
];

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreference; label: string }> = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "system", label: "Auto" },
];

interface SettingsViewProps {
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
  onPasswordChanged: () => void;
  transport: TransportStatus | null;
  aps: AccessPointView[];
  hello: HelloPayload | null;
  system: SystemSnapshot | null;
  agentConnected: boolean;
  wsConnected: boolean;
  paused: boolean;
  onTogglePaused: () => void;
  themePref: ThemePreference;
  onChangeThemePref: (next: ThemePreference) => void;
  onAdoptAgent: (pubkey: string, hostname?: string) => Promise<boolean>;
  onDismissPendingAgent: (pubkey: string) => Promise<boolean>;
  onRevokeAgent: (pubkey: string) => Promise<{ ok: boolean; error?: string }>;
  onRefreshTransport: () => Promise<void>;
  onRefreshAps: () => Promise<void>;
  onCreateAp: (payload: CreateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  onUpdateAp: (id: string, payload: UpdateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  onDeleteAp: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onTestAp: (payload: TestApPayload) => Promise<TestApResult>;
}

function getRuntimeAgentWsUrl(): string {
  if (typeof window === "undefined" || !window.location?.host) {
    return "wss://opnos.example.com/ws/agent";
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws/agent`;
}

export function SettingsView({
  activeTab,
  onSelectTab,
  onPasswordChanged,
  transport,
  aps,
  hello,
  system,
  agentConnected,
  wsConnected,
  paused,
  onTogglePaused,
  themePref,
  onChangeThemePref,
  onAdoptAgent,
  onDismissPendingAgent,
  onRevokeAgent,
  onRefreshTransport,
  onRefreshAps,
  onCreateAp,
  onUpdateAp,
  onDeleteAp,
  onTestAp,
}: SettingsViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [snippetExpanded, setSnippetExpanded] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdoptedAgentInfo | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    void onRefreshTransport();
  }, [onRefreshTransport]);

  useEffect(() => {
    setRevokeTarget(null);
  }, [activeTab]);

  useEffect(() => {
    if (!notice || notice.tone !== "ok") return;
    const id = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(id);
  }, [notice]);

  const filteredTabs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return SETTINGS_TABS;
    return SETTINGS_TABS.filter(
      (t) =>
        t.label.toLowerCase().includes(q) ||
        t.id.includes(q) ||
        t.keywords.includes(q),
    );
  }, [searchQuery]);

  const pendingAgents = transport?.pending_agents ?? [];

  const adoptedAgents = useMemo(() => {
    const list = [...(transport?.adopted_agents ?? [])];
    list.sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return (b.last_seen_ms ?? b.adopted_at_ms) - (a.last_seen_ms ?? a.adopted_at_ms);
    });
    return list;
  }, [transport?.adopted_agents]);

  const agentWsUrl = useMemo(() => getRuntimeAgentWsUrl(), []);

  const envSnippet = useMemo(() => {
    const serverPubkey = transport?.server_pubkey || "<server-pubkey-base64>";
    return [
      `AGENT_SERVER_URL=${agentWsUrl}`,
      `AGENT_SERVER_PUBKEY=${serverPubkey}`,
    ].join("\n");
  }, [agentWsUrl, transport?.server_pubkey]);

  const handleCopy = async (id: string, value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 2000);
    } catch {
      setNotice({ tone: "err", text: "Clipboard access failed in this browser context." });
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshTransport();
    } finally {
      setRefreshing(false);
    }
  };

  const handleAdopt = async (agent: PendingAgentInfo) => {
    setBusyKey(`adopt:${agent.pubkey}`);
    setNotice(null);
    try {
      const ok = await onAdoptAgent(agent.pubkey, agent.hostname);
      if (ok) {
        setNotice({
          tone: "ok",
          text: `Adopted ${agent.hostname || "agent"} (${agent.fingerprint}). Waiting for encrypted Noise_IK reconnect.`,
        });
      } else {
        setNotice({ tone: "err", text: "Failed to adopt agent public key." });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismiss = async (agent: PendingAgentInfo) => {
    setBusyKey(`dismiss:${agent.pubkey}`);
    setNotice(null);
    try {
      const ok = await onDismissPendingAgent(agent.pubkey);
      if (ok) {
        setNotice({
          tone: "ok",
          text: `Dismissed pending request from ${agent.hostname || agent.fingerprint}.`,
        });
      } else {
        setNotice({ tone: "err", text: "Failed to dismiss pending agent." });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmRevoke = async (agent: AdoptedAgentInfo) => {
    setBusyKey(`revoke:${agent.pubkey}`);
    setNotice(null);
    try {
      const res = await onRevokeAgent(agent.pubkey);
      if (res.ok) {
        setRevokeTarget(null);
        setNotice({
          tone: "ok",
          text: `Revoked ${agent.hostname || agent.fingerprint}. Active session closed.`,
        });
      } else {
        setNotice({ tone: "err", text: res.error || "Failed to revoke agent." });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const sectionCardCls =
    "flex flex-col gap-3.5 rounded-[var(--o5-r-panel)] border border-hairline bg-surface p-4 ring-0 lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none";
  const sectionCardTopDividerCls =
    "flex flex-col gap-3.5 rounded-[var(--o5-r-panel)] border border-hairline bg-surface p-4 ring-0 lg:rounded-none lg:border-0 lg:border-t lg:border-hairline lg:bg-transparent lg:px-0 lg:pt-5 lg:pb-0 lg:shadow-none";

  const revokeLabel = revokeTarget
    ? revokeTarget.hostname ||
      (revokeTarget.connected && hello?.hostname) ||
      "OPNOS Agent"
    : "";

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
      {/* ==================== DESKTOP SETTINGS SIDEBAR (228px) ==================== */}
      <aside data-scroll-pane className={`${paneScrollbar} h-full min-h-0 overflow-y-auto overscroll-y-contain hidden w-[228px] shrink-0 flex-col gap-3 border-r border-border bg-surface p-4 md:flex`}>
        <div className="relative flex items-center">
          <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-3" />
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings"
            aria-label="Search settings"
            className="h-[var(--o5-ctrl-h)] rounded-[var(--o5-r-ctrl)] border-[var(--o5-ctrl-line)] bg-pill-track pl-8 text-[12px] focus-visible:bg-surface dark:bg-pill-track"
          />
        </div>

        <nav className="flex flex-col gap-0.5" aria-label="Settings navigation">
          {filteredTabs.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const showPendingCount =
              item.id === "paired-devices" && pendingAgents.length > 0;
            const showApCount = item.id === "access-points" && aps.length > 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-9 w-full cursor-pointer items-center gap-[9px] rounded-md px-3 text-left text-[12px] leading-[1.35] transition-colors duration-150",
                  active
                    ? "bg-selected font-medium text-blue"
                    : "text-ink hover:bg-hover",
                )}
              >
                <Icon size={15} className="shrink-0" />
                <span className="flex-1 truncate">{item.label}</span>
                {showPendingCount && (
                  <Badge variant="blue" className="tabular-nums">
                    {pendingAgents.length}
                  </Badge>
                )}
                {showApCount && (
                  <Badge variant="subtle" className="tabular-nums">
                    {aps.length}
                  </Badge>
                )}
              </button>
            );
          })}
          {filteredTabs.length === 0 && (
            <div className="px-2 py-3 text-[11px] text-ink-3">
              No matching settings
            </div>
          )}
        </nav>

        <div className="mt-auto flex flex-col px-2 pb-3 text-[11px] leading-relaxed text-ink-3">
          <Separator className="mb-3" />
          <div className="font-medium text-ink-2">OPNOS</div>
          <div className="font-mono tabular-nums">
            {hello?.os_version || "Noise_IK Transport"}
          </div>
          {hello?.agent_version && (
            <div className="font-mono tabular-nums">Agent v{hello.agent_version}</div>
          )}
        </div>
      </aside>

      {/* ==================== RIGHT SETTINGS MAIN WORKSPACE ==================== */}
      <div className="min-w-0 flex-1 bg-m-bg md:min-h-0 md:overflow-y-auto md:overscroll-y-contain md:bg-surface">
        <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4 px-4 py-4 md:gap-6 md:px-8 md:py-6">
          {/* Mobile Tab Switcher (< md) */}
          <div className="md:hidden">
            <SegmentedControl
              ariaLabel="Settings section"
              className="w-full"
              value={activeTab}
              onChange={onSelectTab}
              options={SETTINGS_TABS.map((t) => ({
                id: t.id,
                label: t.shortLabel,
                count:
                  t.id === "paired-devices" && pendingAgents.length > 0
                    ? pendingAgents.length
                    : t.id === "access-points" && aps.length > 0
                      ? aps.length
                      : undefined,
              }))}
            />
          </div>

          <div className="flex w-full max-w-[960px] flex-col gap-4 lg:gap-6">
            {notice && (
              <div
                role="status"
                className={cn(
                  "rounded-[var(--o5-r-panel)] px-4 py-2.5 text-[12px] font-medium",
                  notice.tone === "ok"
                    ? "bg-ok-soft text-ok"
                    : "bg-bad-soft text-bad",
                )}
              >
                {notice.text}
              </div>
            )}

            {activeTab === "paired-devices" ? (
              <>
                {/* ==================== SECTION 1: SERVER IDENTITY ==================== */}
                <Card className={sectionCardCls}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="order-1 shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
                      Server Identity
                    </span>
                    <div className="order-3 basis-full sm:order-2 sm:basis-auto">
                      <Badge
                        variant={transport?.encrypted ? "ok" : "offline"}
                        className="tabular-nums"
                      >
                        <Lock className="size-2.5" strokeWidth={2.2} />
                        <span className="font-mono">
                          {transport?.protocol || "Noise_IK_25519_ChaChaPoly_BLAKE2s"}
                        </span>
                      </Badge>
                    </div>

                    <Button
                      type="button"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => void handleRefresh()}
                      className="order-2 ml-auto h-[var(--o5-ctrl-h)] shrink-0 border-border bg-surface text-ink hover:bg-hover sm:order-3"
                    >
                      <RefreshCw
                        className={cn("size-3.5", refreshing && "animate-spin")}
                      />
                      <span>Refresh</span>
                    </Button>
                  </div>

                  {!transport ? (
                    <div className="py-2 text-[12px] text-ink-3">
                      Loading server identity…
                    </div>
                  ) : (
                    <div className="divide-y divide-hairline border-t border-hairline">
                      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[12px]">
                        <span className="text-ink-2">Server fingerprint</span>
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="font-mono font-medium text-ink tabular-nums">
                            {transport.server_fingerprint}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void handleCopy("server-fp", transport.server_fingerprint)
                            }
                            className="text-ink-2 hover:bg-hover hover:text-ink"
                          >
                            {copiedId === "server-fp" ? (
                              <Check className="size-3.5 text-ok" />
                            ) : (
                              <Copy className="size-3.5" />
                            )}
                            <span>{copiedId === "server-fp" ? "Copied" : "Copy"}</span>
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[12px]">
                        <span className="text-ink-2">
                          Server public key{" "}
                          <span className="font-mono text-[11px] text-ink-3 tabular-nums">
                            (AGENT_SERVER_PUBKEY)
                          </span>
                        </span>
                        <div className="flex w-full min-w-0 items-center justify-between gap-2 sm:w-auto sm:justify-end">
                          <TooltipHint content={transport.server_pubkey} passive>
                            <span
                              className="font-mono text-[11px] break-all text-ink tabular-nums sm:truncate sm:text-[12px]"
                            >
                              {transport.server_pubkey}
                            </span>
                          </TooltipHint>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void handleCopy("server-pubkey", transport.server_pubkey)
                            }
                            className="shrink-0 text-ink-2 hover:bg-hover hover:text-ink"
                          >
                            {copiedId === "server-pubkey" ? (
                              <Check className="size-3.5 text-ok" />
                            ) : (
                              <Copy className="size-3.5" />
                            )}
                            <span>
                              {copiedId === "server-pubkey" ? "Copied" : "Copy"}
                            </span>
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-col gap-2 py-2.5 text-[12px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-ink-2">Agent environment snippet</span>
                          <div className="flex items-center gap-2">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => void handleCopy("env-snippet", envSnippet)}
                              className="text-ink-2 hover:bg-hover hover:text-ink"
                            >
                              {copiedId === "env-snippet" ? (
                                <Check className="size-3.5 text-ok" />
                              ) : (
                                <Copy className="size-3.5" />
                              )}
                              <span>
                                {copiedId === "env-snippet" ? "Copied" : "Copy"}
                              </span>
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setSnippetExpanded((v) => !v)}
                              className="border-border bg-surface text-ink hover:bg-hover"
                            >
                              {snippetExpanded ? "Hide" : "Show"}
                            </Button>
                          </div>
                        </div>

                        {snippetExpanded && (
                          <pre className="font-mono rounded-[var(--o5-r-panel)] border border-hairline bg-subtle p-3 text-[11px] leading-relaxed break-all whitespace-pre-wrap text-ink tabular-nums">
                            {envSnippet}
                          </pre>
                        )}
                      </div>
                    </div>
                  )}
                </Card>

                {/* ==================== SECTION 2: PENDING ADOPTION ==================== */}
                <Card className={sectionCardTopDividerCls}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
                        Pending Adoption
                      </span>
                      {pendingAgents.length > 0 ? (
                        <Badge variant="blue" className="tabular-nums">
                          {pendingAgents.length}
                        </Badge>
                      ) : (
                        <span className="text-[11px] text-ink-3 tabular-nums">0</span>
                      )}
                    </div>
                  </div>

                  {pendingAgents.length === 0 ? (
                    <div className="py-2 text-[12px] text-ink-3">
                      No unadopted agents waiting. Start an agent configured with this
                      server public key to adopt it here.
                    </div>
                  ) : (
                    <div className="divide-y divide-hairline border-t border-hairline">
                      {pendingAgents.map((agent) => {
                        const isAdopting = busyKey === `adopt:${agent.pubkey}`;
                        const isDismissing = busyKey === `dismiss:${agent.pubkey}`;
                        const copyKeyId = `pending-pk:${agent.pubkey}`;
                        return (
                          <div
                            key={agent.pubkey}
                            className="flex flex-col gap-2 py-3 text-[12px]"
                          >
                            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-medium text-ink">
                                    {agent.hostname || "opnos-agent"}
                                  </span>
                                  <Badge variant="warn">
                                    <StatusDot tone="warn" size="xs" />
                                    <span>Pending</span>
                                  </Badge>
                                  {agent.agent_version && (
                                    <Badge variant="subtle" className="font-mono tabular-nums">
                                      v{agent.agent_version}
                                    </Badge>
                                  )}
                                  {agent.remote_addr && (
                                    <Badge variant="subtle" className="font-mono tabular-nums">
                                      {agent.remote_addr}
                                    </Badge>
                                  )}
                                </div>

                                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-3 tabular-nums">
                                  <span className="font-mono">FP {agent.fingerprint}</span>
                                  <TooltipHint content={`Copy public key (${agent.pubkey})`}>
                                    <button
                                      type="button"
                                      onClick={() => void handleCopy(copyKeyId, agent.pubkey)}
                                      className="inline-flex cursor-pointer items-center gap-1 font-mono transition-colors hover:text-blue"
                                    >
                                      <span>
                                        {copiedId === copyKeyId
                                          ? "Copied key"
                                          : middleEllipsis(agent.pubkey, 22)}
                                      </span>
                                      {copiedId === copyKeyId ? (
                                        <Check size={11} className="text-ok" />
                                      ) : (
                                        <Copy size={11} className="opacity-70" />
                                      )}
                                    </button>
                                  </TooltipHint>
                                  <TooltipHint content={formatTimestampExact(agent.first_seen_ms)} passive>
                                    <span>
                                      First seen {formatRelativeTime(agent.first_seen_ms)}
                                    </span>
                                  </TooltipHint>
                                  <TooltipHint content={formatTimestampExact(agent.last_seen_ms)} passive>
                                    <span>
                                      Last seen {formatRelativeTime(agent.last_seen_ms)}
                                    </span>
                                  </TooltipHint>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center justify-end gap-2">
                                <Button
                                  type="button"
                                  variant="outline"
                                  disabled={busyKey !== null}
                                  onClick={() => void handleDismiss(agent)}
                                  className="h-[var(--o5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
                                >
                                  {isDismissing ? "Dismissing…" : "Dismiss"}
                                </Button>
                                <Button
                                  type="button"
                                  disabled={busyKey !== null}
                                  onClick={() => void handleAdopt(agent)}
                                  className="h-[var(--o5-ctrl-h)]"
                                >
                                  {isAdopting ? "Adopting…" : "Adopt"}
                                </Button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>

                {/* ==================== SECTION 3: PAIRED DEVICES ==================== */}
                <Card className={sectionCardTopDividerCls}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
                        Paired Devices
                      </span>
                      <span className="text-[11px] text-ink-3 tabular-nums">
                        {adoptedAgents.length}
                      </span>
                    </div>
                  </div>

                  {adoptedAgents.length === 0 ? (
                    <div className="py-2 text-[12px] text-ink-3">
                      No paired devices yet. Adopt a pending agent above or configure{" "}
                      <span className="tabular-nums">ALLOWED_AGENT_PUBKEYS</span> on the server.
                    </div>
                  ) : (
                    <div className="divide-y divide-hairline border-t border-hairline">
                      {adoptedAgents.map((agent) => {
                        const label =
                          agent.hostname ||
                          (agent.connected && hello?.hostname) ||
                          "OPNOS Agent";
                        const isEnvManaged = agent.source === "env";
                        const copyKeyId = `adopted-pk:${agent.pubkey}`;
                        const copyFpId = `adopted-fp:${agent.pubkey}`;

                        return (
                          <div
                            key={agent.pubkey}
                            className="flex flex-col gap-2 py-3 text-[12px]"
                          >
                            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-medium text-ink">
                                    {label}
                                  </span>

                                  {agent.connected ? (
                                    <Badge variant="ok">
                                      <StatusDot tone="ok" size="xs" />
                                      <Lock className="size-2.5" strokeWidth={2.2} />
                                      <span>Online · Noise_IK</span>
                                    </Badge>
                                  ) : (
                                    <Badge variant="offline">
                                      <StatusDot tone="offline" size="xs" />
                                      <span>Offline</span>
                                    </Badge>
                                  )}

                                  {isEnvManaged && (
                                    <Badge variant="blue">Env managed</Badge>
                                  )}

                                  {agent.agent_version && (
                                    <Badge variant="subtle" className="font-mono tabular-nums">
                                      v{agent.agent_version}
                                    </Badge>
                                  )}
                                </div>

                                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-3 tabular-nums">
                                  <TooltipHint content="Copy agent fingerprint">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleCopy(copyFpId, agent.fingerprint)
                                      }
                                      className="inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-blue"
                                    >
                                      <span>
                                        {copiedId === copyFpId
                                          ? "Copied FP"
                                          : `FP ${agent.fingerprint}`}
                                      </span>
                                    </button>
                                  </TooltipHint>

                                  <TooltipHint content={agent.pubkey} passive>
                                    <span>
                                      {middleEllipsis(agent.pubkey, 22)}
                                    </span>
                                  </TooltipHint>

                                  {agent.adopted_at_ms > 0 && (
                                    <TooltipHint content={formatTimestampExact(agent.adopted_at_ms)} passive>
                                      <span
                                      >
                                        Adopted {formatTimestampExact(agent.adopted_at_ms)}
                                      </span>
                                    </TooltipHint>
                                  )}

                                  <TooltipHint content={
                                      agent.last_seen_ms
                                        ? formatTimestampExact(agent.last_seen_ms)
                                        : undefined
                                    } passive>
                                    <span
                                    >
                                      Last seen{" "}
                                      {agent.connected
                                        ? "Active now"
                                        : agent.last_seen_ms
                                          ? formatRelativeTime(agent.last_seen_ms)
                                          : "—"}
                                    </span>
                                  </TooltipHint>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center justify-end gap-2">
                                <TooltipHint content={`Copy public key (${agent.pubkey})`}>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void handleCopy(copyKeyId, agent.pubkey)}
                                    className="text-ink-2 hover:bg-hover hover:text-ink"
                                  >
                                    {copiedId === copyKeyId ? (
                                      <Check className="size-3.5 text-ok" />
                                    ) : (
                                      <Copy className="size-3.5" />
                                    )}
                                    <span>
                                      {copiedId === copyKeyId ? "Copied" : "Copy key"}
                                    </span>
                                  </Button>
                                </TooltipHint>

                                <TooltipHint content={
                                    isEnvManaged
                                      ? "Remove this key from ALLOWED_AGENT_PUBKEYS on the server to revoke"
                                      : `Revoke ${label}`
                                  }>
                                  <Button
                                    type="button"
                                    variant="destructive-outline"
                                    disabled={isEnvManaged || busyKey !== null}
                                    onClick={() => setRevokeTarget(agent)}
                                    className="h-[var(--o5-ctrl-h)] shrink-0"
                                  >
                                    Revoke
                                  </Button>
                                </TooltipHint>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>

                {/* Base UI AlertDialog for Revoke Confirmation */}
                <AlertDialog
                  open={revokeTarget !== null}
                  onOpenChange={(open) => {
                    if (!open) setRevokeTarget(null);
                  }}
                >
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogMedia className="bg-bad-soft text-bad">
                        <AlertTriangle className="size-4" />
                      </AlertDialogMedia>
                      <AlertDialogTitle>Revoke {revokeLabel}?</AlertDialogTitle>
                      <AlertDialogDescription>
                        {revokeTarget?.connected
                          ? `Revoking ${revokeLabel} (${revokeTarget.fingerprint}) will immediately disconnect the active router telemetry stream until re-adopted.`
                          : `Revoke ${revokeLabel} (${revokeTarget?.fingerprint ?? ""})? This agent will need to be adopted again before it can reconnect.`}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel disabled={busyKey !== null}>
                        Cancel
                      </AlertDialogCancel>
                      <AlertDialogAction
                        variant="destructive-solid"
                        disabled={busyKey !== null || !revokeTarget}
                        onClick={() => {
                          if (revokeTarget) void handleConfirmRevoke(revokeTarget);
                        }}
                      >
                        {revokeTarget && busyKey === `revoke:${revokeTarget.pubkey}`
                          ? "Revoking…"
                          : "Confirm Revoke"}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            ) : activeTab === "access-points" ? (
              <AccessPointsSettings
                aps={aps}
                onRefreshAps={onRefreshAps}
                onCreateAp={onCreateAp}
                onUpdateAp={onUpdateAp}
                onDeleteAp={onDeleteAp}
                onTestAp={onTestAp}
              />
            ) : activeTab === "authentication" ? (
              <AuthenticationSettings onPasswordChanged={onPasswordChanged} />
            ) : (
              /* ==================== TAB 3: APPEARANCE & SYSTEM ==================== */
              <>
                <Card className={sectionCardCls}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
                      Appearance &amp; Live Stream
                    </span>
                    <SegmentedControl
                      ariaLabel="Theme preference"
                      value={themePref}
                      onChange={onChangeThemePref}
                      options={THEME_OPTIONS}
                    />
                  </div>

                  <div className="divide-y divide-hairline border-t border-hairline">
                    <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[12px]">
                      <div>
                        <div className="font-medium text-ink">Telemetry stream</div>
                        <div className="text-[11px] text-ink-3">
                          {paused
                            ? "Live charts and counters are paused in this browser tab."
                            : wsConnected && agentConnected
                              ? "Receiving 1s encrypted updates over Noise_IK."
                              : wsConnected
                                ? "Server connected; waiting for router agent."
                                : "Reconnecting to opnos-server…"}
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={onTogglePaused}
                        className="h-[var(--o5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
                      >
                        {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                        <span>{paused ? "Resume Live" : "Pause Live"}</span>
                      </Button>
                    </div>
                  </div>
                </Card>

                <Card className={sectionCardTopDividerCls}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
                      Router &amp; Transport
                    </span>
                    <Badge variant={agentConnected ? "ok" : "offline"}>
                      <StatusDot tone={agentConnected ? "ok" : "offline"} size="xs" />
                      <span>{agentConnected ? "Connected" : "Offline"}</span>
                    </Badge>
                  </div>

                  <div className="divide-y divide-hairline border-t border-hairline text-[12px]">
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Hostname</span>
                      <span className="font-medium text-ink tabular-nums">
                        {hello?.hostname || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Operating system</span>
                      <span className="font-mono text-ink tabular-nums">
                        {hello?.os_version || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Hardware</span>
                      <span className="text-right text-ink tabular-nums">
                        {hello
                          ? `${hello.cpu_model} (${hello.cpu_cores} cores · ${formatBytes(hello.total_mem_bytes)})`
                          : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Uptime</span>
                      <span className="text-ink tabular-nums">
                        {system ? formatUptime(system.uptime_secs) : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Agent version</span>
                      <span className="font-mono text-ink tabular-nums">
                        {hello?.agent_version ? `v${hello.agent_version}` : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-ink-2">Transport protocol</span>
                      <span className="font-mono text-ink tabular-nums">
                        {transport?.protocol || "Noise_IK_25519_ChaChaPoly_BLAKE2s"}
                      </span>
                    </div>
                  </div>
                </Card>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
