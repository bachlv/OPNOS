import { useEffect, useMemo, useState, type SubmitEvent } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
  Wifi,
  X,
  XCircle,
} from "lucide-react";
import { formatRelativeTime, formatUptime } from "../format";
import type {
  AccessPointView,
  ApRadioInfo,
  CreateApPayload,
  TestApPayload,
  TestApResult,
  UpdateApPayload,
} from "../types";
import { StatusDot } from "./ui/Primitives";

const OPENWRT_RO_SNIPPET = `# Run on your OpenWrt AP over SSH (read-only ubus access — zero shell forks)
cat <<'EOF' > /usr/share/rpcd/acl.d/opnos-ro.json
{
  "opnos-ro": {
    "description": "OPNsense OS read-only AP telemetry",
    "read": {
      "ubus": {
        "system": ["board", "info"],
        "network.wireless": ["status"],
        "network.device": ["status"],
        "iwinfo": ["*"],
        "hostapd.*": ["get_clients"],
        "usteer": [
          "local_info",
          "remote_hosts",
          "remote_info",
          "connected_clients",
          "get_clients",
          "get_client_info"
        ]
      }
    }
  }
}
EOF

# Create read-only rpcd user 'opnos' (replace password before running)
PASS_HASH=$(uhttpd -m 'replace-with-strong-random-password')
uci -q delete rpcd.opnos
uci set rpcd.opnos='login'
uci set rpcd.opnos.username='opnos'
uci set rpcd.opnos.password="$PASS_HASH"
uci add_list rpcd.opnos.read='opnos-ro'
uci commit rpcd
/etc/init.d/rpcd reload`;

interface ApFormState {
  mode: "create" | "edit";
  id?: string;
  name: string;
  location: string;
  url: string;
  username: string;
  password: string;
  uplink_mode: string;
  enabled: boolean;
}

const EMPTY_FORM: ApFormState = {
  mode: "create",
  name: "",
  location: "",
  url: "",
  username: "opnos",
  password: "",
  uplink_mode: "auto",
  enabled: true,
};

function summarizeRadioBadges(radios: ApRadioInfo[]): Array<{ key: string; label: string; tone: "blue" | "ok" | "purple" | "neutral" }> {
  const seen = new Map<string, { label: string; tone: "blue" | "ok" | "purple" | "neutral" }>();
  for (const r of radios) {
    if (!r.up) continue;
    if (r.mode === "mesh" || r.band === "mesh") {
      if (!seen.has("mesh")) {
        seen.set("mesh", {
          label: r.channel ? `Mesh · Ch ${r.channel}` : "Mesh",
          tone: "purple",
        });
      }
    } else if (r.band === "5g") {
      if (!seen.has("5g")) {
        seen.set("5g", {
          label: r.channel ? `5 GHz · Ch ${r.channel}` : "5 GHz",
          tone: "blue",
        });
      }
    } else if (r.band === "2.4g") {
      if (!seen.has("2.4g")) {
        seen.set("2.4g", {
          label: r.channel ? `2.4 GHz · Ch ${r.channel}` : "2.4 GHz",
          tone: "ok",
        });
      }
    } else if (r.band === "6g") {
      if (!seen.has("6g")) {
        seen.set("6g", {
          label: r.channel ? `6 GHz · Ch ${r.channel}` : "6 GHz",
          tone: "blue",
        });
      }
    }
  }
  const order = ["5g", "2.4g", "6g", "mesh"];
  return order
    .filter((k) => seen.has(k))
    .map((k) => ({ key: k, ...seen.get(k)! }));
}

function badgeClass(tone: "blue" | "ok" | "purple" | "neutral"): string {
  switch (tone) {
    case "blue":
      return "bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]";
    case "ok":
      return "bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]";
    case "purple":
      return "bg-[var(--u5-purple-soft)] text-[var(--u5-purple)]";
    default:
      return "bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]";
  }
}

interface AccessPointsSettingsProps {
  aps: AccessPointView[];
  onRefreshAps: () => Promise<void>;
  onCreateAp: (payload: CreateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  onUpdateAp: (id: string, payload: UpdateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  onDeleteAp: (id: string) => Promise<{ ok: boolean; error?: string }>;
  onTestAp: (payload: TestApPayload) => Promise<TestApResult>;
}

export function AccessPointsSettings({
  aps,
  onRefreshAps,
  onCreateAp,
  onUpdateAp,
  onDeleteAp,
  onTestAp,
}: AccessPointsSettingsProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [form, setForm] = useState<ApFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestApResult | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [snippetExpanded, setSnippetExpanded] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    void onRefreshAps();
  }, [onRefreshAps]);

  useEffect(() => {
    if (!notice || notice.tone !== "ok") return;
    const id = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(id);
  }, [notice]);

  const apNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of aps) map.set(ap.id, ap.name);
    return map;
  }, [aps]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshAps();
    } finally {
      setRefreshing(false);
    }
  };

  const openCreateForm = () => {
    setForm({ ...EMPTY_FORM });
    setTestResult(null);
    setNotice(null);
  };

  const openEditForm = (ap: AccessPointView) => {
    setForm({
      mode: "edit",
      id: ap.id,
      name: ap.name,
      location: ap.location,
      url: ap.url,
      username: ap.username,
      password: "",
      uplink_mode: ap.uplink_mode,
      enabled: ap.enabled,
    });
    setTestResult(null);
    setConfirmDeleteId(null);
    setNotice(null);
  };

  const closeForm = () => {
    setForm(null);
    setTestResult(null);
  };

  const handleTestConnection = async () => {
    if (!form) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await onTestAp({
        ap_id: form.mode === "edit" ? form.id : undefined,
        url: form.url.trim(),
        username: form.username.trim() || "opnos",
        password: form.password.trim() ? form.password : undefined,
      });
      setTestResult(res);
      if (res.ok && !form.name.trim() && res.hostname) {
        setForm((prev) => (prev ? { ...prev, name: res.hostname ?? prev.name } : prev));
      }
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setNotice(null);
    try {
      if (form.mode === "create") {
        const res = await onCreateAp({
          name: form.name.trim(),
          location: form.location.trim(),
          url: form.url.trim(),
          username: form.username.trim() || "opnos",
          password: form.password,
          uplink_mode: form.uplink_mode,
          enabled: form.enabled,
        });
        if (res.ok) {
          setNotice({
            tone: "ok",
            text: `Paired ${form.name.trim()} and synced configuration to opnsense-agent.`,
          });
          closeForm();
        } else {
          setNotice({ tone: "err", text: res.error || "Failed to pair access point." });
        }
      } else if (form.id) {
        const res = await onUpdateAp(form.id, {
          name: form.name.trim(),
          location: form.location.trim(),
          url: form.url.trim(),
          username: form.username.trim() || "opnos",
          password: form.password.trim() ? form.password : undefined,
          uplink_mode: form.uplink_mode,
          enabled: form.enabled,
        });
        if (res.ok) {
          setNotice({
            tone: "ok",
            text: `Updated ${form.name.trim()} and pushed config to opnsense-agent.`,
          });
          closeForm();
        } else {
          setNotice({ tone: "err", text: res.error || "Failed to update access point." });
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async (ap: AccessPointView) => {
    setDeletingId(ap.id);
    setNotice(null);
    try {
      const res = await onDeleteAp(ap.id);
      if (res.ok) {
        setConfirmDeleteId(null);
        setNotice({ tone: "ok", text: `Removed access point ${ap.name}.` });
      } else {
        setNotice({ tone: "err", text: res.error || "Failed to remove access point." });
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(OPENWRT_RO_SNIPPET);
      setCopiedSnippet(true);
      window.setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setNotice({ tone: "err", text: "Clipboard access failed in this browser context." });
    }
  };

  const formatUplinkLabel = (ap: AccessPointView): { label: string; isMesh: boolean } => {
    if (ap.effective_uplink.startsWith("ap:")) {
      const parentId = ap.effective_uplink.slice(3);
      const parentName = apNameById.get(parentId) ?? parentId;
      return {
        label: `Mesh → ${parentName}${ap.uplink_mode === "auto" ? " (auto)" : ""}`,
        isMesh: true,
      };
    }
    return {
      label: `OPNsense${ap.uplink_mode === "auto" ? " (auto)" : ""}`,
      isMesh: false,
    };
  };

  const otherApsForUplink = useMemo(() => {
    if (!form) return [];
    return aps.filter((a) => a.id !== form.id);
  }, [aps, form]);

  return (
    <>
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

      {/* ==================== SECTION 1: PAIRED OPENWRT ACCESS POINTS ==================== */}
      <section className="u5-m-card flex flex-col gap-3.5 p-4 lg:!rounded-none lg:!border-0 lg:!bg-transparent lg:p-0 lg:!shadow-none">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2">
            <span className="u5-sec-title">OpenWrt Access Points</span>
            <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
              {aps.length}
            </span>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="u5-btn u5-btn-secondary"
            >
              <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={openCreateForm}
              className="u5-btn u5-btn-primary"
            >
              <Plus size={14} />
              <span>Add AP</span>
            </button>
          </div>
        </div>

        {/* Add / Edit Modal Card */}
        {form && (
          <form
            onSubmit={(e) => void handleSave(e)}
            className="flex flex-col gap-3.5 rounded-[var(--u5-r-panel)] border border-[var(--u5-border)] bg-[var(--u5-subtle)] p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Radio size={15} className="text-[var(--u5-blue)]" />
                <span className="text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)]">
                  {form.mode === "create" ? "Pair OpenWrt Access Point" : `Edit ${form.name || "Access Point"}`}
                </span>
              </div>
              <button
                type="button"
                onClick={closeForm}
                aria-label="Close form"
                className="u5-btn u5-btn-ghost u5-btn-icon"
              >
                <X size={14} />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>Name *</span>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Living Room AP"
                  className="u5-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>Location</span>
                <input
                  value={form.location}
                  onChange={(e) => setForm({ ...form, location: e.target.value })}
                  placeholder="Living room"
                  className="u5-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>ubus URL *</span>
                <input
                  required
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder="http://192.0.2.98"
                  className="u5-input u5-mono"
                />
              </label>

              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>Uplink topology</span>
                <select
                  value={form.uplink_mode}
                  onChange={(e) => setForm({ ...form, uplink_mode: e.target.value })}
                  className="u5-input"
                >
                  <option value="auto">Auto-detect (802.11s mesh / wired)</option>
                  <option value="gateway">OPNsense (Wired direct)</option>
                  {otherApsForUplink.map((peer) => (
                    <option key={peer.id} value={`ap:${peer.id}`}>
                      Mesh via {peer.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>Username *</span>
                <input
                  required
                  value={form.username}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                  placeholder="opnos"
                  className="u5-input u5-mono"
                />
              </label>

              <label className="flex flex-col gap-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
                <span>
                  Password {form.mode === "create" ? "*" : "(blank keeps stored)"}
                </span>
                <input
                  type="password"
                  required={form.mode === "create"}
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  placeholder={
                    form.mode === "create"
                      ? "Read-only rpcd password"
                      : "Leave blank to keep existing"
                  }
                  autoComplete="new-password"
                  className="u5-input"
                />
              </label>
            </div>

            <label className="inline-flex w-fit items-center gap-2 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)] cursor-pointer">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                className="accent-[var(--u5-blue)]"
              />
              <span>Poll this AP over LAN via opnsense-agent (~5s interval)</span>
            </label>

            {testResult && (
              <div
                className={`flex flex-col gap-1.5 rounded-[var(--u5-r-sm)] border px-3 py-2.5 text-[length:var(--u5-fs-xs)] ${
                  testResult.ok
                    ? "border-[var(--u5-ok)]/30 bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]"
                    : "border-[var(--u5-bad)]/30 bg-[var(--u5-bad-soft)] text-[var(--u5-bad)]"
                }`}
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  {testResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                  <span>
                    {testResult.ok
                      ? `Connected to ${testResult.model || testResult.hostname || "OpenWrt AP"}`
                      : `Connection failed: ${testResult.error || "Unknown error"}`}
                  </span>
                </div>
                {testResult.ok && (
                  <div className="flex flex-wrap items-center gap-2 text-[var(--u5-ink)]">
                    {testResult.firmware && (
                      <span className="u5-badge u5-mono bg-[var(--u5-surface)] text-[var(--u5-ink-2)]">
                        {testResult.firmware}
                      </span>
                    )}
                    {summarizeRadioBadges(testResult.radios).map((b) => (
                      <span key={b.key} className={`u5-badge ${badgeClass(b.tone)}`}>
                        {b.label}
                      </span>
                    ))}
                    <span className="u5-badge u5-mono bg-[var(--u5-surface)] text-[var(--u5-ink)]">
                      {testResult.client_count} Wi-Fi {testResult.client_count === 1 ? "client" : "clients"}
                    </span>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                disabled={testing || !form.url.trim() || (form.mode === "create" && !form.password.trim())}
                onClick={() => void handleTestConnection()}
                className="u5-btn u5-btn-secondary"
              >
                <Wifi size={13} className={testing ? "animate-pulse" : ""} />
                <span>{testing ? "Testing ubus…" : "Test Connection"}</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={closeForm}
                  className="u5-btn u5-btn-secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="u5-btn u5-btn-primary"
                >
                  {saving ? "Saving…" : form.mode === "create" ? "Save AP" : "Save Changes"}
                </button>
              </div>
            </div>
          </form>
        )}

        {/* Paired AP List */}
        {aps.length === 0 ? (
          <div className="border-t border-[var(--u5-hairline)] py-4 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
            No OpenWrt access points paired yet. Add an AP above to enrich Topology with
            per-AP 5 GHz / 2.4 GHz / Mesh client associations and RSSI.
          </div>
        ) : (
          <div className="divide-y divide-[var(--u5-hairline)] border-t border-[var(--u5-hairline)]">
            {aps.map((ap) => {
              const radioBadges = summarizeRadioBadges(ap.radios);
              const uplink = formatUplinkLabel(ap);
              const isConfirmingDelete = confirmDeleteId === ap.id;
              const isDeleting = deletingId === ap.id;

              return (
                <div
                  key={ap.id}
                  className="flex flex-col gap-2 py-3 text-[length:var(--u5-fs-sm)]"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--u5-ink)]">
                          {ap.name}
                        </span>
                        {ap.location && (
                          <span className="text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                            · {ap.location}
                          </span>
                        )}

                        {!ap.enabled ? (
                          <span className="u5-badge bg-[var(--u5-subtle)] text-[var(--u5-ink-3)]">
                            <StatusDot tone="offline" size="xs" />
                            <span>Disabled</span>
                          </span>
                        ) : ap.online ? (
                          <span className="u5-badge bg-[var(--u5-ok-soft)] text-[var(--u5-ok)]">
                            <StatusDot tone="ok" size="xs" />
                            <span>Online</span>
                          </span>
                        ) : (
                          <span className="u5-badge bg-[var(--u5-bad-soft)] text-[var(--u5-bad)]">
                            <StatusDot tone="bad" size="xs" />
                            <span>Offline</span>
                          </span>
                        )}

                        {ap.model && (
                          <span className="u5-badge bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                            {ap.model}
                          </span>
                        )}
                        {ap.firmware && (
                          <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]">
                            {ap.firmware}
                          </span>
                        )}
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {radioBadges.map((b) => (
                          <span key={b.key} className={`u5-badge ${badgeClass(b.tone)}`}>
                            {b.label}
                          </span>
                        ))}

                        <span
                          className={`u5-badge ${
                            uplink.isMesh
                              ? "bg-[var(--u5-cyan-soft)] text-[var(--u5-cyan)]"
                              : "bg-[var(--u5-subtle)] text-[var(--u5-ink-2)]"
                          }`}
                        >
                          Uplink: {uplink.label}
                        </span>

                        <span className="u5-badge u5-mono bg-[var(--u5-subtle)] text-[var(--u5-ink)]">
                          {ap.client_count} {ap.client_count === 1 ? "client" : "clients"}
                        </span>
                      </div>

                      <div className="u5-mono mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
                        <span>{ap.url}</span>
                        <span>user: {ap.username}</span>
                        {ap.uptime_secs != null && (
                          <span>up {formatUptime(ap.uptime_secs)}</span>
                        )}
                        {ap.last_poll_ts != null && (
                          <span>polled {formatRelativeTime(ap.last_poll_ts)}</span>
                        )}
                      </div>

                      {ap.last_error && !ap.online && (
                        <div className="mt-1.5 text-[length:var(--u5-fs-xs)] text-[var(--u5-bad)]">
                          Last error: {ap.last_error}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => openEditForm(ap)}
                        className="u5-btn u5-btn-secondary"
                      >
                        <Edit3 size={13} />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmDeleteId(isConfirmingDelete ? null : ap.id)
                        }
                        className="u5-btn u5-btn-danger"
                      >
                        <Trash2 size={13} />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>

                  {isConfirmingDelete && (
                    <div className="flex flex-col gap-2.5 rounded-[var(--u5-r-panel)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)] p-3 sm:flex-row sm:items-center">
                      <div className="flex items-start gap-2 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
                        <AlertTriangle
                          size={15}
                          className="mt-0.5 shrink-0 text-[var(--u5-bad)]"
                        />
                        <span>
                          Remove {ap.name}? Stored encrypted ubus credentials will be deleted
                          and opnsense-agent will stop polling this AP immediately.
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center justify-end gap-2 sm:ml-auto">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                          className="u5-btn u5-btn-secondary"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDelete(ap)}
                          className="u5-btn u5-btn-danger-solid"
                        >
                          {isDeleting ? "Removing…" : "Confirm Remove"}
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

      {/* ==================== SECTION 2: COLLAPSIBLE READ-ONLY OPENWRT SETUP SNIPPET ==================== */}
      <section className="u5-m-card flex flex-col gap-3 p-4 lg:!rounded-none lg:!border-0 lg:!border-t lg:!border-[var(--u5-hairline)] lg:!bg-transparent lg:px-0 lg:pb-0 lg:pt-5 lg:!shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setSnippetExpanded((v) => !v)}
            className="inline-flex items-center gap-1.5 text-left text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)] hover:text-[var(--u5-blue)] cursor-pointer"
          >
            {snippetExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            <span>Read-Only OpenWrt ubus Setup Snippet</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopySnippet()}
              className="u5-btn u5-btn-ghost"
            >
              {copiedSnippet ? (
                <Check size={13} className="text-[var(--u5-ok)]" />
              ) : (
                <Copy size={13} />
              )}
              <span>{copiedSnippet ? "Copied" : "Copy"}</span>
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

        <p className="text-[length:var(--u5-fs-xs)] leading-relaxed text-[var(--u5-ink-3)]">
          Creates a least-privilege <span className="u5-mono">opnos</span> rpcd user with
          read-only access to <span className="u5-mono">system.board</span>,{" "}
          <span className="u5-mono">system.info</span>,{" "}
          <span className="u5-mono">network.wireless.status</span>,{" "}
          <span className="u5-mono">iwinfo.*</span>,{" "}
          <span className="u5-mono">hostapd.*.get_clients</span>, and read-only{" "}
          <span className="u5-mono">usteer</span> calls. Credentials are encrypted at rest
          using your server Noise key.
        </p>

        {snippetExpanded && (
          <pre className="u5-mono overflow-x-auto whitespace-pre rounded-[var(--u5-r-panel)] border border-[var(--u5-hairline)] bg-[var(--u5-subtle)] p-3 text-[length:var(--u5-fs-xs)] leading-relaxed text-[var(--u5-ink)]">
            {OPENWRT_RO_SNIPPET}
          </pre>
        )}
      </section>
    </>
  );
}
