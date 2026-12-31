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
  type LucideIcon,
} from "lucide-react";
import {
  formatBytes,
  formatRelativeTime,
  formatTimestampExact,
  formatUptime,
  middleEllipsis,
} from "../format";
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
} from "../types";
import { AccessPointsSettings } from "./AccessPointsSettings";
import { SegmentedControl, StatusDot } from "./ui/Primitives";

interface SettingsTabDef {
  id: SettingsTab;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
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
    return "wss://opnsense-os.example.com/ws/agent";
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws/agent`;
}

export function SettingsView({
  activeTab,
  onSelectTab,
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
  const [confirmRevokeKey, setConfirmRevokeKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  // Refresh transport snapshot when entering Settings so timestamps & statuses are fresh
  useEffect(() => {
    void onRefreshTransport();
  }, [onRefreshTransport]);

  // Clear pending revoke confirmation when switching tabs
  useEffect(() => {
    setConfirmRevokeKey(null);
  }, [activeTab]);

  // Auto-dismiss transient success notice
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
      `AGENT_KEY_PATH=/usr/local/etc/opnsense-os-agent.key`,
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
        setConfirmRevokeKey(null);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
      {/* ==================== DESKTOP SETTINGS SIDEBAR (228px, Exact HomeLab OS SettingsV5) ==================== */}
      <aside className="u5-sticky-rail u5-pane-scroll hidden w-[228px] shrink-0 flex-col gap-3 border-r border-[var(--u5-border)] bg-[var(--u5-surface)] p-4 md:flex">
        <div className="u5-search">
          <Search size={14} className="shrink-0 text-[var(--u5-ink-3)]" />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings"
            aria-label="Search settings"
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
                className={`u5-side-item ${active ? "active" : ""}`}
              >
                <Icon size={15} />
                <span className="flex-1 truncate">{item.label}</span>
                {showPendingCount && (
                  <span className="u5-badge u5-mono bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]">
                    {pendingAgents.length}
                  </span>
                )}
                {showApCount && (
                  <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                    {aps.length}
                  </span>
                )}
              </button>
            );
          })}
          {filteredTabs.length === 0 && (
            <div className="px-2 py-3 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
              No matching settings
            </div>
          )}
        </nav>

        <div className="mt-auto border-t border-[var(--u5-border)] px-2 pt-3 pb-3 text-[length:var(--u5-fs-xs)] leading-relaxed text-[var(--u5-ink-3)]">
          <div className="font-medium text-[var(--u5-ink-2)]">OPNsense OS</div>
          <div className="u5-mono">
            {hello?.os_version || "Noise_IK Transport"}
          </div>
          {hello?.agent_version && (
            <div className="u5-mono">Agent v{hello.agent_version}</div>
          )}
        </div>
      </aside>

      {/* ==================== RIGHT SETTINGS MAIN WORKSPACE ==================== */}
      <div className="min-w-0 flex-1 bg-[var(--u5-m-bg)] md:min-h-0 md:overflow-y-auto md:overscroll-y-contain md:bg-[var(--u5-surface)]">
        <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4 px-4 py-4 md:gap-6 md:px-8 md:py-6">
          {/* Mobile Tab Switcher (< md) */}
          <div className="md:hidden">
            <SegmentedControl
              ariaLabel="Settings section"
              className="w-full [&>button]:flex-1"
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
                className={`rounded-[var(--u5-r-panel)] px-4 py-2.5 text-[length:var(--u5-fs-sm)] font-medium ${
                  notice.tone === "ok"
                    ? "bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]"
                    : "bg-[var(--u5-bad-soft)] text-[var(--u5-bad)]"
                }`}
              >
                {notice.text}
              </div>
            )}

            {activeTab === "paired-devices" ? (
              <>
                {/* ==================== SECTION 1: SERVER IDENTITY ==================== */}
                <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!bg-transparent lg:p-0 lg:!shadow-none">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="u5-sec-title order-1">Server Identity</span>
                    <div className="order-3 basis-full sm:order-2 sm:basis-auto">
                      <span
                        className={`u5-badge u5-mono ${
                          transport?.encrypted
                            ? "bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]"
                            : "bg-[var(--u5-subtle)] text-[var(--u5-ink-3)]"
                        }`}
                      >
                        <Lock size={11} strokeWidth={2.2} />
                        <span>
                          {transport?.protocol || "Noise_IK_25519_ChaChaPoly_BLAKE2s"}
                        </span>
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={refreshing}
                      onClick={() => void handleRefresh()}
                      className="u5-btn u5-btn-secondary order-2 ml-auto shrink-0 sm:order-3"
                    >
                      <RefreshCw
                        size={13}
                        className={refreshing ? "animate-spin" : ""}
                      />
                      <span>Refresh</span>
                    </button>
                  </div>

                  {!transport ? (
                    <div className="py-2 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                      Loading server identity…
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
                      {/* Server Fingerprint */}
                      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[length:var(--u5-fs-sm)]">
                        <span className="text-[var(--u5-ink-2)]">Server fingerprint</span>
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="u5-mono font-medium text-[var(--u5-ink)]">
                            {transport.server_fingerprint}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy("server-fp", transport.server_fingerprint)
                            }
                            className="u5-btn u5-btn-ghost"
                          >
                            {copiedId === "server-fp" ? (
                              <Check size={13} className="text-[var(--u5-ok)]" />
                            ) : (
                              <Copy size={13} />
                            )}
                            <span>{copiedId === "server-fp" ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                      </div>

                      {/* Copyable AGENT_SERVER_PUBKEY */}
                      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[length:var(--u5-fs-sm)]">
                        <span className="text-[var(--u5-ink-2)]">
                          Server public key{" "}
                          <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                            (AGENT_SERVER_PUBKEY)
                          </span>
                        </span>
                        <div className="flex w-full min-w-0 items-center justify-between gap-2 sm:w-auto sm:justify-end">
                          <span
                            className="u5-mono break-all text-[length:var(--u5-fs-xs)] text-[var(--u5-ink)] sm:truncate sm:text-[length:var(--u5-fs-sm)]"
                            title={transport.server_pubkey}
                          >
                            {transport.server_pubkey}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopy("server-pubkey", transport.server_pubkey)
                            }
                            className="u5-btn u5-btn-ghost shrink-0"
                          >
                            {copiedId === "server-pubkey" ? (
                              <Check size={13} className="text-[var(--u5-ok)]" />
                            ) : (
                              <Copy size={13} />
                            )}
                            <span>
                              {copiedId === "server-pubkey" ? "Copied" : "Copy"}
                            </span>
                          </button>
                        </div>
                      </div>

                      {/* Agent Environment Snippet */}
                      <div className="flex flex-col gap-2 py-2.5 text-[length:var(--u5-fs-sm)]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[var(--u5-ink-2)]">
                            Agent environment snippet
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void handleCopy("env-snippet", envSnippet)}
                              className="u5-btn u5-btn-ghost"
                            >
                              {copiedId === "env-snippet" ? (
                                <Check size={13} className="text-[var(--u5-ok)]" />
                              ) : (
                                <Copy size={13} />
                              )}
                              <span>
                                {copiedId === "env-snippet" ? "Copied" : "Copy"}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setSnippetExpanded((v) => !v)}
                              className="u5-btn u5-btn-secondary"
                            >
                              {snippetExpanded ? "Hide" : "Show"}
                            </button>
                          </div>
                        </div>

                        {snippetExpanded && (
                          <pre className="u5-mono whitespace-pre-wrap break-all rounded-[var(--u5-r-panel)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)] p-3 text-[length:var(--u5-fs-xs)] leading-relaxed text-[var(--u5-ink)]">
                            {envSnippet}
                          </pre>
                        )}
                      </div>
                    </div>
                  )}
                </section>

                {/* ==================== SECTION 2: PENDING ADOPTION ==================== */}
                <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!border-t lg:!border-[var(--u5-hairline)] lg:!bg-transparent lg:px-0 lg:pb-0 lg:pt-5 lg:!shadow-none">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="u5-sec-title">Pending Adoption</span>
                      {pendingAgents.length > 0 ? (
                        <span className="u5-badge u5-mono bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]">
                          {pendingAgents.length}
                        </span>
                      ) : (
                        <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                          0
                        </span>
                      )}
                    </div>
                  </div>

                  {pendingAgents.length === 0 ? (
                    <div className="py-2 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                      No unadopted agents waiting. Start an agent configured with this
                      server public key to adopt it here.
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
                      {pendingAgents.map((agent) => {
                        const isAdopting = busyKey === `adopt:${agent.pubkey}`;
                        const isDismissing = busyKey === `dismiss:${agent.pubkey}`;
                        const copyKeyId = `pending-pk:${agent.pubkey}`;
                        return (
                          <div
                            key={agent.pubkey}
                            className="flex flex-col gap-2 py-3 text-[length:var(--u5-fs-sm)]"
                          >
                            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-medium text-[var(--u5-ink)]">
                                    {agent.hostname || "opnsense-agent"}
                                  </span>
                                  <span className="u5-badge bg-[var(--u5-warn-soft)] text-[var(--u5-warn)]">
                                    <StatusDot tone="warn" size="xs" />
                                    <span>Pending</span>
                                  </span>
                                  {agent.agent_version && (
                                    <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                                      v{agent.agent_version}
                                    </span>
                                  )}
                                  {agent.remote_addr && (
                                    <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                                      {agent.remote_addr}
                                    </span>
                                  )}
                                </div>

                                <div className="u5-mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                                  <span>FP {agent.fingerprint}</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopy(copyKeyId, agent.pubkey)
                                    }
                                    title={`Copy public key (${agent.pubkey})`}
                                    className="inline-flex items-center gap-1 transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
                                  >
                                    <span>
                                      {copiedId === copyKeyId
                                        ? "Copied key"
                                        : middleEllipsis(agent.pubkey, 22)}
                                    </span>
                                    {copiedId === copyKeyId ? (
                                      <Check size={11} className="text-[var(--u5-ok)]" />
                                    ) : (
                                      <Copy size={11} className="opacity-70" />
                                    )}
                                  </button>
                                  <span title={formatTimestampExact(agent.first_seen_ms)}>
                                    First seen {formatRelativeTime(agent.first_seen_ms)}
                                  </span>
                                  <span title={formatTimestampExact(agent.last_seen_ms)}>
                                    Last seen {formatRelativeTime(agent.last_seen_ms)}
                                  </span>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center justify-end gap-2">
                                <button
                                  type="button"
                                  disabled={busyKey !== null}
                                  onClick={() => void handleDismiss(agent)}
                                  className="u5-btn u5-btn-secondary"
                                >
                                  {isDismissing ? "Dismissing…" : "Dismiss"}
                                </button>
                                <button
                                  type="button"
                                  disabled={busyKey !== null}
                                  onClick={() => void handleAdopt(agent)}
                                  className="u5-btn u5-btn-primary"
                                >
                                  {isAdopting ? "Adopting…" : "Adopt"}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* ==================== SECTION 3: PAIRED DEVICES ==================== */}
                <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!border-t lg:!border-[var(--u5-hairline)] lg:!bg-transparent lg:px-0 lg:pb-0 lg:pt-5 lg:!shadow-none">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="u5-sec-title">Paired Devices</span>
                      <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                        {adoptedAgents.length}
                      </span>
                    </div>
                  </div>

                  {adoptedAgents.length === 0 ? (
                    <div className="py-2 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
                      No paired devices yet. Adopt a pending agent above or configure{" "}
                      <span className="u5-mono">ALLOWED_AGENT_PUBKEYS</span> on the server.
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
                      {adoptedAgents.map((agent) => {
                        const label =
                          agent.hostname ||
                          (agent.connected && hello?.hostname) ||
                          "OPNsense Agent";
                        const isEnvManaged = agent.source === "env";
                        const isConfirming = confirmRevokeKey === agent.pubkey;
                        const isRevoking = busyKey === `revoke:${agent.pubkey}`;
                        const copyKeyId = `adopted-pk:${agent.pubkey}`;
                        const copyFpId = `adopted-fp:${agent.pubkey}`;

                        return (
                          <div
                            key={agent.pubkey}
                            className="flex flex-col gap-2 py-3 text-[length:var(--u5-fs-sm)]"
                          >
                            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-medium text-[var(--u5-ink)]">
                                    {label}
                                  </span>

                                  {agent.connected ? (
                                    <span className="u5-badge bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]">
                                      <StatusDot tone="ok" size="xs" />
                                      <Lock size={10.5} strokeWidth={2.2} />
                                      <span>Online · Noise_IK</span>
                                    </span>
                                  ) : (
                                    <span className="u5-badge bg-[var(--u5-subtle)] text-[var(--u5-ink-3)]">
                                      <StatusDot tone="offline" size="xs" />
                                      <span>Offline</span>
                                    </span>
                                  )}

                                  {isEnvManaged && (
                                    <span className="u5-badge bg-[var(--u5-selected)] text-[var(--u5-blue)]">
                                      Env managed
                                    </span>
                                  )}

                                  {agent.agent_version && (
                                    <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                                      v{agent.agent_version}
                                    </span>
                                  )}
                                </div>

                                <div className="u5-mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopy(copyFpId, agent.fingerprint)
                                    }
                                    title="Copy agent fingerprint"
                                    className="inline-flex items-center gap-1 transition-colors hover:text-[var(--u5-blue)] cursor-pointer"
                                  >
                                    <span>
                                      {copiedId === copyFpId
                                        ? "Copied FP"
                                        : `FP ${agent.fingerprint}`}
                                    </span>
                                  </button>

                                  <span
                                    className="text-[var(--u5-ink-3)]"
                                    title={agent.pubkey}
                                  >
                                    {middleEllipsis(agent.pubkey, 22)}
                                  </span>

                                  {agent.adopted_at_ms > 0 && (
                                    <span
                                      title={formatTimestampExact(agent.adopted_at_ms)}
                                    >
                                      Adopted {formatTimestampExact(agent.adopted_at_ms)}
                                    </span>
                                  )}

                                  <span
                                    title={
                                      agent.last_seen_ms
                                        ? formatTimestampExact(agent.last_seen_ms)
                                        : undefined
                                    }
                                  >
                                    Last seen{" "}
                                    {agent.connected
                                      ? "Active now"
                                      : agent.last_seen_ms
                                        ? formatRelativeTime(agent.last_seen_ms)
                                        : "—"}
                                  </span>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleCopy(copyKeyId, agent.pubkey)}
                                  className="u5-btn u5-btn-ghost"
                                  title={`Copy public key (${agent.pubkey})`}
                                >
                                  {copiedId === copyKeyId ? (
                                    <Check size={13} className="text-[var(--u5-ok)]" />
                                  ) : (
                                    <Copy size={13} />
                                  )}
                                  <span>
                                    {copiedId === copyKeyId ? "Copied" : "Copy key"}
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  disabled={isEnvManaged || busyKey !== null}
                                  title={
                                    isEnvManaged
                                      ? "Remove this key from ALLOWED_AGENT_PUBKEYS on the server to revoke"
                                      : `Revoke ${label}`
                                  }
                                  onClick={() =>
                                    setConfirmRevokeKey(
                                      isConfirming ? null : agent.pubkey,
                                    )
                                  }
                                  className="u5-btn u5-btn-danger shrink-0"
                                >
                                  Revoke
                                </button>
                              </div>
                            </div>

                            {isConfirming && (
                              <div className="flex flex-col gap-2.5 rounded-[var(--u5-r-panel)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)] p-3 sm:flex-row sm:items-center">
                                <div className="flex items-start gap-2 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
                                  <AlertTriangle
                                    size={15}
                                    className="mt-0.5 shrink-0 text-[var(--u5-bad)]"
                                  />
                                  <span>
                                    {agent.connected
                                      ? `Revoking ${label} (${agent.fingerprint}) will immediately disconnect the active router telemetry stream until re-adopted.`
                                      : `Revoke ${label} (${agent.fingerprint})? This agent will need to be adopted again before it can reconnect.`}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center justify-end gap-2 sm:ml-auto">
                                  <button
                                    type="button"
                                    disabled={isRevoking}
                                    onClick={() => setConfirmRevokeKey(null)}
                                    className="u5-btn u5-btn-secondary"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isRevoking}
                                    onClick={() => void handleConfirmRevoke(agent)}
                                    className="u5-btn u5-btn-danger-solid"
                                  >
                                    {isRevoking ? "Revoking…" : "Confirm Revoke"}
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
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
            ) : (
              /* ==================== TAB 3: APPEARANCE & SYSTEM ==================== */
              <>
                <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!bg-transparent lg:p-0 lg:!shadow-none">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="u5-sec-title">Appearance &amp; Live Stream</span>
                    <SegmentedControl
                      ariaLabel="Theme preference"
                      value={themePref}
                      onChange={onChangeThemePref}
                      options={THEME_OPTIONS}
                    />
                  </div>

                  <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
                    <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[length:var(--u5-fs-sm)]">
                      <div>
                        <div className="font-medium text-[var(--u5-ink)]">
                          Telemetry stream
                        </div>
                        <div className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                          {paused
                            ? "Live charts and counters are paused in this browser tab."
                            : wsConnected && agentConnected
                              ? "Receiving 1s encrypted updates over Noise_IK."
                              : wsConnected
                                ? "Server connected; waiting for router agent."
                                : "Reconnecting to opnsense-server…"}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={onTogglePaused}
                        className="u5-btn u5-btn-secondary"
                      >
                        {paused ? <Play size={13} /> : <Pause size={13} />}
                        <span>{paused ? "Resume Live" : "Pause Live"}</span>
                      </button>
                    </div>
                  </div>
                </section>

                <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!border-t lg:!border-[var(--u5-hairline)] lg:!bg-transparent lg:px-0 lg:pb-0 lg:pt-5 lg:!shadow-none">
                  <div className="flex items-center justify-between gap-2">
                    <span className="u5-sec-title">Router &amp; Transport</span>
                    <span
                      className={`u5-badge ${
                        agentConnected
                          ? "bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]"
                          : "bg-[var(--u5-subtle)] text-[var(--u5-ink-3)]"
                      }`}
                    >
                      <StatusDot tone={agentConnected ? "ok" : "offline"} size="xs" />
                      <span>{agentConnected ? "Connected" : "Offline"}</span>
                    </span>
                  </div>

                  <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)] text-[length:var(--u5-fs-sm)]">
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Hostname</span>
                      <span className="u5-mono font-medium text-[var(--u5-ink)]">
                        {hello?.hostname || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Operating system</span>
                      <span className="u5-mono text-[var(--u5-ink)]">
                        {hello?.os_version || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Hardware</span>
                      <span className="u5-mono text-right text-[var(--u5-ink)]">
                        {hello
                          ? `${hello.cpu_model} (${hello.cpu_cores} cores · ${formatBytes(hello.total_mem_bytes)})`
                          : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Uptime</span>
                      <span className="u5-mono text-[var(--u5-ink)]">
                        {system ? formatUptime(system.uptime_secs) : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Agent version</span>
                      <span className="u5-mono text-[var(--u5-ink)]">
                        {hello?.agent_version ? `v${hello.agent_version}` : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <span className="text-[var(--u5-ink-2)]">Transport protocol</span>
                      <span className="u5-mono text-[var(--u5-ink)]">
                        {transport?.protocol || "Noise_IK_25519_ChaChaPoly_BLAKE2s"}
                      </span>
                    </div>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
