import { useEffect, useMemo, useRef, useState, type SubmitEvent } from "react";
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
  XCircle,
} from "lucide-react";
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
import { Badge, type badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { VariantProps } from "class-variance-authority";
import { formatRelativeTime, formatUptime } from "@/lib/format";
import type {
  AccessPointView,
  ApRadioInfo,
  CreateApPayload,
  TestApPayload,
  TestApResult,
  UpdateApPayload,
} from "@/lib/types";
import { StatusDot } from "@/components/ui/Primitives";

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

function summarizeRadioBadges(
  radios: ApRadioInfo[],
): Array<{ key: string; label: string; variant: VariantProps<typeof badgeVariants>["variant"] }> {
  const seen = new Map<string, { label: string; variant: VariantProps<typeof badgeVariants>["variant"] }>();
  for (const r of radios) {
    if (!r.up) continue;
    if (r.mode === "mesh" || r.band === "mesh") {
      if (!seen.has("mesh")) {
        seen.set("mesh", {
          label: r.channel ? `Mesh · Ch ${r.channel}` : "Mesh",
          variant: "purple",
        });
      }
    } else if (r.band === "5g") {
      if (!seen.has("5g")) {
        seen.set("5g", {
          label: r.channel ? `5 GHz · Ch ${r.channel}` : "5 GHz",
          variant: "blue",
        });
      }
    } else if (r.band === "2.4g") {
      if (!seen.has("2.4g")) {
        seen.set("2.4g", {
          label: r.channel ? `2.4 GHz · Ch ${r.channel}` : "2.4 GHz",
          variant: "ok",
        });
      }
    } else if (r.band === "6g") {
      if (!seen.has("6g")) {
        seen.set("6g", {
          label: r.channel ? `6 GHz · Ch ${r.channel}` : "6 GHz",
          variant: "blue",
        });
      }
    }
  }
  const order = ["5g", "2.4g", "6g", "mesh"];
  return order
    .filter((k) => seen.has(k))
    .map((k) => ({ key: k, ...seen.get(k)! }));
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
  const formTriggerRef = useRef<HTMLButtonElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<AccessPointView | null>(null);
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
    setDeleteTarget(null);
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
        setDeleteTarget(null);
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

  const currentUplinkLabel = useMemo(() => {
    if (!form) return "";
    if (form.uplink_mode === "auto") return "Auto-detect (802.11s mesh / wired)";
    if (form.uplink_mode === "gateway") return "OPNsense (Wired direct)";
    if (form.uplink_mode.startsWith("ap:")) {
      const id = form.uplink_mode.slice(3);
      return `Mesh via ${apNameById.get(id) ?? id}`;
    }
    return form.uplink_mode;
  }, [form, apNameById]);

  const sectionCardCls =
    "flex flex-col gap-3.5 rounded-[var(--u5-r-panel)] border border-hairline bg-surface p-4 ring-0 lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none";
  const sectionCardTopDividerCls =
    "flex flex-col gap-3 rounded-[var(--u5-r-panel)] border border-hairline bg-surface p-4 ring-0 lg:rounded-none lg:border-0 lg:border-t lg:border-hairline lg:bg-transparent lg:px-0 lg:pt-5 lg:pb-0 lg:shadow-none";

  return (
    <>
      {notice && (
        <div
          role="status"
          className={cn(
            "rounded-[var(--u5-r-panel)] px-4 py-2.5 text-[12px] font-medium",
            notice.tone === "ok"
              ? "bg-ok-soft text-ok"
              : "bg-bad-soft text-bad",
          )}
        >
          {notice.text}
        </div>
      )}

      {/* ==================== SECTION 1: PAIRED OPENWRT ACCESS POINTS ==================== */}
      <Card className={sectionCardCls}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[13px] font-semibold tracking-[-0.015em] whitespace-nowrap text-ink">
              OpenWrt Access Points
            </span>
            <span className="text-[11px] text-ink-3 tabular-nums">{aps.length}</span>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="h-[var(--u5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
            >
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              <span>Refresh</span>
            </Button>
            <Button
              type="button"
              onClick={(event) => {
                formTriggerRef.current = event.currentTarget;
                openCreateForm();
              }}
              className="h-[var(--u5-ctrl-h)]"
            >
              <Plus className="size-3.5" />
              <span>Add AP</span>
            </Button>
          </div>
        </div>

        {/* Paired AP List */}
        {aps.length === 0 ? (
          <div className="border-t border-hairline py-4 text-[12px] text-ink-3">
            No OpenWrt access points paired yet. Add an AP above to enrich Topology with
            per-AP 5 GHz / 2.4 GHz / Mesh client associations and RSSI.
          </div>
        ) : (
          <div className="divide-y divide-hairline border-t border-hairline">
            {aps.map((ap) => {
              const radioBadges = summarizeRadioBadges(ap.radios);
              const uplink = formatUplinkLabel(ap);

              return (
                <div
                  key={ap.id}
                  className="flex flex-col gap-2 py-3 text-[12px]"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-ink">{ap.name}</span>
                        {ap.location && (
                          <span className="text-[11px] text-ink-3">
                            · {ap.location}
                          </span>
                        )}

                        {!ap.enabled ? (
                          <Badge variant="offline">
                            <StatusDot tone="offline" size="xs" />
                            <span>Disabled</span>
                          </Badge>
                        ) : ap.online ? (
                          <Badge variant="ok">
                            <StatusDot tone="ok" size="xs" />
                            <span>Online</span>
                          </Badge>
                        ) : (
                          <Badge variant="bad">
                            <StatusDot tone="bad" size="xs" />
                            <span>Offline</span>
                          </Badge>
                        )}

                        {ap.model && <Badge variant="subtle">{ap.model}</Badge>}
                        {ap.firmware && (
                          <Badge variant="subtle" className="tabular-nums">
                            {ap.firmware}
                          </Badge>
                        )}
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {radioBadges.map((b) => (
                          <Badge key={b.key} variant={b.variant}>
                            {b.label}
                          </Badge>
                        ))}

                        <Badge variant={uplink.isMesh ? "cyan" : "subtle"}>
                          Uplink: {uplink.label}
                        </Badge>

                        <Badge variant="subtle" className="text-ink tabular-nums">
                          {ap.client_count} {ap.client_count === 1 ? "client" : "clients"}
                        </Badge>
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-3 tabular-nums">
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
                        <div className="mt-1.5 text-[11px] text-bad">
                          Last error: {ap.last_error}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={(event) => {
                          formTriggerRef.current = event.currentTarget;
                          openEditForm(ap);
                        }}
                        className="h-[var(--u5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
                      >
                        <Edit3 className="size-3.5" />
                        <span>Edit</span>
                      </Button>
                      <Button
                        type="button"
                        variant="destructive-outline"
                        onClick={() => setDeleteTarget(ap)}
                        className="h-[var(--u5-ctrl-h)]"
                      >
                        <Trash2 className="size-3.5" />
                        <span>Remove</span>
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* ==================== SECTION 2: COLLAPSIBLE READ-ONLY OPENWRT SETUP SNIPPET ==================== */}
      <Card className={sectionCardTopDividerCls}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setSnippetExpanded((v) => !v)}
            className="inline-flex cursor-pointer items-center gap-1.5 text-left text-[12px] font-semibold text-ink hover:text-blue"
          >
            {snippetExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            <span>Read-Only OpenWrt ubus Setup Snippet</span>
          </button>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void handleCopySnippet()}
              className="text-ink-2 hover:bg-hover hover:text-ink"
            >
              {copiedSnippet ? (
                <Check className="size-3.5 text-ok" />
              ) : (
                <Copy className="size-3.5" />
              )}
              <span>{copiedSnippet ? "Copied" : "Copy"}</span>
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

        <p className="text-[11px] leading-relaxed text-ink-3">
          Creates a least-privilege <span className="tabular-nums">opnos</span> rpcd user
          with read-only access to <span className="tabular-nums">system.board</span>,{" "}
          <span className="tabular-nums">system.info</span>,{" "}
          <span className="tabular-nums">network.wireless.status</span>,{" "}
          <span className="tabular-nums">iwinfo.*</span>,{" "}
          <span className="tabular-nums">hostapd.*.get_clients</span>, and read-only{" "}
          <span className="tabular-nums">usteer</span> calls. Credentials are encrypted at
          rest using your server Noise key.
        </p>

        {snippetExpanded && (
          <pre className="overflow-x-auto rounded-[var(--u5-r-panel)] border border-hairline bg-subtle p-3 text-[11px] leading-relaxed whitespace-pre text-ink tabular-nums">
            {OPENWRT_RO_SNIPPET}
          </pre>
        )}
      </Card>

      {/* ==================== BASE UI DIALOG: ADD / EDIT OPENWRT AP ==================== */}
      <Dialog
        open={form !== null}
        onOpenChange={(open) => {
          if (!open) closeForm();
        }}
      >
        <DialogContent finalFocus={formTriggerRef} className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain bg-surface text-ink ring-hairline sm:max-w-[540px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[14px] font-semibold">
              <Radio size={15} className="text-blue" />
              <span>
                {form?.mode === "create"
                  ? "Pair OpenWrt Access Point"
                  : `Edit ${form?.name || "Access Point"}`}
              </span>
            </DialogTitle>
            <DialogDescription>
              Connect using a read-only OpenWrt rpcd user over ubus JSON-RPC. Credentials
              are encrypted at rest with your server Noise key.
            </DialogDescription>
          </DialogHeader>

          {form && (
            <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-name" className="text-[11px] text-ink-2">
                    Name *
                  </Label>
                  <Input
                    id="ap-name"
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Living Room AP"
                    className="h-[var(--u5-ctrl-h)] bg-surface"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-location" className="text-[11px] text-ink-2">
                    Location
                  </Label>
                  <Input
                    id="ap-location"
                    value={form.location}
                    onChange={(e) => setForm({ ...form, location: e.target.value })}
                    placeholder="Living room"
                    className="h-[var(--u5-ctrl-h)] bg-surface"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-url" className="text-[11px] text-ink-2">
                    ubus URL *
                  </Label>
                  <Input
                    id="ap-url"
                    required
                    value={form.url}
                    onChange={(e) => setForm({ ...form, url: e.target.value })}
                    placeholder="http://192.0.2.98"
                    className="h-[var(--u5-ctrl-h)] bg-surface tabular-nums"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-uplink" className="text-[11px] text-ink-2">
                    Uplink topology
                  </Label>
                  <Select
                    value={form.uplink_mode}
                    onValueChange={(val) => {
                      if (val) setForm({ ...form, uplink_mode: val });
                    }}
                  >
                    <SelectTrigger
                      id="ap-uplink"
                      className="h-[var(--u5-ctrl-h)] w-full bg-surface text-[12px]"
                    >
                      <SelectValue>{currentUplinkLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        <SelectItem value="auto">Auto-detect (802.11s mesh / wired)</SelectItem>
                        <SelectItem value="gateway">OPNsense (Wired direct)</SelectItem>
                        {otherApsForUplink.map((peer) => (
                          <SelectItem key={peer.id} value={`ap:${peer.id}`}>
                            Mesh via {peer.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-username" className="text-[11px] text-ink-2">
                    Username *
                  </Label>
                  <Input
                    id="ap-username"
                    required
                    value={form.username}
                    onChange={(e) => setForm({ ...form, username: e.target.value })}
                    placeholder="opnos"
                    className="h-[var(--u5-ctrl-h)] bg-surface tabular-nums"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="ap-password" className="text-[11px] text-ink-2">
                    Password {form.mode === "create" ? "*" : "(blank keeps stored)"}
                  </Label>
                  <Input
                    id="ap-password"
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
                    className="h-[var(--u5-ctrl-h)] bg-surface"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-md border border-hairline bg-subtle/60 px-3 py-2">
                <Label
                  htmlFor="ap-enabled"
                  className="cursor-pointer text-[12px] font-normal text-ink-2"
                >
                  Poll this AP over LAN via opnsense-agent (~5s interval)
                </Label>
                <Switch
                  id="ap-enabled"
                  checked={form.enabled}
                  onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
                />
              </div>

              {testResult && (
                <div
                  className={cn(
                    "flex flex-col gap-1.5 rounded-md border px-3 py-2.5 text-[11px]",
                    testResult.ok
                      ? "border-ok/30 bg-ok-soft text-ok"
                      : "border-bad/30 bg-bad-soft text-bad",
                  )}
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
                    <div className="flex flex-wrap items-center gap-1.5 text-ink">
                      {testResult.firmware && (
                        <Badge variant="subtle" className="bg-surface tabular-nums">
                          {testResult.firmware}
                        </Badge>
                      )}
                      {summarizeRadioBadges(testResult.radios).map((b) => (
                        <Badge key={b.key} variant={b.variant}>
                          {b.label}
                        </Badge>
                      ))}
                      <Badge variant="subtle" className="bg-surface text-ink tabular-nums">
                        {testResult.client_count} Wi-Fi{" "}
                        {testResult.client_count === 1 ? "client" : "clients"}
                      </Badge>
                    </div>
                  )}
                </div>
              )}

              <DialogFooter className="flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    testing ||
                    !form.url.trim() ||
                    (form.mode === "create" && !form.password.trim())
                  }
                  onClick={() => void handleTestConnection()}
                  className="h-[var(--u5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
                >
                  <Wifi className={cn("size-3.5", testing && "animate-pulse")} />
                  <span>{testing ? "Testing ubus…" : "Test Connection"}</span>
                </Button>

                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={saving}
                    onClick={closeForm}
                    className="h-[var(--u5-ctrl-h)] border-border bg-surface text-ink hover:bg-hover"
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={saving}
                    className="h-[var(--u5-ctrl-h)]"
                  >
                    {saving
                      ? "Saving…"
                      : form.mode === "create"
                        ? "Save AP"
                        : "Save Changes"}
                  </Button>
                </div>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* ==================== BASE UI ALERT DIALOG: REMOVE AP ==================== */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-bad-soft text-bad">
              <AlertTriangle className="size-4" />
            </AlertDialogMedia>
            <AlertDialogTitle>Remove {deleteTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Stored encrypted ubus credentials will be deleted and opnsense-agent will
              stop polling this AP immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingId !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive-solid"
              disabled={deletingId !== null || !deleteTarget}
              onClick={() => {
                if (deleteTarget) void handleConfirmDelete(deleteTarget);
              }}
            >
              {deleteTarget && deletingId === deleteTarget.id
                ? "Removing…"
                : "Confirm Remove"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
