import { useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { formatLeaseExpiry, friendlyHostname } from "../format";
import type { DeviceInfo } from "../types";
import { HardwareGlyph, inferDeviceKind } from "./HardwareGlyph";
import { SegmentedControl, StatusDot, VlanPill } from "./ui/Primitives";

const BASE_VLAN_FILTERS = ["All", "LAN", "IoT", "NAS", "PRXMX", "GPON"];

type StatusFilter = "all" | "online" | "stale";

interface DevicesViewProps {
  devices: DeviceInfo[];
  selectedMac: string | null;
  zoneFilter?: string;
  onChangeZoneFilter?: (zone: string) => void;
  onSelectDevice: (device: DeviceInfo) => void;
}

export function DevicesView({
  devices,
  selectedMac,
  zoneFilter,
  onChangeZoneFilter,
  onSelectDevice,
}: DevicesViewProps) {
  const [query, setQuery] = useState("");
  const [localVlanFilter, setLocalVlanFilter] = useState("All");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const vlanFilter = zoneFilter ?? localVlanFilter;
  const setVlanFilter = onChangeZoneFilter ?? setLocalVlanFilter;

  const vlanPills = useMemo(() => {
    const present = new Set<string>();
    for (const d of devices) {
      if (d.iface_label) present.add(d.iface_label);
    }
    const ordered: string[] = ["All"];
    for (const label of BASE_VLAN_FILTERS.slice(1)) {
      if (present.has(label) || ["LAN", "IoT", "NAS", "PRXMX"].includes(label)) {
        ordered.push(label);
      }
    }
    for (const extra of Array.from(present).sort()) {
      if (!ordered.includes(extra)) ordered.push(extra);
    }
    return ordered;
  }, [devices]);

  const countsByVlan = useMemo(() => {
    const map: Record<string, number> = { All: devices.length };
    for (const d of devices) {
      map[d.iface_label] = (map[d.iface_label] ?? 0) + 1;
    }
    return map;
  }, [devices]);

  const onlineCount = useMemo(
    () => devices.filter((d) => d.status === "online").length,
    [devices],
  );
  const staleCount = devices.length - onlineCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return devices
      .filter((d) => {
        if (
          vlanFilter !== "All" &&
          d.iface_label.toLowerCase() !== vlanFilter.toLowerCase()
        ) {
          return false;
        }
        if (statusFilter !== "all" && d.status !== statusFilter) return false;
        if (!q) return true;
        return (
          (d.hostname?.toLowerCase().includes(q) ?? false) ||
          (d.vendor?.toLowerCase().includes(q) ?? false) ||
          d.mac.toLowerCase().includes(q) ||
          d.iface_label.toLowerCase().includes(q) ||
          d.iface.toLowerCase().includes(q) ||
          d.ipv4s.some((ip) => ip.toLowerCase().includes(q)) ||
          d.ipv6s.some((ip) => ip.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "online" ? -1 : 1;
        return friendlyHostname(a.hostname).localeCompare(friendlyHostname(b.hostname));
      });
  }, [devices, query, vlanFilter, statusFilter]);

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Controls Toolbar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-[length:var(--u5-fs-md)] font-semibold text-[var(--u5-ink)]">
            Client Devices
          </h1>
          <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ok)]">
            {onlineCount} online
          </span>
          <span className="u5-mono text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
            {devices.length} total
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="u5-search w-full sm:w-64">
            <Search size={14} className="shrink-0" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search host, IP, MAC, vendor…"
              aria-label="Search client devices"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)] cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <SegmentedControl
            ariaLabel="Filter by device status"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { id: "all", label: "All", count: devices.length },
              { id: "online", label: "Online", count: onlineCount },
              { id: "stale", label: "Stale", count: staleCount },
            ]}
          />
        </div>
      </div>

      {/* Flat VLAN / Zone Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Filter by zone or VLAN">
        {vlanPills.map((label) => {
          const active = vlanFilter.toLowerCase() === label.toLowerCase();
          const count = countsByVlan[label] ?? 0;
          return (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setVlanFilter(label)}
              className="inline-flex items-center gap-1.5 rounded-[var(--u5-r-sm)] px-2.5 py-1 text-[12px] font-medium transition cursor-pointer"
              style={{
                backgroundColor: active ? "var(--u5-selected)" : "var(--u5-subtle)",
                color: active ? "var(--u5-blue)" : "var(--u5-ink-2)",
              }}
            >
              <span>{label}</span>
              <span className="u5-mono text-[11px] opacity-70">{count}</span>
            </button>
          );
        })}
      </div>

      {/* Desktop Whisper Borderless UniFi Table */}
      <section className="hidden border-t border-[var(--u5-hairline)] pt-2 md:block">
        <div className="overflow-x-auto">
          <table className="u5-table">
            <thead>
              <tr>
                <th>Device</th>
                <th>Zone</th>
                <th>IP Addresses</th>
                <th>MAC Address</th>
                <th>DHCP Lease</th>
                <th className="text-right">Status</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-[var(--u5-ink-3)]">
                    No matching devices found.
                  </td>
                </tr>
              ) : (
                filtered.map((dev) => {
                  const isOnline = dev.status === "online";
                  const isSelected = selectedMac === dev.mac;
                  const displayName = friendlyHostname(dev.hostname);
                  return (
                    <tr
                      key={dev.mac}
                      onClick={() => onSelectDevice(dev)}
                      className={`clickable ${isSelected ? "selected" : ""}`}
                    >
                      <td>
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)]">
                            <HardwareGlyph
                              kind={inferDeviceKind(dev)}
                              size="xs"
                              dim={!isOnline}
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`truncate font-medium ${
                                  isOnline ? "text-[var(--u5-ink)]" : "text-[var(--u5-ink-3)]"
                                }`}
                              >
                                {displayName}
                              </span>
                              <StatusDot tone={isOnline ? "ok" : "offline"} size="xs" />
                            </div>
                            <div className="truncate text-[11px] text-[var(--u5-ink-3)]">
                              {dev.vendor ?? dev.iface}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-1.5">
                          <VlanPill label={dev.iface_label} />
                          <span className="u5-mono text-[11px] text-[var(--u5-ink-3)]">
                            {dev.iface}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div className="u5-mono flex flex-col gap-0.5">
                          {dev.ipv4s.length > 0 ? (
                            dev.ipv4s.map((ip) => (
                              <span key={ip} className="font-medium text-[var(--u5-ink)]">
                                {ip}
                              </span>
                            ))
                          ) : (
                            <span className="text-[var(--u5-ink-3)]">—</span>
                          )}
                          {dev.ipv6s.length > 0 && (
                            <span
                              className="max-w-[220px] truncate text-[11px] text-[var(--u5-ink-3)]"
                              title={dev.ipv6s.join(", ")}
                            >
                              {dev.ipv6s[0]}
                              {dev.ipv6s.length > 1 ? ` +${dev.ipv6s.length - 1}` : ""}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="u5-mono whitespace-nowrap text-[var(--u5-ink-2)]">{dev.mac}</td>
                      <td className="u5-mono whitespace-nowrap text-[var(--u5-ink-2)]">
                        {formatLeaseExpiry(dev.lease_expiry_unix)}
                      </td>
                      <td className="text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <span
                            className="u5-mono text-[length:var(--u5-fs-xs)] font-medium"
                            style={{ color: isOnline ? "var(--u5-ok)" : "var(--u5-ink-3)" }}
                          >
                            {isOnline ? "Online" : "Stale"}
                          </span>
                          <ChevronRight size={14} className="text-[var(--u5-ink-3)]" />
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Mobile Grouped Device List */}
      <section className="u5-m-card divide-y divide-[var(--u5-hairline)] md:hidden">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-[var(--u5-ink-3)]">
            No matching devices found.
          </div>
        ) : (
          filtered.map((dev) => {
            const isOnline = dev.status === "online";
            return (
              <button
                key={dev.mac}
                type="button"
                onClick={() => onSelectDevice(dev)}
                className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left transition active:bg-[var(--u5-hover)]"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--u5-r-sm)] bg-[var(--u5-subtle)]">
                    <HardwareGlyph
                      kind={inferDeviceKind(dev)}
                      size="xs"
                      dim={!isOnline}
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-[var(--u5-ink)]">
                        {friendlyHostname(dev.hostname)}
                      </span>
                      <StatusDot tone={isOnline ? "ok" : "offline"} size="xs" />
                    </div>
                    <div className="u5-mono mt-0.5 truncate text-[11px] text-[var(--u5-ink-2)]">
                      {dev.ipv4s[0] ?? dev.mac}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <VlanPill label={dev.iface_label} />
                      <span className="u5-mono text-[10px] text-[var(--u5-ink-3)]">
                        {formatLeaseExpiry(dev.lease_expiry_unix)}
                      </span>
                    </div>
                  </div>
                </div>
                <ChevronRight size={16} className="shrink-0 text-[var(--u5-ink-3)]" />
              </button>
            );
          })
        )}
      </section>
    </div>
  );
}
