import { useEffect } from "react";
import { X } from "lucide-react";
import { formatLeaseExact, formatLeaseExpiry, friendlyHostname } from "../format";
import type { DeviceInfo } from "../types";
import { HardwareGlyph, inferDeviceKind } from "./HardwareGlyph";
import { CopyButton, StatusDot, VlanPill } from "./ui/Primitives";

interface DeviceDrawerProps {
  device: DeviceInfo | null;
  onClose: () => void;
}

export function DeviceDrawer({ device, onClose }: DeviceDrawerProps) {
  useEffect(() => {
    if (!device) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [device, onClose]);

  if (!device) return null;

  const isOnline = device.status === "online";

  return (
    <div
      className="u5-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Device details for ${device.hostname ?? device.mac}`}
      onClick={onClose}
    >
      <div className="u5-drawer" onClick={(e) => e.stopPropagation()}>
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--u5-hairline)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--u5-r-ctrl)] bg-[var(--u5-subtle)]">
              <HardwareGlyph kind={inferDeviceKind(device)} size="sm" dim={!isOnline} />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--u5-ink)]">
                {friendlyHostname(device.hostname)}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span
                  className="u5-badge"
                  style={{
                    backgroundColor: isOnline ? "var(--u5-ok-soft)" : "var(--u5-subtle)",
                    color: isOnline ? "var(--u5-ok)" : "var(--u5-ink-3)",
                  }}
                >
                  <StatusDot tone={isOnline ? "ok" : "offline"} size="xs" />
                  {isOnline ? "Online" : "Stale"}
                </span>
                <VlanPill label={device.iface_label} />
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close device details"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)] text-[var(--u5-ink-2)] transition hover:bg-[var(--u5-hover)] hover:text-[var(--u5-ink)] cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>

        {/* Drawer Body — Flat Hairline Sections */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
          {/* Identity & Network */}
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--u5-ink-3)]">
              Identity &amp; Network
            </h3>
            <div className="divide-y divide-[var(--u5-hairline)] border-y border-[var(--u5-hairline)]">
              <KeyValueRow
                label="Hostname"
                value={device.hostname ?? "Unknown"}
                copyValue={device.hostname}
              />
              <KeyValueRow label="Vendor (OUI)" value={device.vendor ?? "Unknown"} />
              <KeyValueRow label="MAC Address" value={device.mac} copyValue={device.mac} mono />
              <KeyValueRow
                label="Zone / Interface"
                value={
                  <span className="inline-flex items-center gap-2">
                    <VlanPill label={device.iface_label} />
                    <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                      {device.iface}
                    </span>
                  </span>
                }
              />
              <KeyValueRow
                label="DHCP Lease"
                value={formatLeaseExpiry(device.lease_expiry_unix)}
                mono
              />
              {device.lease_expiry_unix && (
                <KeyValueRow
                  label="Expires At"
                  value={formatLeaseExact(device.lease_expiry_unix)}
                  mono
                />
              )}
            </div>
          </section>

          {/* IPv4 Addresses */}
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--u5-ink-3)]">
              IPv4 Addresses ({device.ipv4s.length})
            </h3>
            <div className="divide-y divide-[var(--u5-hairline)] border-y border-[var(--u5-hairline)]">
              {device.ipv4s.length === 0 ? (
                <div className="py-3 text-[12px] text-[var(--u5-ink-3)]">
                  No IPv4 address recorded
                </div>
              ) : (
                device.ipv4s.map((ip, idx) => (
                  <div
                    key={ip}
                    className="flex items-center justify-between gap-2 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="u5-mono text-[13px] font-medium text-[var(--u5-ink)]">
                        {ip}
                      </span>
                      {idx === 0 && (
                        <span className="u5-badge bg-[var(--u5-blue-soft)] text-[var(--u5-blue)]">
                          Primary
                        </span>
                      )}
                    </div>
                    <CopyButton value={ip} label={`Copy ${ip}`} />
                  </div>
                ))
              )}
            </div>
          </section>

          {/* IPv6 Addresses */}
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--u5-ink-3)]">
              IPv6 Addresses ({device.ipv6s.length})
            </h3>
            <div className="divide-y divide-[var(--u5-hairline)] border-y border-[var(--u5-hairline)]">
              {device.ipv6s.length === 0 ? (
                <div className="py-3 text-[12px] text-[var(--u5-ink-3)]">
                  No IPv6 address recorded
                </div>
              ) : (
                device.ipv6s.map((ip) => {
                  const isLinkLocal = ip.toLowerCase().startsWith("fe80:");
                  return (
                    <div
                      key={ip}
                      className="flex items-center justify-between gap-2 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="u5-mono break-all text-[12px] text-[var(--u5-ink)]">
                          {ip}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--u5-ink-3)]">
                          {isLinkLocal ? "Link-Local" : "Global Unicast"}
                        </div>
                      </div>
                      <CopyButton value={ip} label={`Copy ${ip}`} />
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function KeyValueRow({
  label,
  value,
  copyValue,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  copyValue?: string;
  mono?: boolean;
}) {
  return (
    <div className="flex min-h-[38px] items-center justify-between gap-3 py-2 text-[12px]">
      <span className="shrink-0 text-[var(--u5-ink-2)]">{label}</span>
      <div className="flex min-w-0 items-center justify-end gap-1.5">
        <span
          className={`truncate text-right font-medium text-[var(--u5-ink)] ${mono ? "u5-mono" : ""}`}
        >
          {value}
        </span>
        {copyValue && <CopyButton value={copyValue} label={`Copy ${label}`} />}
      </div>
    </div>
  );
}
